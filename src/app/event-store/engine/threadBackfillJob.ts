/** Scheduler-owned, bounded `/relations` reads for prewarm and fork display. */
import type { IEvent, MatrixClient, MatrixEvent, Room } from 'matrix-js-sdk';
import { fetchAllThreadRelations, type ThreadRelationPageResult } from './threadRelationsFetcher';
import type { BackfillJobPriority, BackfillScheduler } from './backfillScheduler';

const THREAD_BACKFILL_BATCH_SIZE = 200;

export type EnqueueThreadBackfillArgs = {
  readonly mx: MatrixClient;
  readonly scheduler: BackfillScheduler;
  readonly room: Room;
  readonly threadId: string;
  /**
   * Priority band. Callers that open a thread the user is looking at
   * pass 0; background resume-style callers pass a higher band (P4.4
   * overview-resume uses band 2).
   */
  readonly priority?: BackfillJobPriority;
  readonly mapEvent?: (raw: IEvent) => MatrixEvent;
  /** Poll only for shared, bounded background prewarm. */
  readonly shouldContinue?: () => boolean;
  /** A caller-owned read does not share another read's request or cancellation. */
  readonly signal?: AbortSignal;
};

/**
 * Enqueue a thread-backfill fetch. Returns the scheduler's promise;
 * production callers await it to read `events` + `nextBatchToken`.
 * `null` is returned when the fetch aborted, failed on the first
 * page of a bounded fetch, or the bounded prewarm predicate flipped false. Same shape
 * `fetchAllThreadRelations` returns to its callers.
 */
export type ThreadBackfillResult = ThreadRelationPageResult | null;

export const enqueueThreadBackfillJob = ({
  mx,
  scheduler,
  room,
  threadId,
  priority = 0,
  mapEvent,
  shouldContinue,
  signal: owner,
}: EnqueueThreadBackfillArgs): Promise<ThreadBackfillResult> =>
  scheduler.enqueue({
    roomId: room.roomId,
    threadId,
    kind: 'thread-backfill',
    priority,
    owner,
    execute: (signal) =>
      fetchAllThreadRelations(
        mx,
        room.roomId,
        threadId,
        THREAD_BACKFILL_BATCH_SIZE,
        () => shouldContinue?.() === false,
        { mapEvent, signal }
      ),
  });
