import { beforeEach, describe, expect, it, vi } from 'vitest';
import { RelationType } from 'matrix-js-sdk';
import { makeEvent, makeRoom } from '../../timeline/test-utils/RoomTimeline.test.shared';
import { createThreadOpenSeedSession } from './threadOpenSeedController';
import { saveThreadOpenSeedSnapshot } from '../../event-store/cache/threadOpenSeedCache';
import { hydrateCachedEvents } from '../../event-store/cache/eventCacheEditUtils';

vi.mock('../../event-store/cache/eventCacheEditUtils', async (importOriginal) => {
  const original =
    await importOriginal<typeof import('../../event-store/cache/eventCacheEditUtils')>();
  return { ...original, hydrateCachedEvents: vi.fn(original.hydrateCachedEvents) };
});

const makeRefs = (threadId = '$root') => ({
  seed: { waitForExistingOrQueued: vi.fn<() => Promise<void> | undefined>(() => undefined) },
  threadId,
});

describe('createThreadOpenSeedSession', () => {
  beforeEach(() => {
    vi.mocked(hydrateCachedEvents).mockClear();
  });

  it('applies visible room thread events immediately for targeted opens', () => {
    const root = makeEvent('$root', { isThreadRoot: true, ts: 1 });
    const reply = makeEvent('$reply', { threadRootId: '$root', ts: 2 });
    const edit = makeEvent('$edit', {
      associatedId: '$reply',
      relation: { rel_type: RelationType.Replace, event_id: '$reply' },
      threadRootId: '$root',
      ts: 3,
    });
    const room = makeRoom({ liveEvents: [root, reply, edit] });
    const findRoot = vi.spyOn(room, 'findEventById');
    const supplemental = vi.fn();
    const refs = makeRefs();

    const session = createThreadOpenSeedSession({
      debugTraceId: 'test',
      ...refs,
      room: room as never,
      roomTimelineSet: room.getUnfilteredTimelineSet() as never,
      setSupplementalThreadEvents: supplemental,
      shouldScrollToLatestOnOpen: false,
    });

    expect(findRoot).toHaveBeenCalledTimes(1);
    expect(session.applyInitialRoomThreadSeed()).toBe(true);
    expect(supplemental).toHaveBeenCalledWith('$root', [root, reply]);
    // The edit is hydrated into the room's timeline set with the visible events.
    expect(vi.mocked(hydrateCachedEvents)).toHaveBeenCalledWith(
      expect.objectContaining({
        events: [root, reply, edit],
        timelineSets: [room.getUnfilteredTimelineSet()],
      })
    );
  });

  it('merges cached memory, thread model seed, and room seed for untargeted opens', () => {
    const cached = makeEvent('$cached', { threadRootId: '$root', ts: 0 });
    const root = makeEvent('$root', { isThreadRoot: true, ts: 1 });
    const reply = makeEvent('$reply', { threadRootId: '$root', ts: 2 });
    const room = makeRoom({ liveEvents: [root, reply] });
    saveThreadOpenSeedSnapshot(room as never, '$root', [cached] as never);
    const supplemental = vi.fn();
    const refs = makeRefs();

    const session = createThreadOpenSeedSession({
      debugTraceId: 'test',
      ...refs,
      room: room as never,
      roomTimelineSet: room.getUnfilteredTimelineSet() as never,
      setSupplementalThreadEvents: supplemental,
      shouldScrollToLatestOnOpen: true,
    });

    session.startUntargetedSeedPrewarmWait(() => true);

    expect(supplemental).toHaveBeenCalledWith(
      '$root',
      expect.arrayContaining([cached, root, reply])
    );
  });

  it('finds a gap where the first open knows of replies its rows leave out, and none on the next open', () => {
    const root = makeEvent('$root', {
      isThreadRoot: true,
      ts: 1,
      unsigned: { 'm.relations': { 'm.thread': { count: 2 } } },
    });
    const middle = makeEvent('$middle', { threadRootId: '$root', ts: 2 });
    const latest = makeEvent('$latest', { threadRootId: '$root', ts: 3 });
    // Sync knows the root and the newest reply, not the one before it.
    const room = makeRoom({ liveEvents: [root, latest] });
    const open = () =>
      createThreadOpenSeedSession({
        debugTraceId: 'test',
        ...makeRefs(),
        room: room as never,
        roomTimelineSet: room.getUnfilteredTimelineSet() as never,
        setSupplementalThreadEvents: vi.fn(),
        shouldScrollToLatestOnOpen: true,
      });

    expect(open().hasGap()).toBe(true);
    // The first open's page stays for the session, so the next open has every reply.
    saveThreadOpenSeedSnapshot(room as never, '$root', [middle, latest] as never);
    expect(open().hasGap()).toBe(false);
  });

  // ISSUE-207 P7.2 audit finding #2 — `void p.finally(cb)` re-rejects.
  // When the thread-seed scheduler promise rejects (engine teardown
  // aborting a queued 'thread-seed' job), the .finally shape produced
  // a NEW rejected promise nothing handled; .then(cb, cb) runs the
  // fallback seed cleanup on both branches without a further rejection.
  it('does not surface an unhandled rejection when the awaited prewarm promise rejects', async () => {
    const root = makeEvent('$root', { isThreadRoot: true, ts: 1 });
    const room = makeRoom({ liveEvents: [root] });
    const supplemental = vi.fn();
    const refs = makeRefs();
    // Pretend the prewarm is in-flight; the awaited promise below rejects.
    const rejection = new Error('backfill scheduler stopped');
    const rejected = Promise.reject(rejection);
    refs.seed.waitForExistingOrQueued.mockReturnValue(rejected);

    const unhandledReasons: unknown[] = [];
    const trackUnhandled = (event: PromiseRejectionEvent) => {
      unhandledReasons.push(event.reason);
    };
    // Node's harness exposes both the DOM event and the process event.
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('unhandledrejection', trackUnhandled);
    }
    const processUnhandled = (reason: unknown) => {
      unhandledReasons.push(reason);
    };
    process.on('unhandledRejection', processUnhandled);

    try {
      const session = createThreadOpenSeedSession({
        debugTraceId: 'test',
        ...refs,
        room: room as never,
        roomTimelineSet: room.getUnfilteredTimelineSet() as never,
        setSupplementalThreadEvents: supplemental,
        shouldScrollToLatestOnOpen: true,
      });

      session.startUntargetedSeedPrewarmWait(() => true);

      // Let the rejection settle through the .then(cb, cb) handler.
      await rejected.catch(() => undefined);
      await Promise.resolve();
      await Promise.resolve();

      expect(unhandledReasons).not.toContain(rejection);
    } finally {
      process.off('unhandledRejection', processUnhandled);
      if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
        window.removeEventListener('unhandledrejection', trackUnhandled);
      }
    }
  });
});
