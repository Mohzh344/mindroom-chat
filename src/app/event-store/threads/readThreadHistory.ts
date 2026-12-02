import {
  anySignal,
  MatrixEvent,
  Method,
  RelationType,
  type IEvent,
  type MatrixClient,
  type Room,
} from 'matrix-js-sdk';
import to from 'await-to-js';
import { withBundledEditRoom } from '../../matrix/client/bundledEditRoom';
import { releaseDetachedDecryptionsOnAbort } from '../../matrix/client/detachedEventDecryption';
import { getSyncedEdit } from '../../matrix/client/syncedEdits';
import { isUnreadableYet } from '../../matrix/decryptionWaits';
import { cloneRawEvent, getSerializedReplacementEvent } from '../../matrix/editEvent';
import {
  collectKnownRedactedEventIds,
  createIsKnownRedacted,
  withoutRawReplacement,
} from '../../matrix/eventRevision';
import { collectMessageEdits, isEventOrderedAfter, resolveMessageEdits } from '../../matrix/room';
import { applyCachedRedactions } from '../cache/eventCacheEditUtils';
import { decryptWithoutCacheWriteThrough } from '../cache/eventRepository';
import { enqueueThreadBackfillJob, type BackfillScheduler } from '../engine';
import { isThreadHistoryUnavailable } from '../engine/threadRelationsFetcher';
import { getThreadTimelineEvents } from '../timeline/linkedTimelines';
import {
  MAX_FORK_DEPTH,
  cutThreadAtForkPoint,
  isThreadHistoryEvent,
  parseThreadForkRef,
  resolveHopRoom,
} from './threadFork';
import { compareThreadRenderOrder } from './threadRenderUtils';
import { isConfirmedMatrixEventId } from './threadRouteUtils';

export type ThreadHistory = {
  events: MatrixEvent[];
  edits: MatrixEvent[];
  complete: boolean;
  unavailable?: boolean;
  parentUnavailable?: boolean;
  supersedableIds?: ReadonlySet<string>;
};
export type ThreadHistorySources = {
  mx: MatrixClient;
  room: Room;
  scheduler: BackfillScheduler;
  signal: AbortSignal;
  cutoffEventId?: string;
  liveEvents?: readonly MatrixEvent[];
  redactions?: readonly MatrixEvent[];
  onThread?: (roomId: string, threadId: string) => void;
};

const emptyHistory = (): ThreadHistory => ({ events: [], edits: [], complete: false });
const unavailableHistory = (): ThreadHistory => ({ ...emptyHistory(), unavailable: true });

const readHop = async (
  { mx, room, scheduler, signal: dialog, liveEvents = [], redactions = [] }: ThreadHistorySources,
  threadId: string,
  cutoffEventId: string | undefined,
  shutdown: AbortSignal
): Promise<ThreadHistory> => {
  const mapEvent = (raw: Partial<IEvent>) =>
    new MatrixEvent(
      cloneRawEvent(withBundledEditRoom({ ...raw, room_id: raw.room_id ?? room.roomId }))
    );
  // /relations doesn't contain the root. Read it in parallel and cancel on close or shutdown.
  const { signal, cleanup } = anySignal([dialog, shutdown]);
  if (signal.aborted) return emptyHistory();
  const aborted = new Promise<undefined>((resolve) =>
    signal.addEventListener('abort', () => resolve(undefined), { once: true })
  );
  const requests = Promise.all([
    to(
      enqueueThreadBackfillJob({
        mx,
        scheduler,
        room,
        threadId,
        kind: 'thread-backfill-drain',
        mapEvent,
        signal,
      })
    ),
    to(
      mx.http?.authedRequest
        ? mx.http.authedRequest<Partial<IEvent>>(
            Method.Get,
            `/rooms/${encodeURIComponent(room.roomId)}/event/${encodeURIComponent(threadId)}`,
            undefined,
            undefined,
            { abortSignal: signal }
          )
        : mx.fetchRoomEvent(room.roomId, threadId)
    ),
  ]);
  const results = await Promise.race([requests, aborted]).finally(cleanup);
  if (!results || dialog.aborted || shutdown.aborted) return emptyHistory();
  const [[error, page], [rootError, rawRoot]] = results;
  if (isThreadHistoryUnavailable(error) || isThreadHistoryUnavailable(rootError))
    return unavailableHistory();

  const inRoom = (event: MatrixEvent) => event.getRoomId() === room.roomId;
  const remote = (page?.events ?? []).filter(inRoom);
  const exhausted = !!page && !page.nextBatchToken;
  const fetchedRoot = rawRoot && mapEvent(rawRoot);
  const rootVerified = !!fetchedRoot && inRoom(fetchedRoot) && fetchedRoot.getId() === threadId;
  const editsAuthoritative = exhausted && page.includesNestedRelations && rootVerified;
  const thread = editsAuthoritative ? undefined : room.getThread(threadId);
  const fallback = editsAuthoritative
    ? []
    : [
        thread?.rootEvent,
        room.findEventById(threadId),
        ...liveEvents,
        ...(thread ? getThreadTimelineEvents(thread) : []),
      ].filter((row): row is MatrixEvent => !!row && !row.status && inRoom(row));
  const liveRoot = isConfirmedMatrixEventId(threadId)
    ? fallback.find((row) => row.getId() === threadId)
    : undefined;
  const root = rootVerified
    ? fetchedRoot
    : liveRoot && mapEvent(withoutRawReplacement(liveRoot.event));
  const rowsById = new Map<string, MatrixEvent>();
  const fallbackEdits = new Map<string, Map<string, MatrixEvent>>();
  // Local edits are evidence only; rendering may have folded stale metadata into their content.
  for (const row of fallback) {
    const id = row.getId();
    if (!id || !isThreadHistoryEvent(row, threadId)) continue;
    const timeline = (id !== threadId && thread?.timelineSet) || room.getUnfilteredTimelineSet();
    const known = fallbackEdits.get(id) ?? new Map<string, MatrixEvent>();
    for (const edit of collectMessageEdits(id, row, timeline)) known.set(edit.getId() ?? '', edit);
    if (known.size) fallbackEdits.set(id, known);
    if (!exhausted && id !== threadId) rowsById.set(id, mapEvent(withoutRawReplacement(row.event)));
  }
  for (const row of remote) {
    const id = row.getId();
    if (id && id !== threadId && isThreadHistoryEvent(row, threadId)) rowsById.set(id, row);
  }
  if (root) rowsById.set(threadId, root);
  const rows = [...rowsById.values()].sort(compareThreadRenderOrder);
  const bundles = [...remote, ...(fetchedRoot && rootVerified ? [fetchedRoot] : [])]
    .filter((row) => rowsById.get(row.getId() ?? '') === row)
    .flatMap((row) => getSerializedReplacementEvent(row) ?? []);
  const batch = [
    ...remote,
    ...bundles,
    ...rows,
    ...redactions.filter(inRoom).map((event) => mapEvent(event.event)),
  ];
  const isKnownRedacted = createIsKnownRedacted(
    room,
    collectKnownRedactedEventIds(
      room,
      [...batch, ...fallback].map(({ event }) => event)
    )
  );
  applyCachedRedactions(room, batch);
  const cut = cutoffEventId ? cutThreadAtForkPoint(threadId, rows, cutoffEventId) : rows;
  if (!cut || (cutoffEventId && isKnownRedacted(cut.at(-1)!))) return emptyHistory();
  const targets = new Map(cut.map((row) => [row.getId(), row]));
  const editsById = new Map<string, MatrixEvent>();
  // When the server gives both forms, prefer the standalone wire event.
  for (const edit of [...bundles, ...remote]) {
    const id = edit.getId();
    const relation = edit.getRelation();
    const target = targets.get(relation?.event_id);
    if (
      id &&
      inRoom(edit) &&
      relation?.rel_type === RelationType.Replace &&
      target &&
      target.getSender() === edit.getSender() &&
      !isKnownRedacted(target) &&
      !isKnownRedacted(edit)
    )
      editsById.set(id, edit);
  }
  const events = cut.filter((row) => row.isRedacted() || !isKnownRedacted(row));
  const edits = [...editsById.values()];
  const copies = [...events, ...edits].filter(
    (event) => event.isEncrypted() && !event.isRedacted()
  );
  const decryptions = copies.map((copy) => decryptWithoutCacheWriteThrough(mx, copy));
  if (copies.length) releaseDetachedDecryptionsOnAbort(mx, copies, dialog);
  await Promise.all(decryptions);
  if (dialog.aborted || shutdown.aborted) return emptyHistory();
  const supersedableIds = new Set<string>();
  for (const [id, row] of targets) {
    if (!id || editsAuthoritative) continue;
    const candidates = [...(fallbackEdits.get(id)?.values() ?? [])];
    const synced = getSyncedEdit(id);
    if (synced && inRoom(synced) && synced.getSender() === row.getSender()) candidates.push(synced);
    const missing = candidates.filter(
      (edit) => !editsById.has(edit.getId() ?? '') && !isKnownRedacted(edit)
    );
    if (!missing.length) continue;
    const serverCandidates = edits.filter((edit) => edit.getRelation()?.event_id === id);
    const { aiRunSource } = resolveMessageEdits(row, serverCandidates);
    if (missing.some((edit) => !aiRunSource || isEventOrderedAfter(edit, aiRunSource)))
      supersedableIds.add(id);
  }
  return { events, edits, complete: editsAuthoritative, supersedableIds };
};

/** Reply Details only: read the leaf and each fork ancestor the same way, oldest segment first. */
export const readThreadHistory = async (
  sources: ThreadHistorySources,
  threadId: string
): Promise<ThreadHistory> => {
  const { mx, signal, onThread } = sources;
  const shutdown = sources.scheduler.abortSignal();
  let room = sources.room;
  let cutoffEventId = sources.cutoffEventId;
  let complete = true;
  let parentUnavailable = false;
  const hops: ThreadHistory[] = [];
  const visited = new Set<string>();
  while (!signal.aborted && !shutdown.aborted) {
    const key = `${room.roomId}\0${threadId}`;
    if (visited.has(key) || hops.length > MAX_FORK_DEPTH) {
      complete = false;
      break;
    }
    visited.add(key);
    onThread?.(room.roomId, threadId);
    // eslint-disable-next-line no-await-in-loop
    const hop = await readHop(
      { ...sources, room, liveEvents: hops.length ? undefined : sources.liveEvents },
      threadId,
      cutoffEventId,
      shutdown
    );
    if (signal.aborted || shutdown.aborted) return emptyHistory();
    if (hop.unavailable || resolveHopRoom(mx, sources.room, room.roomId) !== room) {
      if (!hops.length) return unavailableHistory();
      parentUnavailable = true;
      break;
    }
    hops.unshift(hop);
    complete &&= hop.complete;
    const root = hop.events.find((event) => event.getId() === threadId);
    if (!root || root.isRedacted()) break;
    if (isUnreadableYet(root)) {
      complete = false; // A key can reveal a previously unreadable fork reference.
      break;
    }
    const ref = parseThreadForkRef(root.getOriginalContent());
    if (!ref) break;
    const roomId = ref.roomId ?? room.roomId;
    onThread?.(roomId, ref.threadId);
    const parent = resolveHopRoom(mx, sources.room, roomId);
    if (!parent) {
      parentUnavailable = true;
      break;
    }
    room = parent;
    threadId = ref.threadId;
    cutoffEventId = ref.eventId;
  }
  return signal.aborted || shutdown.aborted
    ? emptyHistory()
    : {
        events: hops.flatMap((hop) => hop.events),
        edits: hops.flatMap((hop) => hop.edits),
        complete: complete && !parentUnavailable,
        parentUnavailable,
        supersedableIds: new Set(hops.flatMap((hop) => [...(hop.supersedableIds ?? [])])),
      };
};
