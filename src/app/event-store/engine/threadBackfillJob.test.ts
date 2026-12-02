import { createClient, Room } from 'matrix-js-sdk';
import { expect, it, vi } from 'vitest';
import { createBackfillScheduler } from './backfillScheduler';
import { enqueueThreadBackfillJob } from './threadBackfillJob';
import { MAX_THREAD_FETCH_ITERATIONS } from './threadRelationsFetcher';

it('caps background backfill and retains the cursor', async () => {
  const userId = '@viewer:example.org';
  const mx = createClient({ baseUrl: 'https://example.org', userId });
  const room = new Room('!room:example.org', mx, userId);
  let page = 0;
  const fetch = vi.spyOn(mx, 'fetchRelations').mockImplementation(async () => {
    page += 1;
    return { chunk: [], next_batch: `page-${page}` };
  });
  const scheduler = createBackfillScheduler();
  const result = await enqueueThreadBackfillJob({ mx, room, scheduler, threadId: '$thread' });
  expect(fetch).toHaveBeenCalledTimes(MAX_THREAD_FETCH_ITERATIONS);
  expect(result?.nextBatchToken).toBe(`page-${MAX_THREAD_FETCH_ITERATIONS}`);
});
