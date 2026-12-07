import { useEffect, useMemo } from 'react';
import {
  ClientEvent,
  EventType,
  KnownMembership,
  RoomEvent,
  RoomMemberEvent,
  RoomStateEvent,
} from 'matrix-js-sdk';
import type { MatrixClient, MatrixEvent, RoomMember } from 'matrix-js-sdk';
import { useMemberListSettled } from '../matrix/hooks/useMemberListSettled';
import { useRoomMembers } from '../matrix/hooks/useRoomMembers';
import { isMindroomAgentUserId } from '../matrix/protocol/agentIdentity';
import { isAgentTrustStateEvent, roomBoundRoster } from '../matrix/protocol/agentRoomState';
import type { MDirectContent } from '../matrix/types/accountData';
import { useClientConfig } from '../config/useClientConfig';
import {
  roomAgentServers,
  useOpenIdBindingState,
  useRoomAgentServers,
  type OpenIdBindingState,
} from './useAgentServers';
import { resolveComputerApiUrl } from './api';
import {
  MINDROOM_SERVER_EVENT,
  trustedServerOrigins,
  trustedServers,
  type AgentServer,
} from './agentServer';
import { useForceUpdate } from '../lib/hooks/useForceUpdate';

const hasJoinedAgent = (members: readonly RoomMember[]) =>
  members.some((member) => member.membership === 'join' && isMindroomAgentUserId(member.userId));

const publishedServerUrl = (
  published: AgentServer[],
  bindingState: OpenIdBindingState,
  trusted: Set<string> | undefined
): string | undefined =>
  bindingState === 'bound' ? trustedServers(published, trusted)[0]?.apiUrl : undefined;

const useRoutingConfig = (enabled = true) => {
  const bindingState = useOpenIdBindingState(enabled);
  const { computers } = useClientConfig().mindroom ?? {};
  const trusted = useMemo(() => trustedServerOrigins(computers), [computers]);
  // An unusable deployment value counts as unset, as it does in Settings.
  const deploymentUrl = resolveComputerApiUrl(computers?.apiUrl);
  return { bindingState, trusted, deploymentUrl };
};

/**
 * The room's MindRoom server: the one the room's agents published while the homeserver binds
 * tokens to it and it is trusted (`trustedServerOrigins`), else the deployment's. Never this
 * device's choice of server for agents' computers: call transcripts and plugin routes use the
 * backend serving the room. None in a room without a joined MindRoom agent. `pending` while
 * the room's member list or the homeserver's answer on binding tokens is still out, which can
 * change it. `unavailable` when only a trusted published server could be used and the binding
 * check failed.
 */
export const useRoomMindroomServer = (mx: MatrixClient, roomId: string) => {
  const { bindingState, trusted, deploymentUrl } = useRoutingConfig();
  // A room the client does not know yet has no agent; its members render again once it does.
  const room = mx.getRoom(roomId);
  const published = useRoomAgentServers(room);
  const members = useRoomMembers(mx, roomId);
  const membersSettled = useMemberListSettled(room);
  const hasAgent = useMemo(() => hasJoinedAgent(members), [members]);
  return {
    hasAgent,
    apiUrl: hasAgent
      ? (publishedServerUrl(published, bindingState, trusted) ?? deploymentUrl)
      : undefined,
    pending: bindingState === 'pending' || !membersSettled,
    unavailable:
      bindingState === 'unavailable' &&
      hasAgent &&
      !deploymentUrl &&
      trustedServers(published, trusted).length > 0,
  };
};

const EMPTY_ROUTES: ReadonlyMap<string, string> = new Map();

/** Route joined MindRoom rooms without loading their member lists; keep routes while paused. */
export const useRoomMindroomServerMap = (mx: MatrixClient, enabled: boolean) => {
  const { bindingState, trusted, deploymentUrl } = useRoutingConfig(enabled);
  const [version, refresh] = useForceUpdate();
  const ready = bindingState !== 'pending';
  useEffect(() => {
    if (!enabled || !ready) return undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onChange = () => {
      timer ??= setTimeout(() => {
        timer = undefined;
        refresh();
      }, 0);
    };
    const onState = (event: MatrixEvent) => {
      const type = event.getType();
      if (type === MINDROOM_SERVER_EVENT || isAgentTrustStateEvent(type)) onChange();
    };
    const onAccountData = (event: MatrixEvent) => {
      if (event.getType() === (EventType.Direct as string)) onChange();
    };
    const onMember = (_event: MatrixEvent, member: RoomMember) => {
      if (isMindroomAgentUserId(member.userId)) onChange();
    };
    mx.on(ClientEvent.Room, onChange);
    mx.on(ClientEvent.AccountData, onAccountData);
    mx.on(RoomEvent.MyMembership, onChange);
    mx.on(RoomStateEvent.Events, onState);
    mx.on(RoomMemberEvent.Membership, onMember);
    // Catch changes between reading room state in render and installing the listeners.
    onChange();
    return () => {
      clearTimeout(timer);
      mx.removeListener(ClientEvent.Room, onChange);
      mx.removeListener(ClientEvent.AccountData, onAccountData);
      mx.removeListener(RoomEvent.MyMembership, onChange);
      mx.removeListener(RoomStateEvent.Events, onState);
      mx.removeListener(RoomMemberEvent.Membership, onMember);
    };
  }, [mx, enabled, ready, refresh]);
  return useMemo((): ReadonlyMap<string, string> => {
    void version;
    if (bindingState === 'pending') return EMPTY_ROUTES;
    const directs = deploymentUrl
      ? mx.getAccountData(EventType.Direct)?.getContent<MDirectContent>()
      : undefined;
    const agentDirects = Object.entries(directs ?? {}).filter(
      ([userId, roomIds]) => isMindroomAgentUserId(userId) && Array.isArray(roomIds)
    );
    const routes = new Map<string, string>();
    for (const room of mx.getRooms()) {
      if (room.getMyMembership() !== 'join') continue;
      const published = roomAgentServers(room);
      const publishedUrl = publishedServerUrl(published, bindingState, trusted);
      if (publishedUrl) {
        routes.set(room.roomId, publishedUrl);
      } else if (
        deploymentUrl &&
        (published.length > 0 ||
          hasJoinedAgent(room.getJoinedMembers()) ||
          roomBoundRoster(room) !== undefined ||
          agentDirects.some(([userId, roomIds]) => {
            if (!roomIds.includes(room.roomId)) return false;
            const membership = room.getMember(userId)?.membership;
            return membership !== KnownMembership.Leave && membership !== KnownMembership.Ban;
          }))
      ) {
        routes.set(room.roomId, deploymentUrl);
      }
    }
    return routes;
  }, [mx, bindingState, trusted, deploymentUrl, version]);
};
