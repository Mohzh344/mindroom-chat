import {
  RoomEvent,
  RoomStateEvent,
  type MatrixClient,
  type MatrixEvent,
  type Room,
  type RoomMember,
  type RoomState,
} from 'matrix-js-sdk';
import { Capacitor } from '@capacitor/core';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useForceUpdate } from '../lib/hooks/useForceUpdate';
import { useClientConfig } from '../config/useClientConfig';
import { useMatrixClient } from '../matrix/hooks/useMatrixClient';
import { agentRoomState, useAgentRoomState } from '../matrix/protocol/agentRoomState';
import { readOpenIdBinding } from '../matrix/openidAudience';
import { isMindroomAgentUserIdForViewer } from '../matrix/protocol/agentIdentity';
import {
  MINDROOM_SERVER_EVENT,
  distinctServerUrls,
  isLoopbackOrigin,
  selectAgentServers,
  trustedServerOrigins,
  trustedServers,
  type AgentServer,
} from './agentServer';

// In the native apps a published localhost server is the phone itself, never the agent's MindRoom.
const selectRoomServers = (events: MatrixEvent[]): AgentServer[] =>
  selectAgentServers(events).filter(
    (server) => !(Capacitor.isNativePlatform() && isLoopbackOrigin(server.apiUrl))
  );

export const roomAgentServers = (room: Room): AgentServer[] =>
  selectRoomServers(agentRoomState(room, MINDROOM_SERVER_EVENT));

export type OpenIdBindingState = 'pending' | 'bound' | 'unbound' | 'unavailable';

// One answer per client for what Chat shows, kept once it came so a later mount starts from it; a token
// for a published origin is only ever requested after a new check. A check that could not reach the
// homeserver is not kept, so a retry or the next mount asks again.
const bindingChecks = new WeakMap<
  MatrixClient,
  { check: Promise<boolean | undefined>; state?: 'bound' | 'unbound' }
>();

/** Whether the homeserver binds OpenID tokens, distinguishing a failed check from an answer. */
export const useOpenIdBindingState = (enabled = true): OpenIdBindingState => {
  const mx = useMatrixClient();
  const [result, setResult] = useState<{ client: MatrixClient; state: OpenIdBindingState }>();
  const [retryTick, setRetryTick] = useState(0);
  useEffect(() => {
    if (!enabled) return undefined;
    let current = true;
    const binding = bindingChecks.get(mx) ?? { check: readOpenIdBinding(mx) };
    bindingChecks.set(mx, binding);
    void binding.check.then((value) => {
      const state = value === undefined ? 'unavailable' : value ? 'bound' : 'unbound';
      if (state !== 'unavailable') binding.state = state;
      else if (bindingChecks.get(mx) === binding) bindingChecks.delete(mx);
      if (current) setResult({ client: mx, state });
    });
    return () => {
      current = false;
    };
  }, [enabled, mx, retryTick]);
  const state = result?.client === mx ? result.state : (bindingChecks.get(mx)?.state ?? 'pending');
  useEffect(() => {
    if (!enabled || state !== 'unavailable' || typeof window === 'undefined') return undefined;
    const retry = () => {
      if (document.visibilityState !== 'hidden') setRetryTick((tick) => tick + 1);
    };
    window.addEventListener('online', retry);
    window.addEventListener('focus', retry);
    document.addEventListener('visibilitychange', retry);
    return () => {
      window.removeEventListener('online', retry);
      window.removeEventListener('focus', retry);
      document.removeEventListener('visibilitychange', retry);
    };
  }, [enabled, state]);
  return state;
};

/** Undefined until the first check settles, false when unbound or unreachable. */
export const useOpenIdBinding = (enabled = true): boolean | undefined => {
  const state = useOpenIdBindingState(enabled);
  return state === 'pending' ? undefined : state === 'bound';
};

/** Whether the homeserver binds OpenID tokens, asked once per client, so Chat may offer the origins agents publish. */
export const useBindsOpenIdTokens = (): boolean => useOpenIdBinding() === true;

/** The servers of the room's agents, read again when one changes or an agent's membership does. */
export const useRoomAgentServers = (room: Room | null): AgentServer[] =>
  useAgentRoomState(room, MINDROOM_SERVER_EVENT, selectRoomServers);

const joinedRoomServerUrls = (mx: MatrixClient, trusted: Set<string> | undefined): string[] =>
  distinctServerUrls(
    trustedServers(
      mx
        .getRooms()
        .filter((room) => room.getMyMembership() === 'join')
        .flatMap(roomAgentServers),
      trusted
    )
  );

const sameUrls = (a: string[], b: string[]): boolean =>
  a.length === b.length && a.every((url, index) => url === b[index]);

const NO_SERVER_URLS: string[] = [];

/** Trusted servers published in joined rooms, and whether a binding check is holding them back. */
export const useAgentServerDiscovery = (enabled = true) => {
  const mx = useMatrixClient();
  const bindingState = useOpenIdBindingState(enabled);
  const checksPublishedServers = enabled && bindingState !== 'unbound';
  const { computers } = useClientConfig().mindroom ?? {};
  const trusted = useMemo(() => trustedServerOrigins(computers), [computers]);
  const [version, refresh] = useForceUpdate();
  const eligibleUrls = useMemo(() => {
    void version;
    return enabled && bindingState !== 'unbound'
      ? joinedRoomServerUrls(mx, trusted)
      : NO_SERVER_URLS;
  }, [mx, enabled, bindingState, trusted, version]);
  const renderedUrls = useRef(eligibleUrls);
  // Update at commit so a check before passive effects compares with the latest eligible URLs.
  useLayoutEffect(() => {
    renderedUrls.current = eligibleUrls;
  }, [eligibleUrls]);
  useEffect(() => {
    if (!checksPublishedServers) return undefined;
    const viewer = mx.getUserId() ?? undefined;
    const onState = (event: MatrixEvent) => {
      if (event.getType() === MINDROOM_SERVER_EVENT) refresh();
    };
    // Only an agent's membership, or the user's own, changes which servers count. Sync hands an
    // agent's member event over again with every batch it sends in, unchanged, so render again
    // only when the servers change. A batch can carry many member events, and reading the
    // servers walks every room, so read them once after the batch.
    let check: ReturnType<typeof setTimeout> | undefined;
    const checkServers = () => {
      check = undefined;
      if (!sameUrls(joinedRoomServerUrls(mx, trusted), renderedUrls.current)) refresh();
    };
    const onMember = (_event: MatrixEvent, _state: RoomState, member: RoomMember) => {
      if (!isMindroomAgentUserIdForViewer(member.userId, viewer)) return;
      check ??= setTimeout(checkServers, 0);
    };
    mx.on(RoomStateEvent.Events, onState);
    mx.on(RoomStateEvent.Members, onMember);
    mx.on(RoomEvent.MyMembership, refresh);
    return () => {
      clearTimeout(check);
      mx.removeListener(RoomStateEvent.Events, onState);
      mx.removeListener(RoomStateEvent.Members, onMember);
      mx.removeListener(RoomEvent.MyMembership, refresh);
    };
  }, [mx, checksPublishedServers, trusted, refresh]);
  return {
    urls: bindingState === 'bound' ? eligibleUrls : NO_SERVER_URLS,
    pending: bindingState === 'pending' && eligibleUrls.length > 0,
    unavailable: bindingState === 'unavailable' && eligibleUrls.length > 0,
  };
};

/** Published servers, newest first, while the homeserver binds OpenID tokens. */
export const useAgentServerUrls = (): string[] => useAgentServerDiscovery().urls;
