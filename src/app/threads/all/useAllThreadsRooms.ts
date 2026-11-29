import { useEffect, useMemo, useRef, useState } from 'react';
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
import { MINDROOM_THREAD_TAGS_EVENT } from '../../event-store/threads/threadTags';
import { useLatestRef } from '../../lib/hooks/useLatestRef';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { MINDROOM_ACTIVE_RUNS_EVENT } from '../../matrix/protocol/activeRunsContract';
import { getOneToOneAgentPartnerId } from '../../matrix/protocol/agentDirectRoom';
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
import { buildRoomCatalog, useConversationRooms, type AllThreadsScope } from './roomCatalog';
import { scanStandaloneThreadEntries } from './standaloneThreadEntries';

const DEBOUNCE_MS = 150;
const EMPTY_AGENT_IDS: ReadonlySet<string> = new Set();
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

type StandaloneCache = ReadonlyMap<string, CrossRoomThreadIndexEntry[]>;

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
  const roomIds = useMemo(() => new Set(orderedRoomIds), [orderedRoomIds]);
  const threadListsSettled = useJoinedRoomThreadLists(true, orderedRoomIds, !passive);
  const [catalogVersion, bumpCatalogVersion] = useState(0);
  const [metaVersion, bumpMetaVersion] = useState(0);
  const [standalone, setStandalone] = useState<StandaloneCache>(() => new Map());
  const catalogDirtyOnReveal = useRef(false);
  const scannedRooms = useRef(new Map<string, Room>());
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
  const roomIdsRef = useLatestRef(roomIds);
  const latest = useLatestRef({ roomById, visibleIdSet, directIds, rawDirects, roomsById });

  // New catalog rooms are scanned once; metadata changes and index updates don't rescan them.
  useEffect(() => {
    if (passive) return;
    const userId = mx.getSafeUserId();
    const previous = scannedRooms.current;
    const missing = conversationRooms.filter((room) => previous.get(room.roomId) !== room);
    if (missing.length === 0 && previous.size === roomById.size) return;
    scannedRooms.current = roomById;
    const updates = missing.map(
      (room) => [room.roomId, scanStandaloneThreadEntries(room, userId)] as const
    );
    setStandalone((old) => {
      const next = new Map(old);
      for (const id of old.keys()) if (!roomById.has(id)) next.delete(id);
      updates.forEach(([id, entries]) => next.set(id, entries));
      return next;
    });
  }, [conversationRooms, mx, passive, roomById]);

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
        return (
          room &&
          Boolean(getOneToOneAgentPartnerId(room, EMPTY_AGENT_IDS, current.rawDirects)) !==
            (current.roomsById.get(id)?.kind === 'agent-dm')
        );
      });
      if (metadataDirty) bumpMetaVersion((version) => version + 1);
      if (catalogDirty || classificationChanged) bumpCatalogVersion((version) => version + 1);
      metadataDirty = false;
      catalogDirty = false;
      changedDirects.clear();
      if (dirtyRoomIds.size === 0) return;
      const updates = [...dirtyRoomIds].flatMap((id) => {
        const room = current.roomById.get(id);
        return room ? [[id, scanStandaloneThreadEntries(room, myUserId)] as const] : [];
      });
      dirtyRoomIds.clear();
      if (updates.length > 0) setStandalone((old) => new Map([...old, ...updates]));
    };
    // Batch bursts without starving refreshes when events keep arriving.
    const schedule = () => {
      timer ??= setTimeout(flush, DEBOUNCE_MS);
    };
    const dirtyRoom = (id: string | undefined) => {
      if (!id || !roomIdsRef.current.has(id)) return;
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
      if (!id || !roomIdsRef.current.has(id)) return;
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
      if (!room || !roomIdsRef.current.has(room.roomId)) return;
      dirtyRoom(room.roomId);
      metadataDirty = true;
    };
    const onReceipt = (event: MatrixEvent, room: Room) => {
      const id = room.roomId;
      if (roomIdsRef.current.has(id) && receiptThreadIds(event, myUserId) === undefined)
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
      if (!id || !roomIdsRef.current.has(id)) return;
      metadataDirty = true;
      if (latest.current.directIds.has(id)) changedDirects.add(id);
      schedule();
    };
    const onState = (event: MatrixEvent, state: RoomState) => {
      const id = state?.roomId ?? event.getRoomId?.();
      if (!id || !roomIdsRef.current.has(id)) return;
      const type = event.getType();
      if (ROOT_STATE_TYPES.has(type)) dirtyRoom(id);
      if (isAgentTrustStateEvent(type) && latest.current.directIds.has(id)) {
        changedDirects.add(id);
        schedule();
      }
      if (event.getStateKey() !== '') return;
      if (type === (StateEvent.RoomCanonicalAlias as string)) {
        catalogDirty = true;
        schedule();
      }
      if (
        type === (StateEvent.RoomPowerLevels as string) ||
        type === (StateEvent.RoomCreate as string)
      ) {
        metadataDirty = true;
        schedule();
      }
    };
    const onDecrypted = (event: MatrixEvent) => onTimelineEvent(event);
    const onLocalEcho = (event: MatrixEvent, room: Room) => onTimelineEvent(event, room);

    if (catalogDirtyOnReveal.current) {
      catalogDirty = true;
      metadataDirty = true;
      roomIdsRef.current.forEach((id) => dirtyRoomIds.add(id));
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
    return () => {
      catalogDirtyOnReveal.current = true;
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
  }, [latest, mx, passive, roomIdsRef, store]);

  return {
    rooms,
    roomsById,
    roomIds,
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
