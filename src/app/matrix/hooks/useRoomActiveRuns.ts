import {
  ClientEvent,
  RoomEvent,
  RoomStateEvent,
  SyncState,
  type MatrixEvent,
  type Room,
  type RoomMember,
  type RoomState,
  type SyncStateData,
} from 'matrix-js-sdk';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { isMindroomAgentUserIdForViewer } from '../protocol/agentIdentity';
import { isAgentTrustStateEvent, roomTrustedAgents } from '../protocol/agentRoomState';
import {
  createExpiryTimer,
  MINDROOM_ACTIVE_RUNS_EVENT,
  roomActiveRuns,
  type RoomActiveRuns,
} from '../protocol/activeRunsContract';

const isCachedSync = (room: Room | null): boolean =>
  room?.client?.getSyncStateData?.()?.fromCache === true;

const toValue = (room: Room | null): RoomActiveRuns => {
  const { runs, threads } = roomActiveRuns(isCachedSync(room) ? null : room);
  return { runs, threads };
};

/**
 * Live `io.mindroom.active_runs` for `room`. Keeps expiry in a timer so heartbeats with unchanged
 * runs/threads extend TTL without re-rendering consumers, and skips reads on unrelated renders.
 */
export const useRoomActiveRuns = (room: Room | null): RoomActiveRuns => {
  const [state, setState] = useState(() => ({ room, value: toValue(room) }));
  let { value } = state;
  if (state.room !== room) {
    value = toValue(room);
    setState({ room, value });
  }
  const valueRef = useRef(value);
  useLayoutEffect(() => {
    valueRef.current = value;
  }, [value]);

  useEffect(() => {
    if (!room) return undefined;
    // Replaying a saved sync warms the room, but its running jobs may have already finished.
    // Once synced, an unchanged run in the store is still current; a delta need not repeat it.
    let awaitingServer = isCachedSync(room);
    const sync = () => {
      const { runs, threads, nextExpiryTs } = roomActiveRuns(awaitingServer ? null : room);
      expiryTimer.arm(nextExpiryTs);
      if (threads === valueRef.current.threads && runs === valueRef.current.runs) return;
      const next = { runs, threads };
      valueRef.current = next;
      setState({ room, value: next });
    };
    const expiryTimer = createExpiryTimer(sync);
    const onState = (e: MatrixEvent) => {
      const type = e.getType();
      if (type === MINDROOM_ACTIVE_RUNS_EVENT || isAgentTrustStateEvent(type)) sync();
    };
    const onMember = (_e: MatrixEvent, _s: RoomState, m: RoomMember) => {
      if (
        isMindroomAgentUserIdForViewer(m.userId, room.myUserId) ||
        valueRef.current.runs.some((run) => run.agentId === m.userId) ||
        roomTrustedAgents(room).has(m.userId)
      )
        sync();
    };
    const onSync = (next: SyncState, _previous: SyncState | null, data?: SyncStateData) => {
      if ((next !== SyncState.Prepared && next !== SyncState.Syncing) || data?.fromCache) return;
      awaitingServer = false;
      room.client.removeListener(ClientEvent.Sync, onSync);
      sync();
    };
    if (awaitingServer) room.client.on(ClientEvent.Sync, onSync);
    room.on(RoomStateEvent.Events, onState);
    room.on(RoomStateEvent.Members, onMember);
    room.on(RoomEvent.CurrentStateUpdated, sync);
    room.on(RoomEvent.Redaction, sync);
    sync();
    return () => {
      expiryTimer.clear();
      if (awaitingServer) room.client.removeListener(ClientEvent.Sync, onSync);
      room.removeListener(RoomStateEvent.Events, onState);
      room.removeListener(RoomStateEvent.Members, onMember);
      room.removeListener(RoomEvent.CurrentStateUpdated, sync);
      room.removeListener(RoomEvent.Redaction, sync);
    };
  }, [room]);

  return value;
};
