/** Scheduler-owned /relations reads. Exact drains do not share the bounded prewarm job. */
import type { IEvent, MatrixClient, MatrixEvent, Room } from 'matrix-js-sdk';
import { fetchAllThreadRelations, type ThreadRelationPageResult } from './threadRelationsFetcher';
import type { BackfillJobKind, BackfillJobPriority, BackfillScheduler } from './backfillScheduler';

const THREAD_BACKFILL_BATCH_SIZE = 200;

export type EnqueueThreadBackfillArgs = {
  readonly mx: MatrixClient;
  readonly scheduler: BackfillScheduler;
  readonly room: Room;
  readonly threadId: string;
  /** Fork display uses the default bounded job; detached reads opt into their own kind. */
  readonly kind?: Extract<BackfillJobKind, 'thread-backfill' | 'thread-backfill-drain'>;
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

export const enqueueThreadBackfillJob = (
  args: EnqueueThreadBackfillArgs
): Promise<ThreadBackfillResult> => {
  const {
    mx,
    scheduler,
    room,
    threadId,
    kind = 'thread-backfill',
    priority = 0,
    mapEvent,
    shouldContinue,
  } = args;
  return scheduler.enqueue<ThreadBackfillResult>({
    roomId: room.roomId,
    threadId,
    kind,
    priority,
    owner: args.signal,
    execute: (signal) => {
      if (signal.aborted) return Promise.resolve(null);
      return fetchAllThreadRelations(
        mx,
        room.roomId,
        threadId,
        THREAD_BACKFILL_BATCH_SIZE,
        () => kind === 'thread-backfill' && shouldContinue?.() === false,
        {
          drainToStart: kind === 'thread-backfill-drain',
          failOnUnavailable: kind !== 'thread-backfill',
          mapEvent,
          signal,
        }
      );
    },
  });
};
