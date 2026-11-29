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

// One answer per client for what Chat shows, kept once it came so a later mount starts from it; a token
// for a published origin is only ever requested after a new check. A check that could not reach the
// homeserver is not kept, so the next mount asks again.
const bindingChecks = new WeakMap<
  MatrixClient,
  { check: Promise<boolean | undefined>; binds?: boolean }
>();

/**
 * The homeserver's answer on whether it binds OpenID tokens, asked once per client: undefined until
 * it answers, and false after a check that could not reach it.
 */
export const useOpenIdBinding = (enabled = true): boolean | undefined => {
  const mx = useMatrixClient();
  const [result, setResult] = useState<{ client: MatrixClient; binds: boolean }>();
  useEffect(() => {
    if (!enabled) return undefined;
    let current = true;
    const binding = bindingChecks.get(mx) ?? { check: readOpenIdBinding(mx) };
    bindingChecks.set(mx, binding);
    void binding.check.then((value) => {
      if (value === undefined) bindingChecks.delete(mx);
      else binding.binds = value;
      if (current) setResult({ client: mx, binds: value === true });
    });
    return () => {
      current = false;
    };
  }, [enabled, mx]);
  return result?.client === mx ? result.binds : bindingChecks.get(mx)?.binds;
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

/**
 * Every trusted server (`trustedServerOrigins`) the agents in the user's rooms publish, newest
 * first, while the homeserver binds tokens.
 */
export const useAgentServerUrls = (): string[] => {
  const mx = useMatrixClient();
  const bindsTokens = useBindsOpenIdTokens();
  const { computers } = useClientConfig().mindroom ?? {};
  const trusted = useMemo(() => trustedServerOrigins(computers), [computers]);
  const [version, refresh] = useForceUpdate();
  const urls = useMemo(() => {
    void version;
    return bindsTokens ? joinedRoomServerUrls(mx, trusted) : [];
  }, [mx, bindsTokens, trusted, version]);
  const renderedUrls = useRef(urls);
  // Synchronously with the commit, so a check that runs before passive effects compares with what is shown.
  useLayoutEffect(() => {
    renderedUrls.current = urls;
  }, [urls]);
  useEffect(() => {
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
      if (!bindsTokens || !isMindroomAgentUserIdForViewer(member.userId, viewer)) return;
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
  }, [mx, bindsTokens, trusted, refresh]);
  return urls;
};
