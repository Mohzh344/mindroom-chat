import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ThreadSummaryInfo } from '../../matrix/protocol/threadSummary';
import { loadCachedThreadSummaries, saveCachedThreadSummaries } from '../cache/db';
import {
  clearThreadSummarySharedState,
  ensureThreadSummaryStateLoaded,
  forgetRedactedThreadSummaries,
  getThreadSummaryStateSnapshot,
  isThreadSummaryStateLoaded,
  runThreadSummaryBatch,
  storeThreadSummaryInState,
  subscribeToThreadSummaryState,
} from './threadSummaryState';

vi.mock('../cache/db', () => ({
  loadCachedThreadSummaries: vi.fn().mockResolvedValue(new Map()),
  saveCachedThreadSummaries: vi.fn().mockResolvedValue(undefined),
}));

describe('threadSummaryState', () => {
  beforeEach(() => {
    clearThreadSummarySharedState();
    vi.mocked(loadCachedThreadSummaries).mockReset().mockResolvedValue(new Map());
    vi.mocked(saveCachedThreadSummaries).mockReset().mockResolvedValue(undefined);
  });

  it('reports loaded only after hydration succeeds and until state is cleared', async () => {
    const sessionId = 'session';
    const roomId = '!room:example.org';
    vi.mocked(loadCachedThreadSummaries).mockRejectedValueOnce(new Error('no cache'));
    expect(isThreadSummaryStateLoaded(sessionId, roomId)).toBe(false);
    await ensureThreadSummaryStateLoaded(sessionId, roomId);
    expect(isThreadSummaryStateLoaded(sessionId, roomId)).toBe(false);
    const loading = ensureThreadSummaryStateLoaded(sessionId, roomId);
    expect(isThreadSummaryStateLoaded(sessionId, roomId)).toBe(false);
    await loading;
    expect(isThreadSummaryStateLoaded(sessionId, roomId)).toBe(true);
    clearThreadSummarySharedState(sessionId);
    expect(isThreadSummaryStateLoaded(sessionId, roomId)).toBe(false);
  });

  it('publishes one immutable snapshot and writes once even if the batch callback throws', async () => {
    const sessionId = 'session-batch';
    const roomId = '!room:example.org';
    await ensureThreadSummaryStateLoaded(sessionId, roomId);
    const previous = getThreadSummaryStateSnapshot(sessionId, roomId);
    const notify = vi.fn();
    subscribeToThreadSummaryState(sessionId, roomId, notify);
    const first = { summaryText: 'First title', eventTs: 2000, eventId: '$notice-a' };
    const second = { summaryText: 'Second title', eventTs: 3000, eventId: '$notice-b' };

    expect(() =>
      runThreadSummaryBatch(sessionId, roomId, () => {
        storeThreadSummaryInState(sessionId, roomId, '$thread-a', first);
        runThreadSummaryBatch(sessionId, roomId, () => {
          storeThreadSummaryInState(sessionId, roomId, '$thread-b', second);
          storeThreadSummaryInState(sessionId, roomId, '$thread-a', {
            summaryText: 'Older title',
            eventTs: 1000,
          });
        });
        expect(getThreadSummaryStateSnapshot(sessionId, roomId)).toBe(previous);
        expect(notify).not.toHaveBeenCalled();
        throw new Error('scan interrupted');
      })
    ).toThrow('scan interrupted');

    const expected = new Map([
      ['$thread-a', first],
      ['$thread-b', second],
    ]);
    const current = getThreadSummaryStateSnapshot(sessionId, roomId);
    expect(current).toEqual(expected);
    expect(previous.size).toBe(0);
    runThreadSummaryBatch(sessionId, roomId, () => {
      storeThreadSummaryInState(sessionId, roomId, '$thread-a', first);
    });
    expect(getThreadSummaryStateSnapshot(sessionId, roomId)).toBe(current);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(saveCachedThreadSummaries).toHaveBeenCalledExactlyOnceWith(sessionId, roomId, expected);
  });

  it('persists standalone writes after the initial read and skips unchanged values', async () => {
    const sessionId = 'session-single';
    const roomId = '!room:example.org';
    const info = { summaryText: 'Title', eventId: '$notice' };
    const notify = vi.fn();
    subscribeToThreadSummaryState(sessionId, roomId, notify);

    expect(storeThreadSummaryInState(sessionId, roomId, '$root', info)).toBe(true);
    expect(saveCachedThreadSummaries).not.toHaveBeenCalled();
    await ensureThreadSummaryStateLoaded(sessionId, roomId);
    expect(saveCachedThreadSummaries).toHaveBeenCalledExactlyOnceWith(
      sessionId,
      roomId,
      new Map([['$root', info]])
    );
    vi.mocked(saveCachedThreadSummaries).mockClear();

    const updated = { summaryText: 'New title', eventId: '$new-notice', eventTs: 2000 };
    expect(storeThreadSummaryInState(sessionId, roomId, '$root', updated)).toBe(true);
    expect(storeThreadSummaryInState(sessionId, roomId, '$root', { ...updated })).toBe(false);
    expect(notify).toHaveBeenCalledTimes(2);
    expect(saveCachedThreadSummaries).toHaveBeenCalledExactlyOnceWith(
      sessionId,
      roomId,
      new Map([['$root', updated]])
    );
  });

  it('defers writes during an explicit reload and merges the full batch evidence', async () => {
    const sessionId = 'session-reload';
    const roomId = '!room:example.org';
    await ensureThreadSummaryStateLoaded(sessionId, roomId);
    let resolveLoad!: (value: Map<string, ThreadSummaryInfo>) => void;
    vi.mocked(loadCachedThreadSummaries).mockReturnValueOnce(
      new Promise<Map<string, ThreadSummaryInfo>>((resolve) => {
        resolveLoad = resolve;
      })
    );
    const pending = ensureThreadSummaryStateLoaded(sessionId, roomId);
    const legacy = { summaryText: 'Automatic title', generatedTs: 9000 };
    const manual = {
      summaryText: 'Manual title',
      eventTs: 2000,
      generatedTs: 2000,
      isManual: true,
      eventId: '$notice-a',
      replacingEventId: '$edit-a',
    };
    runThreadSummaryBatch(sessionId, roomId, () => {
      storeThreadSummaryInState(sessionId, roomId, '$thread-a', { ...legacy, eventTs: 1000 });
      storeThreadSummaryInState(sessionId, roomId, '$thread-a', manual);
      storeThreadSummaryInState(sessionId, roomId, '$thread-b', {
        summaryText: 'Older live title',
        generatedTs: 1000,
      });
    });
    expect(saveCachedThreadSummaries).not.toHaveBeenCalled();

    const newerDisk = { summaryText: 'Newer disk title', generatedTs: 3000 };
    resolveLoad(
      new Map([
        ['$thread-a', legacy],
        ['$thread-b', newerDisk],
      ])
    );
    await pending;

    const expected = new Map<string, ThreadSummaryInfo>([
      ['$thread-a', manual],
      ['$thread-b', newerDisk],
    ]);
    expect(getThreadSummaryStateSnapshot(sessionId, roomId)).toEqual(expected);
    expect(saveCachedThreadSummaries).toHaveBeenCalledExactlyOnceWith(sessionId, roomId, expected);
  });

  it('evicts only the removed session so re-adding it cannot reuse stale summaries', () => {
    const summary = {
      summaryText: 'stale summary',
      generatedTs: 1,
      messageCount: 1,
    };
    storeThreadSummaryInState('session-a', '!room:example.org', '$thread-a', summary);
    storeThreadSummaryInState('session-b', '!room:example.org', '$thread-b', summary);

    clearThreadSummarySharedState('session-a');

    expect(getThreadSummaryStateSnapshot('session-a', '!room:example.org')).toEqual(new Map());
    expect(getThreadSummaryStateSnapshot('session-b', '!room:example.org').has('$thread-b')).toBe(
      true
    );
  });

  it('keeps titles redacted during an in-flight cache load from appearing when decryption resolves', async () => {
    let resolveLoad!: (value: Map<string, ThreadSummaryInfo>) => void;
    vi.mocked(loadCachedThreadSummaries).mockReturnValueOnce(
      new Promise<Map<string, ThreadSummaryInfo>>((resolve) => {
        resolveLoad = resolve;
      })
    );

    const sessionId = 'session-redacted-race';
    const roomId = '!encrypted:example.org';
    const pending = ensureThreadSummaryStateLoaded(sessionId, roomId);

    runThreadSummaryBatch(sessionId, roomId, () => {
      storeThreadSummaryInState(sessionId, roomId, '$thread-live', {
        summaryText: 'Live withdrawn title',
        eventId: '$sum-live-redacted',
        eventTs: 2000,
      });
      forgetRedactedThreadSummaries(
        sessionId,
        roomId,
        new Set(['$sum-cached-redacted', '$sum-live-redacted'])
      );
    });

    resolveLoad(
      new Map([
        [
          '$thread-cached',
          { summaryText: 'Cached withdrawn title', eventId: '$sum-cached-redacted', eventTs: 1000 },
        ],
        [
          '$thread-kept',
          { summaryText: 'Retained harbor title', eventId: '$sum-kept', eventTs: 1000 },
        ],
      ])
    );
    await pending;

    const snapshot = getThreadSummaryStateSnapshot(sessionId, roomId);
    expect(snapshot.has('$thread-cached')).toBe(false);
    expect(snapshot.has('$thread-live')).toBe(false);
    expect(snapshot.get('$thread-kept')?.summaryText).toBe('Retained harbor title');
    expect(saveCachedThreadSummaries).not.toHaveBeenCalled();
  });

  it('drops edited titles when forgetRedactedThreadSummaries receives their replacingEventId', async () => {
    const sessionId = 'session-edit-redacted';
    const loadedRoomId = '!loaded-room:example.org';
    await ensureThreadSummaryStateLoaded(sessionId, loadedRoomId);

    storeThreadSummaryInState(sessionId, loadedRoomId, '$thread-edited', {
      summaryText: 'Edited withdrawn title',
      eventId: '$base-1',
      replacingEventId: '$edit-1',
      eventTs: 2000,
    });
    storeThreadSummaryInState(sessionId, loadedRoomId, '$thread-other', {
      summaryText: 'Other edited title',
      eventId: '$base-2',
      replacingEventId: '$edit-2',
      eventTs: 2000,
    });

    forgetRedactedThreadSummaries(sessionId, loadedRoomId, new Set(['$edit-1']));

    const loadedSnapshot = getThreadSummaryStateSnapshot(sessionId, loadedRoomId);
    expect(loadedSnapshot.has('$thread-edited')).toBe(false);
    expect(loadedSnapshot.get('$thread-other')?.summaryText).toBe('Other edited title');

    vi.mocked(saveCachedThreadSummaries).mockClear();

    let resolveLoad!: (value: Map<string, ThreadSummaryInfo>) => void;
    vi.mocked(loadCachedThreadSummaries).mockReturnValueOnce(
      new Promise<Map<string, ThreadSummaryInfo>>((resolve) => {
        resolveLoad = resolve;
      })
    );

    const inflightRoomId = '!inflight-room:example.org';
    const pending = ensureThreadSummaryStateLoaded(sessionId, inflightRoomId);
    storeThreadSummaryInState(sessionId, inflightRoomId, '$thread-live-edited', {
      summaryText: 'Live edited withdrawn title',
      eventId: '$base-live',
      replacingEventId: '$edit-live',
      eventTs: 2000,
    });
    forgetRedactedThreadSummaries(
      sessionId,
      inflightRoomId,
      new Set(['$edit-cached', '$edit-live'])
    );

    resolveLoad(
      new Map([
        [
          '$thread-cached-edited',
          {
            summaryText: 'Cached edited withdrawn title',
            eventId: '$base-cached',
            replacingEventId: '$edit-cached',
            eventTs: 1500,
          },
        ],
        [
          '$thread-kept-edited',
          {
            summaryText: 'Retained edited title',
            eventId: '$base-kept',
            replacingEventId: '$edit-kept',
            eventTs: 1500,
          },
        ],
      ])
    );
    await pending;

    const inflightSnapshot = getThreadSummaryStateSnapshot(sessionId, inflightRoomId);
    expect(inflightSnapshot.has('$thread-cached-edited')).toBe(false);
    expect(inflightSnapshot.has('$thread-live-edited')).toBe(false);
    expect(inflightSnapshot.get('$thread-kept-edited')?.summaryText).toBe('Retained edited title');
    expect(saveCachedThreadSummaries).not.toHaveBeenCalled();
  });
});
