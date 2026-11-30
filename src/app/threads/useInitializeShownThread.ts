import {
  ClientEvent,
  Direction,
  SyncState,
  ThreadEvent,
  type MatrixClient,
  type Thread,
} from 'matrix-js-sdk';
import { type RefObject, useCallback, useEffect, useLayoutEffect, useRef } from 'react';
import { useMatrixClient } from '../matrix/hooks/useMatrixClient';
import { INTERACTION_IDLE_POLL_MS, isNavigationMotionActive } from '../navigation/interactionIdle';

import { useOptionalSyncEngine, type SyncEngine } from '../event-store/engine';
import { isCompleteFetchedThreadSnapshot } from '../event-store/cache/threadCacheSnapshot';
import { hasLoadedFirstThreadPage } from '../event-store/sdk/threadBootstrapSdk';
import { getKnownThreadReplyCount } from '../event-store/threads/threadRecord';
import {
  getFirstLinkedTimeline,
  getThreadTimelineEvents,
} from '../event-store/timeline/linkedTimelines';

/** Cards scrolled past within this time do not load their thread. */
export const SHOWN_THREAD_DWELL_MS = 500;

const MAX_SPECULATIVE_INITS = 2;
type ShownInit = { thread: Thread; syncCount: number; engine?: SyncEngine };
const shownInits = new Set<ShownInit>();
let activeInits = 0;
let retryInits: ReturnType<typeof setTimeout> | undefined;

const persistShownThreadPage = async (
  engine: SyncEngine,
  thread: Thread,
  persist: ReturnType<SyncEngine['persist']['forRoom']>
) => {
  const events = getThreadTimelineEvents(thread);
  const first = getFirstLinkedTimeline(
    thread.getUnfilteredTimelineSet().getLiveTimeline(),
    Direction.Backward
  );
  const beforeToken = first.getPaginationToken(Direction.Backward) ?? null;
  const relationSnapshotComplete = beforeToken === null;
  const rootEvent = thread.rootEvent;
  const expectedReplyCount = rootEvent ? getKnownThreadReplyCount(rootEvent) : undefined;
  // The SDK's mapper may still be decrypting replies when initialize() settles.
  await Promise.allSettled(
    events
      .filter((event) => event.isEncrypted())
      .map((event) => engine.mx.decryptEventIfNeeded(event))
  );
  if (!persist.isCurrent()) return;
  const snapshotComplete = isCompleteFetchedThreadSnapshot(
    thread.room,
    thread.id,
    rootEvent,
    events,
    beforeToken,
    expectedReplyCount
  );
  persist.persistThreadEventCache(
    thread.id,
    events,
    rootEvent,
    beforeToken,
    true,
    snapshotComplete,
    expectedReplyCount,
    relationSnapshotComplete
  );
};

const startShownInits = () => {
  clearTimeout(retryInits);
  retryInits = undefined;
  for (const attempt of shownInits) {
    if (activeInits >= MAX_SPECULATIVE_INITS) return;
    if (isNavigationMotionActive()) {
      retryInits = setTimeout(startShownInits, INTERACTION_IDLE_POLL_MS);
      return;
    }
    shownInits.delete(attempt);
    const { engine, thread } = attempt;
    const roomPersist = engine?.persist.forRoom(thread.room);
    const pending = thread.initialize();
    if (!pending) continue;
    activeInits += 1;
    const release = () => {
      activeInits -= 1;
      startShownInits();
    };
    // A failed initialization can be tried again on reconnect; it must release its lane.
    void pending.then(() => {
      release();
      if (engine && roomPersist?.isCurrent() && hasLoadedFirstThreadPage(thread))
        void persistShownThreadPage(engine, thread, roomPersist).catch(() => undefined);
    }, release);
  }
};

type LiveSync = { count: number; listeners: Set<() => void> };

const liveSyncs = new WeakMap<MatrixClient, LiveSync>();

/** Counts the client's returns to live sync: the first `/sync` response and each reconnect. */
const getLiveSync = (mx: MatrixClient): LiveSync => {
  let liveSync = liveSyncs.get(mx);
  if (!liveSync) {
    const created: LiveSync = {
      count: mx.getSyncState() === SyncState.Syncing ? 1 : 0,
      listeners: new Set(),
    };
    mx.on(ClientEvent.Sync, (state, previous) => {
      if (state !== SyncState.Syncing || previous === SyncState.Syncing) return;
      created.count += 1;
      created.listeners.forEach((listener) => listener());
    });
    liveSyncs.set(mx, created);
    liveSync = created;
  }
  return liveSync;
};

// Thread lists render every card, so one shared observer reports which are on screen, and one per
// list which are near its view.
type Observed = {
  observer: IntersectionObserver;
  listeners: Map<Element, (visible: boolean) => void>;
};

const createObserved = (options?: IntersectionObserverInit): Observed => {
  const listeners = new Map<Element, (visible: boolean) => void>();
  const observer = new IntersectionObserver(
    (entries) => entries.forEach((entry) => listeners.get(entry.target)?.(entry.isIntersecting)),
    options
  );
  return { observer, listeners };
};

let viewportObserved: Observed | undefined;
const listObserved = new WeakMap<Element, Observed>();

/** A card a list's height above or below the list's view counts as near it. */
const observedFor = (list: Element | undefined): Observed => {
  if (!list) {
    viewportObserved ??= createObserved();
    return viewportObserved;
  }
  let observed = listObserved.get(list);
  if (!observed) {
    observed = createObserved({ root: list, rootMargin: '100% 0px' });
    listObserved.set(list, observed);
  }
  return observed;
};

const observeVisibility = (
  element: Element,
  onChange: (visible: boolean) => void,
  list?: Element
) => {
  if (typeof IntersectionObserver === 'undefined') {
    onChange(true);
    return () => undefined;
  }
  const { observer, listeners } = observedFor(list);
  listeners.set(element, onChange);
  observer.observe(element);
  return () => {
    listeners.delete(element);
    observer.unobserve(element);
  };
};

type ListScroll = { scrolled: boolean; listeners: Set<() => void> };
const listScrolls = new WeakMap<Element, ListScroll>();

/** Whether the list has scrolled since it was first shown, and who to tell when it does. */
const getListScroll = (list: Element): ListScroll => {
  let state = listScrolls.get(list);
  if (!state) {
    const created: ListScroll = { scrolled: false, listeners: new Set() };
    list.addEventListener(
      'scroll',
      () => {
        created.scrolled = true;
        created.listeners.forEach((listener) => listener());
      },
      { once: true, passive: true }
    );
    listScrolls.set(list, created);
    state = created;
  }
  return state;
};

type ShownCard = {
  engine?: SyncEngine;
  mounted: boolean;
  element?: Element | null;
  list?: Element | null;
  listScrolled?: boolean;
  visible?: boolean;
  near?: boolean;
  unobserveViewport?: (() => void) | undefined;
  unobserveList?: (() => void) | undefined;
  thread?: Thread | null | undefined;
  syncCount: number;
  timer?: ReturnType<typeof setTimeout> | undefined;
  armed?: ShownInit | undefined;
};

const cancelDwell = (card: ShownCard) => {
  clearTimeout(card.timer);
  card.timer = undefined;
  if (card.armed) shownInits.delete(card.armed);
  card.armed = undefined;
};

const syncDwell = (card: ShownCard) => {
  const { thread, syncCount, visible, near, engine } = card;
  if (!thread || !(visible || near) || syncCount === 0) {
    cancelDwell(card);
    return;
  }
  // Discovering the same thread in render after ThreadEvent.New must not restart its dwell.
  if (
    card.armed?.thread === thread &&
    card.armed.syncCount === syncCount &&
    card.armed.engine === engine
  )
    return;
  cancelDwell(card);
  const attempt = { thread, syncCount, engine };
  card.armed = attempt;
  card.timer = setTimeout(() => {
    card.timer = undefined;
    shownInits.add(attempt);
    startShownInits();
  }, SHOWN_THREAD_DWELL_MS);
};

const observeCard = (card: ShownCard) => {
  const { element, list, listScrolled } = card;
  if (!element) return;
  card.unobserveViewport ??= observeVisibility(element, (visible) => {
    card.visible = visible;
    syncDwell(card);
  });
  if (list && listScrolled) {
    card.unobserveList ??= observeVisibility(
      element,
      (near) => {
        card.near = near;
        syncDwell(card);
      },
      list
    );
  }
};

const unobserveCard = (card: ShownCard) => {
  card.unobserveViewport?.();
  card.unobserveList?.();
  card.unobserveViewport = card.unobserveList = undefined;
  card.visible = card.near = false;
  syncDwell(card);
};

/**
 * The SDK leaves listed threads summary-only until they are opened or shown.
 * A card on screen needs the thread's latest page, edits and counts, so load it once the client is live,
 * which keeps `/sync` ahead of it, and again after a reconnect if that attempt failed.
 * Returns the ref for an element of the card. A card in a list view passes the view as
 * `scrollRoot`: once the reader scrolls the list, a card within a list's height above or below
 * the view counts as shown too, so its thread loads before the card scrolls in and its title and
 * preview, and its height with them, do not change while the reader looks at it. A list that has
 * not scrolled loads only the cards on screen, as a reader who opens it and reads the top needs.
 */
export const useInitializeShownThread = (
  roomId: string,
  threadRootId: string | undefined,
  scrollRoot?: RefObject<Element | null>
) => {
  const mx = useMatrixClient();
  const engine = useOptionalSyncEngine();
  const room = mx.getRoom(roomId);
  const thread = threadRootId ? room?.getThread(threadRootId) : undefined;
  const controller = useRef<ShownCard>({ mounted: false, syncCount: 0 });

  useEffect(() => {
    const card = controller.current;
    card.mounted = true;
    card.list = scrollRoot?.current ?? null;
    const scroll = card.list && getListScroll(card.list);
    card.listScrolled = scroll?.scrolled ?? false;
    const onScrolled = () => {
      card.listScrolled = true;
      observeCard(card);
    };
    if (!card.listScrolled) scroll?.listeners.add(onScrolled);
    observeCard(card);
    return () => {
      card.mounted = false;
      scroll?.listeners.delete(onScrolled);
      unobserveCard(card);
      card.list = null;
      card.listScrolled = false;
    };
  }, [scrollRoot]);

  // Replace stale queued work at commit if a card is reused for a different thread.
  useLayoutEffect(() => {
    const card = controller.current;
    card.engine = engine;
    const liveSync = getLiveSync(mx);
    const onSync = () => {
      card.syncCount = liveSync.count;
      syncDwell(card);
    };
    const onNewThread = (created: Thread) => {
      if (created.id !== threadRootId) return;
      card.thread = created;
      syncDwell(card);
    };
    const waiting = !thread && room && threadRootId;
    if (waiting) room.on(ThreadEvent.New, onNewThread);
    card.thread = thread ?? (waiting ? room.getThread(threadRootId) : undefined);
    liveSync.listeners.add(onSync);
    onSync();
    return () => {
      liveSync.listeners.delete(onSync);
      if (waiting) room.removeListener(ThreadEvent.New, onNewThread);
    };
  }, [engine, mx, room, thread, threadRootId]);

  return useCallback((node: Element | null) => {
    const card = controller.current;
    if (node === card.element) return;
    unobserveCard(card);
    card.element = node;
    if (node && card.mounted) observeCard(card);
  }, []);
};
