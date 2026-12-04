import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useStore } from 'jotai';
import { useTranslation } from 'react-i18next';
import {
  MatrixEventEvent,
  RelationType,
  RoomEvent,
  RoomStateEvent,
  type MatrixEvent,
  type Room,
  type RoomState,
} from 'matrix-js-sdk';
import {
  isNestedThreadReplyEvent,
  isZeroReplyStandaloneThreadRootEvent,
} from '../../event-store/threads/compactThreadRootData';
import { nextSnoozeWakeTs } from '../../event-store/threads/threadSnooze';
import { MINDROOM_THREAD_TAGS_EVENT } from '../../event-store/threads/threadTags';
import { useLatestRef } from '../../lib/hooks/useLatestRef';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { MINDROOM_ACTIVE_RUNS_EVENT } from '../../matrix/protocol/activeRunsContract';
import { hasActiveMindroomAgent } from '../../matrix/protocol/agentIdentity';
import { isAgentTrustStateEvent } from '../../matrix/protocol/agentRoomState';
import { isAiRunStreaming } from '../../matrix/protocol/aiRun';
import { MINDROOM_SCHEDULED_TASK_EVENT } from '../../matrix/protocol/scheduledTaskContract';
import { useMDirectContent } from '../../matrix/state/mDirectList';
import { StateEvent } from '../../matrix/types/room';
import {
  crossRoomThreadIndexAtom,
  getCrossRoomThreadIndexKey,
  type CrossRoomThreadIndexEntry,
} from '../cross-room/crossRoomThreadIndex';
import { receiptThreadIds } from '../overview/threadOverviewRefreshCounter';
import { useJoinedRoomThreadLists } from '../page/useJoinedRoomThreadLists';
import { subscribePendingThreadTags } from '../tags/threadTagPending';
import {
  buildRoomCatalog,
  getThreadRoomKind,
  useConversationRooms,
  type AllThreadsScope,
} from './roomCatalog';
import { useWorkflowDeadline } from '../cross-room/useWorkflowDeadline';
import { scanStandaloneThreadEntries, type StandaloneRoomEntries } from './standaloneThreadEntries';

const DEBOUNCE_MS = 150;
const ROOT_STATE_TYPES: ReadonlySet<string> = new Set([
  MINDROOM_THREAD_TAGS_EVENT,
  MINDROOM_SCHEDULED_TASK_EVENT,
  MINDROOM_ACTIVE_RUNS_EVENT,
]);

const shouldRescanTimeline = (
  event: MatrixEvent,
  room: Room,
  indexedEntries: ReadonlyMap<string, CrossRoomThreadIndexEntry>
): boolean => {
  const relation = event.getRelation?.();
  if (relation?.rel_type === RelationType.Replace) {
    if (isAiRunStreaming(event.getContent?.() ?? {})) return false;
    const targetId = relation.event_id;
    if (!targetId || indexedEntries.has(getCrossRoomThreadIndexKey(room.roomId, targetId))) {
      return false;
    }
    const target = room.findEventById?.(targetId);
    return Boolean(target && isZeroReplyStandaloneThreadRootEvent(target));
  }
  if (event.threadRootId && event.threadRootId !== event.getId?.()) return false;
  return !isNestedThreadReplyEvent(event);
};

/** A single client subscription tracks only the rooms in this overview. */
export const useAllThreadsRooms = (scope: AllThreadsScope, passive = false) => {
  const mx = useMatrixClient();
  const store = useStore();
  const { t } = useTranslation();
  const { rooms: conversationRooms, directIds, parents, visibleIds } = useConversationRooms(scope);
  const rawDirects = useMDirectContent();
  const visibleIdSet = useMemo(() => new Set(visibleIds), [visibleIds]);
  const roomById = useMemo(
    () => new Map(conversationRooms.map((room) => [room.roomId, room])),
    [conversationRooms]
  );
  const orderedRoomIds = useMemo(() => [...roomById.keys()], [roomById]);
  const threadListsSettled = useJoinedRoomThreadLists(true, orderedRoomIds, !passive);
  const [catalogVersion, bumpCatalogVersion] = useState(0);
  const [metaVersion, bumpMetaVersion] = useState(0);
  const [standalone, setStandalone] = useState(() => new Map<string, StandaloneRoomEntries>());
  const standaloneCache = useRef(standalone);
  const catalogDirtyOnReveal = useRef(false);
  const roomsById = useMemo(() => {
    void catalogVersion;
    return buildRoomCatalog({
      mx,
      rooms: conversationRooms,
      directIds,
      parents,
      visibleIds: visibleIdSet,
      mDirect: rawDirects,
      dmLabel: (name) => t('allThreads.badge.dm', { name }),
      agentLabel: (name) => t('allThreads.badge.agent', { name }),
    });
  }, [catalogVersion, conversationRooms, directIds, mx, parents, rawDirects, t, visibleIdSet]);
  const rooms = useMemo(() => [...roomsById.values()], [roomsById]);
  const hasMindroomAgents = useMemo(() => {
    void metaVersion;
    return (
      rooms.some((item) => item.kind === 'agent-dm') ||
      conversationRooms.some((room) => hasActiveMindroomAgent(room.getMembers?.() ?? []))
    );
  }, [conversationRooms, metaVersion, rooms]);
  const latest = useLatestRef({ roomById, visibleIdSet, directIds, rawDirects, roomsById });
  const onDirectSummary = useRef<(room: Room) => void>(undefined);

  const refreshStandalone = useCallback(
    (rooms: ReadonlyMap<string, Room>, refreshIds: Iterable<string>, userId: string) => {
      const next = new Map(standaloneCache.current);
      for (const id of next.keys()) if (!rooms.has(id)) next.delete(id);
      for (const id of refreshIds) {
        const room = rooms.get(id);
        if (room) next.set(id, scanStandaloneThreadEntries(room, userId));
      }
      standaloneCache.current = next;
      setStandalone(next);
    },
    []
  );
  const nextExpiryTs = useMemo(() => {
    if (passive) return undefined;
    return nextSnoozeWakeTs(
      Array.from(standalone.values(), (s) => s.nextScheduleExpiryTs),
      -Infinity
    );
  }, [passive, standalone]);
  const refreshExpired = useCallback(() => {
    const now = Date.now();
    const due: string[] = [];
    standaloneCache.current.forEach(({ nextScheduleExpiryTs }, roomId) => {
      if (nextScheduleExpiryTs !== undefined && nextScheduleExpiryTs <= now) due.push(roomId);
    });
    if (due.length) refreshStandalone(latest.current.roomById, due, mx.getSafeUserId());
  }, [latest, mx, refreshStandalone]);
  useWorkflowDeadline(refreshExpired, nextExpiryTs);

  // New catalog rooms are scanned once; metadata changes and index updates don't rescan them.
  useEffect(() => {
    if (passive) return;
    const previous = standaloneCache.current;
    const missing = conversationRooms.filter((room) => previous.get(room.roomId)?.room !== room);
    if (missing.length === 0 && previous.size === roomById.size) return;
    refreshStandalone(
      roomById,
      missing.map((room) => room.roomId),
      mx.getSafeUserId()
    );
  }, [conversationRooms, mx, passive, refreshStandalone, roomById]);

  useEffect(() => {
    if (passive) return undefined;
    const myUserId = mx.getSafeUserId();
    const dirtyRoomIds = new Set<string>();
    const changedDirects = new Set<string>();
    let metadataDirty = false;
    let catalogDirty = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const flush = () => {
      timer = undefined;
      const current = latest.current;
      const classificationChanged = [...changedDirects].some((id) => {
        const room = current.roomById.get(id);
        if (!room || !current.directIds.has(id)) return false;
        const isAgent = getThreadRoomKind(room, true, current.rawDirects) === 'agent-dm';
        return isAgent !== (current.roomsById.get(id)?.kind === 'agent-dm');
      });
      if (metadataDirty) bumpMetaVersion((version) => version + 1);
      if (catalogDirty || classificationChanged) bumpCatalogVersion((version) => version + 1);
      metadataDirty = false;
      catalogDirty = false;
      changedDirects.clear();
      if (dirtyRoomIds.size === 0) return;
      const presentIds = [...dirtyRoomIds].filter((id) => current.roomById.has(id));
      dirtyRoomIds.clear();
      if (presentIds.length > 0) refreshStandalone(current.roomById, presentIds, myUserId);
    };
    // Batch bursts without starving refreshes when events keep arriving.
    const schedule = () => {
      timer ??= setTimeout(flush, DEBOUNCE_MS);
    };
    onDirectSummary.current = (room) => {
      const current = latest.current;
      const id = room.roomId;
      if (!current.directIds.has(id) || current.roomById.get(id) !== room) return;
      changedDirects.add(id);
      schedule();
    };
    const dirtyRoom = (id: string | undefined) => {
      if (!id || !latest.current.roomById.has(id)) return;
      dirtyRoomIds.add(id);
      schedule();
    };
    const onTimelineEvent = (
      event: MatrixEvent,
      room?: Room,
      _start?: boolean,
      removed?: boolean
    ) => {
      const id = room?.roomId ?? event.getRoomId?.();
      if (!id || !latest.current.roomById.has(id)) return;
      const target = room ?? latest.current.roomById.get(id);
      if (
        target &&
        (removed ||
          shouldRescanTimeline(event, target, store.get(crossRoomThreadIndexAtom).entries))
      ) {
        dirtyRoom(id);
      }
    };
    const onReset = (room?: Room) => {
      if (!room || !latest.current.roomById.has(room.roomId)) return;
      dirtyRoom(room.roomId);
      metadataDirty = true;
    };
    const onReceipt = (event: MatrixEvent, room: Room) => {
      const id = room.roomId;
      if (latest.current.roomById.has(id) && receiptThreadIds(event, myUserId) === undefined)
        dirtyRoom(id);
    };
    const onRedaction = (event: MatrixEvent, room: Room) =>
      dirtyRoom(room?.roomId ?? event.getRoomId?.());
    const onName = (room: Room) => {
      if (!room || !latest.current.visibleIdSet.has(room.roomId)) return;
      catalogDirty = true;
      schedule();
    };
    const onMembers = (event: MatrixEvent, state: RoomState) => {
      const id = state?.roomId ?? event.getRoomId?.();
      if (!id || !latest.current.roomById.has(id)) return;
      metadataDirty = true;
      if (latest.current.directIds.has(id)) changedDirects.add(id);
      schedule();
    };
    const onState = (event: MatrixEvent, state: RoomState) => {
      const id = state?.roomId ?? event.getRoomId?.();
      if (!id || !latest.current.visibleIdSet.has(id)) return;
      const type = event.getType();
      if (type === (StateEvent.RoomCanonicalAlias as string) && event.getStateKey() === '') {
        catalogDirty = true;
        schedule();
      }
      if (!latest.current.roomById.has(id)) return;
      if (ROOT_STATE_TYPES.has(type)) dirtyRoom(id);
      if (isAgentTrustStateEvent(type)) {
        if (latest.current.directIds.has(id)) changedDirects.add(id);
        metadataDirty = true;
        schedule();
      } else if (type === (StateEvent.RoomCreate as string) && event.getStateKey() === '') {
        metadataDirty = true;
        schedule();
      }
    };
    const onDecrypted = (event: MatrixEvent) => onTimelineEvent(event);
    const onLocalEcho = (event: MatrixEvent, room: Room) => onTimelineEvent(event, room);

    if (catalogDirtyOnReveal.current) {
      catalogDirty = true;
      metadataDirty = true;
      latest.current.roomById.forEach((_room, id) => dirtyRoomIds.add(id));
      flush();
    }
    catalogDirtyOnReveal.current = false;
    mx.on(RoomEvent.Name, onName);
    mx.on(RoomEvent.Timeline, onTimelineEvent);
    mx.on(RoomEvent.TimelineReset, onReset);
    mx.on(RoomEvent.LocalEchoUpdated, onLocalEcho);
    mx.on(RoomEvent.Redaction, onRedaction);
    mx.on(RoomEvent.RedactionCancelled, onRedaction);
    mx.on(RoomEvent.Receipt, onReceipt);
    mx.on(RoomStateEvent.Members, onMembers);
    mx.on(RoomStateEvent.Events, onState);
    mx.on(MatrixEventEvent.Decrypted, onDecrypted);
    const unsubscribePendingTags = subscribePendingThreadTags((roomId) => {
      const { roomById } = latest.current;
      if (!roomById.has(roomId)) return;
      dirtyRoomIds.delete(roomId);
      refreshStandalone(roomById, [roomId], myUserId);
    });
    return () => {
      unsubscribePendingTags();
      catalogDirtyOnReveal.current = true;
      onDirectSummary.current = undefined;
      clearTimeout(timer);
      mx.removeListener(RoomEvent.Name, onName);
      mx.removeListener(RoomEvent.Timeline, onTimelineEvent);
      mx.removeListener(RoomEvent.TimelineReset, onReset);
      mx.removeListener(RoomEvent.LocalEchoUpdated, onLocalEcho);
      mx.removeListener(RoomEvent.Redaction, onRedaction);
      mx.removeListener(RoomEvent.RedactionCancelled, onRedaction);
      mx.removeListener(RoomEvent.Receipt, onReceipt);
      mx.removeListener(RoomStateEvent.Members, onMembers);
      mx.removeListener(RoomStateEvent.Events, onState);
      mx.removeListener(MatrixEventEvent.Decrypted, onDecrypted);
    };
  }, [latest, mx, passive, refreshStandalone, store]);

  // The SDK emits Summary on the room, not on the client.
  useEffect(() => {
    if (passive) return undefined;
    const cleanups: (() => void)[] = [];
    roomById.forEach((room, id) => {
      if (!directIds.has(id)) return;
      if (typeof room.on !== 'function' || typeof room.removeListener !== 'function') return;
      const onSummary = () => onDirectSummary.current?.(room);
      room.on(RoomEvent.Summary, onSummary);
      cleanups.push(() => room.removeListener(RoomEvent.Summary, onSummary));
    });
    return () => cleanups.forEach((cleanup) => cleanup());
  }, [directIds, passive, roomById]);

  return {
    rooms,
    roomsById,
    roomById,
    conversationRooms,
    orderedRoomIds,
    visibleIds,
    parents,
    hasMindroomAgents,
    threadListsSettled,
    metaVersion,
    standalone,
  };
};
