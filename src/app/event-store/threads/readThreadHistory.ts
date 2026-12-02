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
import { getAiRunInfo, getStreamStatusFromContent } from '../../matrix/protocol/aiRun';
import { collectMessageEdits, isEventOrderedAfter, resolveMessageEdits } from '../../matrix/room';
import { applyCachedRedactions } from '../cache/eventCacheEditUtils';
import { decryptWithoutCacheWriteThrough } from '../cache/eventRepository';
import { fetchCostRelations, isThreadHistoryUnavailable, type BackfillScheduler } from '../engine';
import { getThreadTimelineEvents } from '../timeline/linkedTimelines';
import {
  MAX_FORK_DEPTH,
  cutThreadAtForkPoint,
  isThreadHistoryEvent,
  parseThreadForkRef,
  resolveHopRoom,
} from './threadFork';
import { UNKNOWN_COST_ENDINGS } from './threadConversationCost';
import { compareThreadRenderOrder } from './threadRenderUtils';
import { isConfirmedMatrixEventId } from './threadRouteUtils';

export type ThreadHistory = {
  events: MatrixEvent[];
  edits: MatrixEvent[];
  complete: boolean;
  unavailable?: boolean;
  parentUnavailable?: boolean;
  unreadableEvents?: MatrixEvent[];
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
  isTrustedSender?: (userId: string) => boolean;
  ignoredUserIds?: ReadonlySet<string>;
  onThread?: (roomId: string, threadId: string) => void;
};

const emptyHistory = (): ThreadHistory => ({ events: [], edits: [], complete: false });
const unavailableHistory = (): ThreadHistory => ({ ...emptyHistory(), unavailable: true });
const MAX_TARGETED_EDIT_LOOKUPS = 24;
const EDIT_LOOKUP_CONCURRENCY = 6;

const hasFinalBundle = (row: MatrixEvent, bundle: MatrixEvent): boolean => {
  if (isUnreadableYet(bundle)) return true;
  const { content, shown } = resolveMessageEdits(row, [bundle]);
  const run = shown && getAiRunInfo(content);
  // A text-only edit can borrow a run, and an older stream status can change unknown amounts.
  return (
    !!run &&
    (!!getStreamStatusFromContent(content) ||
      UNKNOWN_COST_ENDINGS.has(run.status ?? '') ||
      ((run.costUnknown !== undefined || run.costUsd !== undefined) &&
        (run.inputTokens !== undefined || run.outputTokens !== undefined)))
  );
};

type ReadLifetime = { signal: AbortSignal; aborted: Promise<undefined> };

const readHop = async (
  {
    mx,
    room,
    scheduler,
    signal: dialog,
    liveEvents = [],
    redactions = [],
    isTrustedSender = () => true,
    ignoredUserIds,
  }: ThreadHistorySources,
  threadId: string,
  cutoffEventId: string | undefined,
  { signal, aborted }: ReadLifetime
): Promise<ThreadHistory> => {
  const whileReading = <T>(requests: Promise<T>) => Promise.race([requests, aborted]);
  const mapEvent = (raw: Partial<IEvent>) =>
    new MatrixEvent(
      cloneRawEvent(withBundledEditRoom({ ...raw, room_id: raw.room_id ?? room.roomId }))
    );
  const fetchRelations = (relation: Parameters<typeof fetchCostRelations>[1], eventId = threadId) =>
    to(
      fetchCostRelations({ mx, scheduler, roomId: room.roomId, eventId, mapEvent, signal }, relation)
    );
  // /relations doesn't contain the root. Read it in parallel and cancel on close or shutdown.
  const initial = await whileReading(
    Promise.all([
      fetchRelations(RelationType.Thread),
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
    ])
  );
  if (!initial || signal.aborted) return emptyHistory();
  const [[error, page], [rootError, rawRoot]] = initial;
  if (isThreadHistoryUnavailable(error) || isThreadHistoryUnavailable(rootError))
    return unavailableHistory();

  const inRoom = (event: MatrixEvent) => event.getRoomId() === room.roomId;
  const remote = (page?.events ?? []).filter(inRoom);
  const exhausted = !!page && !page.nextBatchToken;
  const fetchedRoot = rawRoot && mapEvent(rawRoot);
  const rootVerified = !!fetchedRoot && inRoom(fetchedRoot) && fetchedRoot.getId() === threadId;
  const thread = room.getThread(threadId);
  const local = [
    thread?.rootEvent,
    room.findEventById(threadId),
    ...liveEvents,
    ...(thread ? getThreadTimelineEvents(thread) : []),
  ].filter((row): row is MatrixEvent => !!row && !row.status && inRoom(row));
  const liveRoot = isConfirmedMatrixEventId(threadId)
    ? local.find((row) => row.getId() === threadId)
    : undefined;
  const root = rootVerified
    ? fetchedRoot
    : liveRoot && mapEvent(withoutRawReplacement(liveRoot.event));
  const rowsById = new Map<string, MatrixEvent>();
  const fallbackEdits = new Map<string, MatrixEvent[]>();
  const trusted = (event: MatrixEvent) => {
    const sender = event.getSender() ?? '';
    return isTrustedSender(sender) && !ignoredUserIds?.has(sender);
  };
  // Local edits are evidence only; rendering may have folded stale metadata into their content.
  for (const row of local) {
    const id = row.getId();
    if (!id || !isThreadHistoryEvent(row, threadId)) continue;
    if (!exhausted && id !== threadId) rowsById.set(id, mapEvent(withoutRawReplacement(row.event)));
    if (!trusted(row)) continue;
    const timeline = (id !== threadId && thread?.timelineSet) || room.getUnfilteredTimelineSet();
    const known = collectMessageEdits(id, row, timeline);
    if (known.length) fallbackEdits.set(id, [...(fallbackEdits.get(id) ?? []), ...known]);
  }
  for (const row of remote) {
    const id = row.getId();
    if (id && id !== threadId && isThreadHistoryEvent(row, threadId)) rowsById.set(id, row);
  }
  if (root) rowsById.set(threadId, root);
  const rows = [...rowsById.values()].sort(compareThreadRenderOrder);
  const batch = [
    ...remote,
    ...rows,
    ...redactions.filter(inRoom).map((event) => mapEvent(event.event)),
  ];
  const knownRedacted = collectKnownRedactedEventIds(
    room,
    [...batch, ...local].map(({ event }) => event)
  );
  const isKnownRedacted = createIsKnownRedacted(room, knownRedacted);
  applyCachedRedactions(room, batch);
  const cut = cutoffEventId ? cutThreadAtForkPoint(threadId, rows, cutoffEventId) : rows;
  if (!cut || (cutoffEventId && isKnownRedacted(cut.at(-1)!))) return emptyHistory();
  const targets = new Map<string, MatrixEvent>();
  const bundles = new Map<string, MatrixEvent>();
  const targetOf = (edit: MatrixEvent) =>
    edit.isRelation(RelationType.Replace) ? edit.getRelation()?.event_id : undefined;
  const validEdit = (edit: MatrixEvent, id: string, row: MatrixEvent) =>
    inRoom(edit) &&
    targetOf(edit) === id &&
    edit.getSender() === row.getSender() &&
    !isKnownRedacted(edit);
  for (const row of cut) {
    const id = row.getId();
    if (!id || !trusted(row) || isKnownRedacted(row)) continue;
    targets.set(id, row);
    const bundle = getSerializedReplacementEvent(row);
    if (bundle && validEdit(bundle, id, row)) bundles.set(id, bundle);
  }
  const localEdits = (id: string, row: MatrixEvent) => {
    const synced = getSyncedEdit(id);
    return [...(fallbackEdits.get(id) ?? []), ...(synced ? [synced] : [])].filter((edit) =>
      validEdit(edit, id, row)
    );
  };
  const attempted = new Set<MatrixEvent>();
  const decrypt = async (events: Iterable<MatrixEvent>) => {
    if (signal.aborted) return;
    const copies = [...events].filter(
      (event) => event.isEncrypted() && !isKnownRedacted(event) && !attempted.has(event)
    );
    copies.forEach((copy) => attempted.add(copy));
    const decryptions = copies.map((copy) => decryptWithoutCacheWriteThrough(mx, copy));
    if (copies.length) releaseDetachedDecryptionsOnAbort(mx, copies, dialog);
    await Promise.all(decryptions);
  };
  await decrypt(root ? [root, ...bundles.values()] : bundles.values());
  if (signal.aborted) return emptyHistory();

  const needsEditLookup = [...targets]
    .filter(([id, row]) => {
      const bundle = bundles.get(id);
      return (
        !bundle ||
        !hasFinalBundle(row, bundle) ||
        localEdits(id, row).some((edit) => isEventOrderedAfter(edit, bundle))
      );
    })
    .map(([id]) => id);
  const supersedableIds = new Set<string>();
  let complete = exhausted && rootVerified;
  let fetchedEdits: MatrixEvent[] = [];
  // A missing root keeps the total inexact, but the fetched replies still need their edits.
  if (exhausted && needsEditLookup.length) {
    if (bundles.size && needsEditLookup.length <= MAX_TARGETED_EDIT_LOOKUPS) {
      for (let offset = 0; offset < needsEditLookup.length; offset += EDIT_LOOKUP_CONCURRENCY) {
        const ids = needsEditLookup.slice(offset, offset + EDIT_LOOKUP_CONCURRENCY);
        // eslint-disable-next-line no-await-in-loop
        const results = await whileReading(
          Promise.all(ids.map((id) => fetchRelations(RelationType.Replace, id)))
        );
        if (!results || signal.aborted) return emptyHistory();
        for (const [index, [err, result]] of results.entries()) {
          if (isThreadHistoryUnavailable(err)) return unavailableHistory();
          const id = ids[index]!;
          if (!result || result.nextBatchToken) {
            complete = false;
            supersedableIds.add(id);
          }
          for (const event of result?.events ?? []) {
            if (targetOf(event) === id || event.isRedaction() || event.isRedacted())
              fetchedEdits.push(event);
          }
        }
      }
    } else {
      const recursive = await whileReading(fetchRelations(null));
      if (!recursive || signal.aborted) return emptyHistory();
      const [err, result] = recursive;
      if (isThreadHistoryUnavailable(err)) return unavailableHistory();
      if (!result || result.nextBatchToken || !result.includesNestedRelations) {
        complete = false;
        for (const id of needsEditLookup) supersedableIds.add(id);
      }
      fetchedEdits = result?.events ?? [];
    }
  }
  fetchedEdits = fetchedEdits.filter(inRoom);
  if (fetchedEdits.length) {
    for (const id of collectKnownRedactedEventIds(
      room,
      fetchedEdits.map(({ event }) => event)
    ))
      knownRedacted.add(id);
    applyCachedRedactions(room, [...batch, ...fetchedEdits]);
  }
  if (cutoffEventId && isKnownRedacted(cut.at(-1)!)) return emptyHistory();
  const editsById = new Map<string, MatrixEvent>();
  // Prefer standalone wire events when both forms are present, without repeating a decryption.
  for (const edit of [...bundles.values(), ...remote, ...fetchedEdits]) {
    const id = edit.getId();
    const targetId = targetOf(edit);
    const row = targetId && targets.get(targetId);
    if (!id || !targetId || !row || isKnownRedacted(row) || !validEdit(edit, targetId, row))
      continue;
    const previous = editsById.get(id);
    if (!previous || !attempted.has(previous)) editsById.set(id, edit);
  }
  const edits = [...editsById.values()];
  await decrypt(edits);
  const editsByTarget = new Map<string | undefined, MatrixEvent[]>();
  for (const edit of edits) {
    const id = targetOf(edit);
    const siblings = editsByTarget.get(id);
    if (siblings) siblings.push(edit);
    else editsByTarget.set(id, [edit]);
  }
  await decrypt(
    [...targets].flatMap(([id, row]) => {
      if (!row.isEncrypted() || attempted.has(row) || isKnownRedacted(row)) return [];
      const { shown, pending } = resolveMessageEdits(row, editsByTarget.get(id) ?? []);
      return !shown && !pending.length ? [row] : [];
    })
  );
  if (signal.aborted) return emptyHistory();
  if (!complete) {
    for (const [id, row] of targets) {
      const { aiRunSource } = resolveMessageEdits(row, editsByTarget.get(id) ?? []);
      if (
        localEdits(id, row).some(
          (edit) =>
            !editsById.has(edit.getId() ?? '') &&
            (!aiRunSource || isEventOrderedAfter(edit, aiRunSource))
        )
      )
        supersedableIds.add(id);
    }
  }
  return {
    events: cut.filter((row) => row.isRedacted() || !isKnownRedacted(row)),
    edits,
    complete,
    supersedableIds,
    unreadableEvents: [...attempted].filter(
      (event) => !isKnownRedacted(event) && isUnreadableYet(event)
    ),
  };
};

/** Reply Details only: read the leaf and each fork ancestor the same way, oldest segment first. */
const readForkHistory = async (
  sources: ThreadHistorySources,
  threadId: string,
  lifetime: ReadLifetime
): Promise<ThreadHistory> => {
  const { mx, onThread } = sources;
  const { signal } = lifetime;
  let room = sources.room;
  let cutoffEventId = sources.cutoffEventId;
  let complete = true;
  let parentUnavailable = false;
  const hops: ThreadHistory[] = [];
  const visited = new Set<string>();
  while (!signal.aborted) {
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
      lifetime
    );
    if (signal.aborted) return emptyHistory();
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
  return signal.aborted
    ? emptyHistory()
    : {
        events: hops.flatMap((hop) => hop.events),
        edits: hops.flatMap((hop) => hop.edits),
        unreadableEvents: hops.flatMap((hop) => hop.unreadableEvents ?? []),
        complete: complete && !parentUnavailable,
        parentUnavailable,
        supersedableIds: new Set(hops.flatMap((hop) => [...(hop.supersedableIds ?? [])])),
      };
};

export const readThreadHistory = async (sources: ThreadHistorySources, threadId: string) => {
  const { signal, cleanup } = anySignal([sources.signal, sources.scheduler.abortSignal()]);
  try {
    if (signal.aborted) return emptyHistory();
    const aborted = new Promise<undefined>((resolve) =>
      signal.addEventListener('abort', () => resolve(undefined), { once: true })
    );
    return await readForkHistory(sources, threadId, { signal, aborted });
  } finally {
    cleanup();
  }
};
