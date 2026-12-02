/**
 * ISSUE-207 P5.1 Commit 2: engine-owned `/relations` fetcher.
 *
 * Migrated from `threads/open/threadBootstrap.ts`. Every non-reconciler
 * `/relations` backfill path — the P4.4 overview-resume job and the
 * new `'thread-backfill'` scheduler job — now imports this from the
 * engine barrel. Two direct consequences:
 *
 *   - The arch guard for `/relations` boundary tightens: after this
 *     commit, `fetchAllThreadRelations` is DEFINED in engine/ and
 *     IMPORTED only within engine/**. A third caller in `threads/`
 *     trips the guard.
 *
 *   - The two remaining raw `mx.fetchRelations` call sites in
 *     `threads/` (the two limit-50 fallback SDK bootstraps in
 *     `threadOpenSdkBootstrap.ts`) are the ONLY non-engine
 *     `fetchRelations` calls; a separate guard asserts that file's
 *     count is exactly 2. `notifications/readReceipts.ts` uses
 *     `mx.fetchRelations` for a `RelationType.Thread` limit-1 receipt
 *     probe — receipts-domain, not thread-history backfill — and is
 *     explicitly excluded from that guard (see comment there).
 */

import {
  Direction,
  HTTPError,
  MatrixError,
  type IEvent,
  type MatrixClient,
  type MatrixEvent,
} from 'matrix-js-sdk';
import to from 'await-to-js';

export const MAX_THREAD_FETCH_EVENTS = 5000;
export const MAX_THREAD_FETCH_ITERATIONS = 50;

export type ThreadRelationPageResult = {
  events: MatrixEvent[];
  nextBatchToken: string | undefined;
  includesNestedRelations: boolean;
};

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
    drainToStart = false,
    failOnUnavailable = false,
    mapEvent,
    signal,
  }: {
    drainToStart?: boolean;
    failOnUnavailable?: boolean;
    mapEvent?: (raw: IEvent) => MatrixEvent;
    signal?: AbortSignal;
  } = {}
): Promise<ThreadRelationPageResult | null> {
  const mapper = mapEvent ?? mx.getEventMapper();
  const allBatches: MatrixEvent[][] = [];
  let nextBatchToken: string | undefined;
  const visitedTokens = new Set<string>();
  let totalEventCount = 0;
  let includesNestedRelations = true;

  const maxPages = drainToStart ? 2000 : MAX_THREAD_FETCH_ITERATIONS;
  const cancelled = () => signal?.aborted || isAborted();
  for (let iteration = 0; iteration < maxPages && !cancelled(); iteration += 1) {
    if (nextBatchToken) {
      if (visitedTokens.has(nextBatchToken)) break;
      visitedTokens.add(nextBatchToken);
    }
    // eslint-disable-next-line no-await-in-loop
    const [err, relData] = await to(
      mx.fetchRelations(roomId, threadId, null, null, {
        dir: Direction.Backward,
        limit: batchSize,
        recurse: true,
        abortSignal: signal,
        ...(nextBatchToken ? { from: nextBatchToken } : {}),
      })
    );
    if (cancelled()) return null;
    if (err && isThreadHistoryUnavailable(err)) {
      if (failOnUnavailable) throw err;
      return null;
    }
    if (err || !relData) {
      if (iteration === 0) {
        if (err && drainToStart) throw err;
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

    if (!nextBatchToken || (!drainToStart && totalEventCount >= MAX_THREAD_FETCH_EVENTS)) break;
  }

  if (cancelled()) return null;

  const events = sortThreadSeedEvents(allBatches.flat());

  return { events, nextBatchToken, includesNestedRelations };
}
