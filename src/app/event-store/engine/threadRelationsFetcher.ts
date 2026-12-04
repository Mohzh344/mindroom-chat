/** Engine-owned `/relations` paging for backfill and detached cost reads. */

import {
  anySignal,
  Direction,
  HTTPError,
  MatrixError,
  RelationType,
  type IEvent,
  type MatrixClient,
  type MatrixEvent,
} from 'matrix-js-sdk';
import to from 'await-to-js';
import type { BackfillScheduler } from './backfillScheduler';

export const MAX_THREAD_FETCH_EVENTS = 5000;
export const MAX_THREAD_FETCH_ITERATIONS = 50;

export type ThreadRelationPageResult = {
  events: MatrixEvent[];
  nextBatchToken: string | undefined;
  includesNestedRelations: boolean;
};

/** Fetch one backward page so incremental readers can resume from the last completed cursor. */
export const fetchThreadRelationPage = (
  mx: MatrixClient,
  roomId: string,
  eventId: string,
  relation: RelationType | null,
  { from, signal, limit }: { from?: string; signal?: AbortSignal; limit?: number }
) =>
  mx.fetchRelations(roomId, eventId, relation, null, {
    dir: Direction.Backward,
    recurse: relation === null,
    limit,
    abortSignal: signal,
    ...(from ? { from } : {}),
  });

export const isThreadHistoryUnavailable = (error: unknown): boolean =>
  (error instanceof HTTPError && (error.httpStatus === 403 || error.httpStatus === 404)) ||
  (error instanceof MatrixError &&
    (error.errcode === 'M_FORBIDDEN' || error.errcode === 'M_NOT_FOUND'));

/**
 * Order thread seed events by (ts, event id). Deterministic under
 * federation and same-millisecond bursts — mirrors D12 tiebreak on
 * the write path.
 */
const sortThreadSeedEvents = (events: MatrixEvent[]): MatrixEvent[] =>
  events.sort((left, right) => {
    const tsDiff = left.getTs() - right.getTs();
    if (tsDiff !== 0) return tsDiff;
    return (left.getId() ?? '').localeCompare(right.getId() ?? '');
  });

/**
 * Page through `/relations` for a thread, returning the accumulated
 * MatrixEvent list plus the last observed `next_batch` token. Prewarm
 * caps pages and events; exact reads can request up to 2,000 pages.
 * Both stop on exhaustion or a repeated cursor.
 *
 * `isAborted` polls the prewarm predicate between batches; `signal` can also cancel a request.
 */
export async function fetchAllThreadRelations(
  mx: MatrixClient,
  roomId: string,
  threadId: string,
  batchSize: number,
  isAborted: () => boolean,
  {
    exact = false,
    mapEvent,
    signal,
    relation = null,
  }: {
    exact?: boolean;
    mapEvent?: (raw: IEvent) => MatrixEvent;
    signal?: AbortSignal;
    relation?: RelationType.Thread | RelationType.Replace | null;
  } = {}
): Promise<ThreadRelationPageResult | null> {
  const mapper = mapEvent ?? mx.getEventMapper();
  const allBatches: MatrixEvent[][] = [];
  let nextBatchToken: string | undefined;
  const visitedTokens = new Set<string>();
  let totalEventCount = 0;
  let includesNestedRelations = relation === null;

  const maxPages = exact ? 2000 : MAX_THREAD_FETCH_ITERATIONS;
  const cancelled = () => signal?.aborted || isAborted();
  for (let iteration = 0; iteration < maxPages && !cancelled(); iteration += 1) {
    if (nextBatchToken) {
      if (visitedTokens.has(nextBatchToken)) break;
      visitedTokens.add(nextBatchToken);
    }
    // eslint-disable-next-line no-await-in-loop
    const [err, relData] = await to(
      fetchThreadRelationPage(mx, roomId, threadId, relation, {
        limit: batchSize,
        signal,
        from: nextBatchToken,
      })
    );
    if (cancelled()) return null;
    if (err && isThreadHistoryUnavailable(err)) {
      if (exact) throw err;
      return null;
    }
    if (err || !relData) {
      if (iteration === 0) {
        if (err && exact) throw err;
        return null;
      }
      break;
    }

    const page: typeof relData & {
      recursion_depth?: unknown;
      'org.matrix.msc3981.recursion_depth'?: unknown;
    } = relData;
    const depth = page.recursion_depth ?? page['org.matrix.msc3981.recursion_depth'];
    includesNestedRelations &&= typeof depth === 'number' && depth >= 2;

    const batchEvents = relData.chunk
      .slice()
      .reverse()
      .map((rawEvent) => mapper(rawEvent));
    allBatches.push(batchEvents);
    totalEventCount += batchEvents.length;
    nextBatchToken = relData.next_batch ?? undefined;

    if (!nextBatchToken || (!exact && totalEventCount >= MAX_THREAD_FETCH_EVENTS)) break;
  }

  if (cancelled()) return null;

  const events = sortThreadSeedEvents(allBatches.flat());

  return { events, nextBatchToken, includesNestedRelations };
}

type CostRelationsArgs = {
  mx: MatrixClient;
  scheduler: BackfillScheduler;
  roomId: string;
  eventId: string;
  mapEvent: (raw: IEvent) => MatrixEvent;
  signal: AbortSignal;
};

/** Interactive reads share engine shutdown, but not the background backfill slots. */
export const fetchCostRelations = async (
  { mx, scheduler, roomId, eventId, mapEvent, signal: dialog }: CostRelationsArgs,
  relation: RelationType.Thread | RelationType.Replace | null
) => {
  const { signal, cleanup } = anySignal([dialog, scheduler.abortSignal()]);
  try {
    return await fetchAllThreadRelations(mx, roomId, eventId, 200, () => false, {
      exact: true,
      mapEvent,
      signal,
      relation,
    });
  } finally {
    cleanup();
  }
};
