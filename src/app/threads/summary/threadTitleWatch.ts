import {
  MatrixEventEvent,
  RelationType,
  RoomEvent,
  RoomStateEvent,
  type MatrixClient,
  type MatrixEvent,
  type Room,
  type Thread,
} from 'matrix-js-sdk';
import { isRecord } from '../../lib/isRecord';
import { watchRoomThreads } from '../../matrix/watchRoomThreads';
import {
  getThreadSummaryEventInfo,
  getThreadSummaryInfo,
  hasThreadSummary,
  isThreadSummaryEvent,
  THREAD_SUMMARY_METADATA_KEY,
  type ThreadSummaryInfo,
} from '../../matrix/protocol/threadSummary';
import { getAppliedEdit } from '../../matrix/protocol/untrustedContent';
import {
  forgetRedactedThreadSummaries,
  getThreadSummaryStateSnapshot,
  runThreadSummaryBatch,
  storeThreadSummaryInState,
  subscribeToThreadSummaryState,
} from '../../event-store/threads/threadSummaryState';

// A device can learn a title from room state or from a loaded title notice, including
// the server summary's latest-event wrapper. Persist it so a later reply or reload
// doesn't lose it. Encrypted rooms publish titles through encrypted notices only.

const isUndecrypted = (event: MatrixEvent): boolean =>
  event.isEncrypted() &&
  (event.isBeingDecrypted() || event.isDecryptionFailure() || event.getClearContent() === null);

const getThreadRootId = (event: MatrixEvent): string | undefined => {
  if (event.threadRootId) return event.threadRootId;
  const relation: unknown = event.getOriginalContent()['m.relates_to'];
  if (
    isRecord(relation) &&
    relation.rel_type === RelationType.Thread &&
    typeof relation.event_id === 'string'
  )
    return relation.event_id;
  return undefined;
};

const findAppliedEditTarget = (room: Room, edit: MatrixEvent): MatrixEvent | undefined => {
  if (!hasThreadSummary(edit.getContent())) return undefined;
  const id = edit.getAssociatedId();
  if (!id) return undefined;
  const isTarget = (event: MatrixEvent | null | undefined): event is MatrixEvent =>
    event?.getId() === id && event.replacingEvent() === edit;
  const rootId = edit.threadRootId;
  const latest = rootId ? room.getThread(rootId)?.replyToEvent : undefined;
  if (isTarget(latest)) return latest;
  const target = room.findEventById(id);
  if (isTarget(target)) return target;
  // An unstamped bundled edit may only be held on an unopened thread's latest reply.
  if (!rootId) {
    for (const thread of room.getThreads()) {
      const reply = thread.replyToEvent;
      if (isTarget(reply)) return reply;
    }
  }
  return undefined;
};

const getNoticeTitle = (room: Room, rootId: string, event: MatrixEvent, checkCanonical = false) => {
  if (
    event.status !== null ||
    isUndecrypted(event) ||
    event.isRedacted() ||
    event.isRelation(RelationType.Replace) ||
    !isThreadSummaryEvent(event)
  )
    return undefined;
  // The content guard hides failed edits, but the SDK still exposes their timestamp.
  const edit = getAppliedEdit(event);
  if (edit && (isUndecrypted(edit) || edit.isRedacted())) return undefined;
  const id = event.getId();
  const editId = edit?.getId() ?? event.replacingEventId();
  if (!id || id === rootId || (editId && room.redactedBundledEdits.has(editId))) return undefined;
  // Only detached copies need a separate check against the SDK's redacted timeline event.
  if (
    checkCanonical &&
    (room.findEventById(id)?.isRedacted() || (editId && room.findEventById(editId)?.isRedacted()))
  )
    return undefined;
  const info = getThreadSummaryEventInfo(event);
  return info?.summaryText && info.eventTs !== undefined ? info : undefined;
};

const isExcludedRevision = (info: ThreadSummaryInfo, excluded?: ThreadSummaryInfo): boolean => {
  if (excluded?.replacingEventId) return info.replacingEventId === excluded.replacingEventId;
  return !!excluded?.eventId && info.eventId === excluded.eventId;
};

/** Reads loaded notices and listens directly to detached latest-event wrappers. */
const createThreadTitleReader = (sessionId: string) => {
  type Scan = { seen: WeakSet<MatrixEvent>; lastEvents?: MatrixEvent[]; lastLength: number };
  const scanned = new WeakMap<Thread, Scan>();
  const awaiting = new WeakSet<MatrixEvent>();
  const stops = new Set<() => void>();
  const read = (room: Room, thread: Thread, removed?: ThreadSummaryInfo) => {
    const rescan = removed !== undefined;
    const { events, replyToEvent: latest } = thread;
    const edit = latest && getAppliedEdit(latest);
    const pending = latest && isUndecrypted(latest) ? latest : edit;
    const waiting = !!pending && isUndecrypted(pending);
    if (waiting && !awaiting.has(pending)) {
      awaiting.add(pending);
      const stop = () => {
        pending.off(MatrixEventEvent.Decrypted, onDecrypted);
        stops.delete(stop);
      };
      const onDecrypted = () => {
        // A detached wrapper may not re-emit on the client, even when a key arrives later.
        if (pending.isDecryptionFailure()) return;
        stop();
        read(room, thread);
      };
      pending.on(MatrixEventEvent.Decrypted, onDecrypted);
      stops.add(stop);
    }

    const state: Scan = scanned.get(thread) ?? { seen: new WeakSet(), lastLength: 0 };
    const scanAll = rescan || state.lastEvents !== events;
    if (latest && waiting) state.seen.delete(latest);
    const infos: ThreadSummaryInfo[] = [];
    let added = 0;
    const collect = (event: MatrixEvent) => {
      if (!state.seen.has(event)) added += 1;
      // A local echo or a pending latest wrapper may become readable in place.
      if (event.status !== null || (event === latest && waiting)) return;
      state.seen.add(event); // Client Decrypted/Replaced handles later content changes.
      const info = getNoticeTitle(room, thread.id, event);
      if (info && !isExcludedRevision(info, removed)) infos.push(info);
    };
    let tail = events.length;
    while (tail > 0 && (scanAll || !state.seen.has(events[tail - 1]!))) collect(events[--tail]!);
    const suffix = infos.splice(0).reverse();
    let head = 0;
    while (head < tail && !state.seen.has(events[head]!)) collect(events[head++]!);
    // Growth unaccounted for by the two edges can be an out-of-order insertion.
    if (tail > 0 && added < events.length - state.lastLength) {
      for (let i = head; i < tail; i += 1) if (!state.seen.has(events[i]!)) collect(events[i]!);
    }
    let listed: ThreadSummaryInfo | undefined;
    if (latest?.status === null && !waiting && (rescan || !state.seen.has(latest))) {
      state.seen.add(latest);
      const info = getNoticeTitle(room, thread.id, latest, true);
      if (info && !isExcludedRevision(info, removed)) listed = info;
    }
    state.lastEvents = events;
    state.lastLength = events.length;
    scanned.set(thread, state);
    if (listed || infos.length || suffix.length)
      storeThreadSummaryInState(sessionId, room.roomId, thread.id, listed, ...infos, ...suffix);
  };
  return { read, stop: () => stops.forEach((stop) => stop()) };
};

/** The title a room's state holds for one thread, dated by the state event. */
const getStateTitle = (event: MatrixEvent): ThreadSummaryInfo | undefined => {
  const content = event.getContent();
  const info = getThreadSummaryInfo({ [THREAD_SUMMARY_METADATA_KEY]: content });
  if (!info?.summaryText) return undefined;
  const eventId = typeof content.event_id === 'string' ? content.event_id : undefined;
  return { ...info, eventTs: event.getTs(), ...(eventId ? { eventId } : {}) };
};

/** Saves the titles a room holds as state, now and as they change. Returns what stops it. */
const keepStateTitles = (sessionId: string, room: Room): (() => void) => {
  const save = (event: MatrixEvent) => {
    const threadRootId = event.getStateKey();
    if (event.getType() !== THREAD_SUMMARY_METADATA_KEY || !threadRootId?.startsWith('$')) return;
    if (room.hasEncryptionStateEvent()) return;
    const info = getStateTitle(event);
    if (info) storeThreadSummaryInState(sessionId, room.roomId, threadRootId, info);
  };
  room.currentState.getStateEvents(THREAD_SUMMARY_METADATA_KEY).forEach(save);
  room.on(RoomStateEvent.Events, save);
  return () => {
    room.removeListener(RoomStateEvent.Events, save);
  };
};

/**
 * Keeps the titles of every room's threads in the session's thread summary state: from the room's
 * state, and from the events each thread holds whenever the SDK announces or updates it. Returns
 * what stops it.
 */
export const keepThreadTitles = (mx: MatrixClient, sessionId: string): (() => void) => {
  const readers = new WeakMap<Room, ReturnType<typeof createThreadTitleReader>>();
  const publish = (room: Room, event: MatrixEvent) => {
    if (event.isDecryptionFailure()) return;
    const notice = event.isRelation(RelationType.Replace)
      ? findAppliedEditTarget(room, event)
      : event;
    if (!notice) return;
    const rootId = getThreadRootId(notice);
    if (!rootId) return;
    if (room.redactedBundledEdits.size) {
      const winner = getThreadSummaryStateSnapshot(sessionId, room.roomId).get(rootId);
      const editId = winner?.replacingEventId;
      if (
        winner &&
        editId &&
        winner.eventId === notice.getId() &&
        room.redactedBundledEdits.has(editId)
      ) {
        // The SDK already removed this bundled edit, but emits no Room.Redaction for it.
        forgetRedactedThreadSummaries(sessionId, room.roomId, new Set([editId]));
        return;
      }
    }
    const info = getNoticeTitle(room, rootId, notice, true);
    if (info) storeThreadSummaryInState(sessionId, room.roomId, rootId, info);
  };
  const onSummaryChanged = (event: MatrixEvent) => {
    const roomId = event.getRoomId();
    const room = roomId && mx.getRoom(roomId);
    if (room) publish(room, event);
  };
  mx.on(MatrixEventEvent.Decrypted, onSummaryChanged);
  mx.on(MatrixEventEvent.Replaced, onSummaryChanged);
  const stopRooms = watchRoomThreads(mx, {
    onThread: (room, thread) => readers.get(room)?.read(room, thread),
    onRoom: (room) => {
      const { roomId } = room;
      const reader = createThreadTitleReader(sessionId);
      readers.set(room, reader);
      let known = getThreadSummaryStateSnapshot(sessionId, roomId);
      const stopSummary = subscribeToThreadSummaryState(sessionId, roomId, () => {
        const prev = known;
        const next = getThreadSummaryStateSnapshot(sessionId, roomId);
        known = next;
        for (const [rootId, removed] of prev) {
          if (next.has(rootId)) continue;
          // Let the SDK finish applying the redaction before reading the surviving notices.
          queueMicrotask(() => {
            if (readers.get(room) !== reader || known.has(rootId)) return;
            // Clearing shared state drops the subscription without a notification.
            if (known !== getThreadSummaryStateSnapshot(sessionId, roomId)) return;
            const thread = room.getThread(rootId);
            if (thread) reader.read(room, thread, removed);
          });
        }
      });
      const stopState = keepStateTitles(sessionId, room);
      const onEcho = (event: MatrixEvent) => {
        if (event.status === null) publish(room, event);
      };
      room.on(RoomEvent.LocalEchoUpdated, onEcho);
      return () => {
        readers.delete(room);
        reader.stop();
        room.off(RoomEvent.LocalEchoUpdated, onEcho);
        stopSummary();
        stopState();
      };
    },
    batchInitial: (room, initialize) => runThreadSummaryBatch(sessionId, room.roomId, initialize),
  });
  return () => {
    mx.off(MatrixEventEvent.Decrypted, onSummaryChanged);
    mx.off(MatrixEventEvent.Replaced, onSummaryChanged);
    stopRooms();
  };
};
