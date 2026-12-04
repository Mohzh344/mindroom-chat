// @vitest-environment jsdom
import { Capacitor } from '@capacitor/core';
import { type RefObject } from 'react';
import { createStore, Provider } from 'jotai';
import { MatrixEvent, type Room } from 'matrix-js-sdk';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { NavigationType, UNSAFE_LocationContext } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  getRoomThreadFilterStorageKey,
  roomThreadFilterAtomFamily,
} from '../threads/overview/roomThreadFilterState';
import {
  createDefaultThreadFilterState,
  serializeThreadFilterState,
  toggleAgentsOnlyFilter,
  type ThreadFilterState,
} from '../event-store/threads/roomThreadOverviewModel';
import { matchesThreadRecordFilterState } from '../event-store/threads/threadRecordOverview';
import type { ThreadRecord } from '../event-store/threads/types';
import { conversationBehindPanelAtom } from '../navigation/conversationCover';
import * as interactiveSwipe from '../navigation/interactiveSwipe';
import { SWIPE_PRIORITY } from '../navigation/interactiveSwipe';
import {
  completeLiveSlideHandoff,
  isLiveSlideActive,
  type LiveThreadBackUnder,
  PHONE_PAGE,
  PHONE_STAGE,
  playLiveSlide,
  runLiveHistoryBackSlide,
  skipActiveLiveSlide,
} from '../navigation/phonePageSlide';
import { finishSwipeTransitions } from '../navigation/__tests__/swipeTransitions';
import {
  SpaceUnderLayerContext,
  type SpaceUnderLayerContextValue,
} from '../spaces/spaceUnderLayerContext';
import {
  ROOM_THREAD_EXIT_TARGET_STATE_KEY,
  withRoomThreadExitTargetState,
} from '../routes/roomNavigateState';
import {
  AllThreadsUnderLayerContext,
  type useAllThreadsUnderLayer,
} from '../threads/all/allThreadsUnderLayerContext';
import { useEdgeSwipeBack } from '../navigation/useEdgeSwipeBack';
import { useEdgeSwipeForward } from '../navigation/useEdgeSwipeForward';
import { lastExitedThreadAtom } from '../threads/lastExitedThread';
import { bumpRecentThread } from '../event-store/threads/recentThreads';
import { getCompactRoomSectionsAtom } from '../threads/overview/compactRoomSections';
import {
  useRoomViewThreadState,
  type LiveRoomPeekFocus,
  type RoomViewThreadState,
} from './useRoomViewThreadState';

const USER_ID = '@alice:example.org';
const ROOM_ID = '!room:example.org';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
const joinedRooms = vi.hoisted(() => ({ list: [] as unknown[] }));
vi.mock('../matrix/hooks/useMatrixClient', () => ({
  useMatrixClient: () => ({
    getSafeUserId: () => USER_ID,
    getHomeserverUrl: () => 'https://example.org',
    getRooms: () => joinedRooms.list,
    getRoom: () => undefined,
  }),
}));
const navigation = vi.hoisted(() => ({
  navigatePath: vi.fn(),
  navigateRoom: vi.fn(),
  navigateRoomFocusEvent: vi.fn(),
  navigateRoomThread: vi.fn(),
  navigateRoomThreadDirect: vi.fn(),
}));
vi.mock('../navigation/useRoomNavigate', () => ({ useRoomNavigate: () => navigation }));
vi.mock('../navigation/useEdgeSwipeBack', () => ({ useEdgeSwipeBack: vi.fn() }));
vi.mock('../navigation/useEdgeSwipeForward', () => ({ useEdgeSwipeForward: vi.fn() }));
vi.mock('../event-store/threads/recentThreads', () => ({ bumpRecentThread: vi.fn() }));
vi.mock('../event-store/threads/recentThreadSummaryUtils', () => ({
  resolveRecentThreadSummaryText: () => 'Root',
}));
vi.mock('../event-store/threads/useRoomThreadSummaryState', () => ({
  useRoomThreadSummaryState: () => ({ summaryMap: new Map(), storeThreadSummary: vi.fn() }),
}));
const resolvedThreadRoot = vi.hoisted(() => ({ current: undefined as string | undefined }));
vi.mock('../threads/useThreadRootEvent', () => ({
  useThreadRootEvent: () => resolvedThreadRoot.current,
}));
// What this room's event cache holds of a thread: its root and its rows.
const cachedPage = vi.hoisted(() => ({ rootEvent: undefined, events: [] as unknown[] }));
vi.mock('../event-store/cache/eventRepository', () => ({
  loadLatestCachedThreadEvents: vi.fn(async () => ({ ...cachedPage })),
}));
const viewMode = vi.hoisted(() => ({ current: 'compact' }));
vi.mock('../navigation/useRoomViewMode', () => ({
  useRoomViewMode: () => ({ viewMode: viewMode.current, setViewMode: vi.fn() }),
}));

/** A joined room that holds the events of `eventIds`. */
const roomHolding = (roomId: string, eventIds: string[] = []) =>
  ({
    roomId,
    getMyMembership: () => 'join',
    getThread: () => undefined,
    findEventById: (eventId: string) =>
      eventIds.includes(eventId)
        ? new MatrixEvent({
            event_id: eventId,
            room_id: roomId,
            type: 'm.room.message',
            sender: USER_ID,
            origin_server_ts: 1,
            content: { msgtype: 'm.text', body: 'Root' },
          })
        : undefined,
  }) as unknown as Room;

let room = roomHolding(ROOM_ID);

let renderer: ReactTestRenderer | undefined;

afterEach(() => {
  act(() => renderer?.unmount());
  renderer = undefined;
  localStorage.clear();
  room = roomHolding(ROOM_ID);
  joinedRooms.list = [];
  cachedPage.rootEvent = undefined;
  cachedPage.events = [];
  skipActiveLiveSlide();
  document.body.replaceChildren();
  resolvedThreadRoot.current = undefined;
  vi.clearAllMocks();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  viewMode.current = 'compact';
});

const storeFilter = (filter: ThreadFilterState) =>
  localStorage.setItem(
    getRoomThreadFilterStorageKey(USER_ID, ROOM_ID),
    JSON.stringify(serializeThreadFilterState(filter))
  );

/** Mounts the hook in its own store and hands back a reader for its latest result. */
const mountThreadState = ({
  ...options
}: {
  columnsAvailable?: boolean;
  hasMindroomAgents?: boolean;
  threadBodySwipeWithin?: RefObject<Element | null>;
  threadId?: string;
  enterLiveRoomPeek?: (peekFocus?: LiveRoomPeekFocus) => LiveThreadBackUnder | null;
  enterLiveForwardPeek?: (threadId: string) => LiveThreadBackUnder | null;
  spaceUnderLayer?: SpaceUnderLayerContextValue | null;
  allThreadsUnderLayer?: ReturnType<typeof useAllThreadsUnderLayer>;
  locationState?: unknown;
} = {}) => {
  const store = createStore();
  let latest: RoomViewThreadState | undefined;
  const {
    spaceUnderLayer = null,
    allThreadsUnderLayer = null,
    locationState,
    ...initialHookOptions
  } = options;
  let currentHookOptions = initialHookOptions;
  function Probe() {
    latest = useRoomViewThreadState({ room, ...currentHookOptions });
    return null;
  }
  // A new element each time, so an update renders the probe again.
  const tree = () => (
    <Provider store={store}>
      <AllThreadsUnderLayerContext value={allThreadsUnderLayer}>
        <SpaceUnderLayerContext value={spaceUnderLayer}>
          <UNSAFE_LocationContext
            value={{
              location: {
                pathname: `/home/${encodeURIComponent(ROOM_ID)}/`,
                search: '',
                hash: '',
                key: 'memory-entry',
                state: locationState,
              },
              navigationType: NavigationType.Push,
            }}
          >
            <Probe />
          </UNSAFE_LocationContext>
        </SpaceUnderLayerContext>
      </AllThreadsUnderLayerContext>
    </Provider>
  );
  act(() => {
    renderer = create(tree());
  });
  const rerender = (overrides?: Partial<typeof initialHookOptions>) => {
    if (overrides) currentHookOptions = { ...currentHookOptions, ...overrides };
    act(() => renderer?.update(tree()));
  };
  return { store, current: () => latest as RoomViewThreadState, rerender };
};

describe('useRoomViewThreadState', () => {
  const enabled = (hook: typeof useEdgeSwipeBack | typeof useEdgeSwipeForward) =>
    vi.mocked(hook).mock.lastCall?.[1];

  it.each([
    ['ios', '', 0, true],
    ['android', '', 0, true],
    ['web', 'iPhone', 5, true],
    ['web', 'Android', 5, true],
    ['web', 'Windows', 5, false],
  ] as const)(
    'gates thread body swipe on %s with %s UA and %i touch points',
    (platform, userAgent, maxTouchPoints, allowBodyStart) => {
      vi.spyOn(Capacitor, 'isNativePlatform').mockReturnValue(platform !== 'web');
      vi.spyOn(Capacitor, 'getPlatform').mockReturnValue(platform);
      vi.stubGlobal('navigator', { userAgent, maxTouchPoints });
      const threadBodySwipeWithin = { current: document.createElement('div') };
      const { rerender } = mountThreadState({ threadId: '$thread', threadBodySwipeWithin });
      const options = () => vi.mocked(useEdgeSwipeBack).mock.lastCall?.[2];

      expect(options()).toMatchObject({ allowBodyStart, bodyWithin: threadBodySwipeWithin });
      rerender({ threadBodySwipeWithin: undefined });
      expect(options()?.allowBodyStart).toBe(false);
    }
  );

  it("keeps the swipe out of a thread off while a side panel takes the conversation's place", () => {
    const { store } = mountThreadState({ threadId: '$thread' });
    expect(enabled(useEdgeSwipeBack)).toBe(true);
    act(() => store.set(conversationBehindPanelAtom, true));
    expect(enabled(useEdgeSwipeBack)).toBe(false);
  });

  it("keeps the swipe back into a thread off while a side panel takes the conversation's place", () => {
    const { store } = mountThreadState();
    act(() => store.set(lastExitedThreadAtom, { roomId: ROOM_ID, threadId: '$thread' }));
    expect(enabled(useEdgeSwipeForward)).toBe(true);
    act(() => store.set(conversationBehindPanelAtom, true));
    expect(enabled(useEdgeSwipeForward)).toBe(false);
  });

  it('keeps the record of the thread just left while the address still names it', () => {
    const { store, current } = mountThreadState({ threadId: '$a' });

    act(() => current().handleExitThread());

    expect(store.get(lastExitedThreadAtom)).toEqual({ roomId: ROOM_ID, threadId: '$a' });
  });

  it('steps Back to the /threads overview', () => {
    const savedHistoryState: unknown = window.history.state;
    window.history.replaceState(
      {
        usr: withRoomThreadExitTargetState(undefined, {
          exitPath: '/threads',
          roomId: ROOM_ID,
          threadId: '$thread',
          useHistoryBack: true,
          returnToOrigin: true,
        }),
      },
      ''
    );
    const back = vi.spyOn(window.history, 'back').mockImplementation(() => undefined);
    try {
      const { current } = mountThreadState({ threadId: '$thread' });
      act(() => current().handleExitThread());
      expect(back).toHaveBeenCalledOnce();
      expect(navigation.navigateRoomFocusEvent).not.toHaveBeenCalled();
    } finally {
      window.history.replaceState(savedHistoryState, '');
    }
  });

  it('remembers a thread opened in its room as recent', () => {
    mountThreadState({ threadId: '$root' });

    expect(bumpRecentThread).toHaveBeenCalledWith(ROOM_ID, '$root', undefined, 'Root');
  });

  it('remembers no thread another joined room holds', () => {
    joinedRooms.list = [room, roomHolding('!other:example.org', ['$elsewhere'])];

    mountThreadState({ threadId: '$elsewhere' });

    expect(bumpRecentThread).not.toHaveBeenCalled();
  });

  it('opens a thread this room does not hold in the joined room that holds its root', () => {
    const other = roomHolding('!other:example.org', ['$elsewhere']);
    joinedRooms.list = [room, other];
    const { current } = mountThreadState({ threadId: '$elsewhere' });

    act(() => current().handleThreadLoadError('$elsewhere'));

    expect(navigation.navigateRoomThreadDirect).toHaveBeenCalledWith(
      '!other:example.org',
      '$elsewhere',
      undefined,
      { replace: true }
    );
    expect(current().threadNotFound).toBe(false);
  });

  it('shows a thread that no joined room holds and the cache holds nothing of as not found', async () => {
    const left = {
      ...roomHolding('!left:example.org', ['$elsewhere']),
      getMyMembership: () => 'leave',
    };
    joinedRooms.list = [room, left];
    const { current } = mountThreadState({ threadId: '$elsewhere' });

    await act(async () => current().handleThreadLoadError('$elsewhere'));

    expect(navigation.navigateRoomThreadDirect).not.toHaveBeenCalled();
    expect(current().threadNotFound).toBe(true);
  });

  it.each([
    ['its root', { rootEvent: { event_id: '$cached' }, events: [] }],
    ['replies of it', { rootEvent: undefined, events: [{ event_id: '$reply' }] }],
  ])(
    'keeps a thread that does not load while the cache holds %s for this room',
    async (_, page) => {
      Object.assign(cachedPage, page);
      joinedRooms.list = [room];
      const { current } = mountThreadState({ threadId: '$cached' });

      await act(async () => current().handleThreadLoadError('$cached'));

      expect(navigation.navigateRoomThreadDirect).not.toHaveBeenCalled();
      expect(current().threadNotFound).toBe(false);
    }
  );

  it('tries a thread that was not found again when it is opened again', async () => {
    const store = createStore();
    let latest: RoomViewThreadState | undefined;
    function Probe({ threadId }: { threadId?: string }) {
      latest = useRoomViewThreadState({ room, threadId });
      return null;
    }
    const show = (threadId?: string) =>
      act(() => {
        const tree = (
          <Provider store={store}>
            <Probe threadId={threadId} />
          </Provider>
        );
        if (renderer) renderer.update(tree);
        else renderer = create(tree);
      });
    show('$elsewhere');
    await act(async () => latest?.handleThreadLoadError('$elsewhere'));
    expect(latest?.threadNotFound).toBe(true);

    show(undefined);
    show('$elsewhere');
    expect(latest?.threadNotFound).toBe(false);
  });

  it('applies the thread filter stored for the room', () => {
    storeFilter({ ...createDefaultThreadFilterState(), resolved: 'exclude' });

    const { current } = mountThreadState();

    expect(current().threadFilterState.resolved).toBe('exclude');
  });

  it('commits pending Threads search without persisting the local sort', () => {
    viewMode.current = 'threaded';
    const { store, current } = mountThreadState();

    vi.useFakeTimers();
    act(() => current().handleSearchQueryChange('-is:resolved'));
    act(() => current().handleSortDirectionChange());
    act(() => current().handleSortDirectionChange());
    act(() => {
      vi.advanceTimersByTime(299);
    });
    expect(store.get(roomThreadFilterAtomFamily(USER_ID, ROOM_ID))).toBeNull();
    act(() => {
      vi.advanceTimersByTime(1);
    });
    vi.useRealTimers();

    expect(current().threadFilterState).toMatchObject({
      resolved: 'exclude',
      sortDirection: 'asc',
    });
    expect(store.get(roomThreadFilterAtomFamily(USER_ID, ROOM_ID))).toMatchObject({
      resolved: 'exclude',
      sortBy: 'lastReply',
      sortDirection: 'desc',
    });
    expect(store.get(roomThreadFilterAtomFamily(USER_ID, '!other:example.org'))).toBeNull();
  });

  it.each(['desc', 'asc'] as const)(
    'starts each Threads visit in Natural with Compact Last Reply %s',
    (sortDirection) => {
      storeFilter({ ...createDefaultThreadFilterState(), sortDirection });
      const { current, rerender } = mountThreadState();
      const natural = { sortBy: 'natural', sortDirection: 'desc' };
      act(() => current().handleToggleThreadSortFreeze());
      expect(current().threadSortFreezeState).not.toBeNull();

      viewMode.current = 'threaded';
      rerender();
      expect(current().threadFilterState).toMatchObject(natural);
      expect(current().threadSortFreezeState).toBeNull();
      act(() => current().handleSortDirectionChange());
      act(() => current().handleToggleThreadSortFreeze());

      viewMode.current = 'compact';
      rerender();
      expect(current().threadFilterState).toMatchObject({ sortBy: 'lastReply', sortDirection });
      expect(current().threadSortFreezeState).toBeNull();
      viewMode.current = 'threaded';
      rerender();
      expect(current().threadFilterState).toMatchObject(natural);

      act(() => current().handleSortDirectionChange());
      room = roomHolding('!other:example.org');
      rerender();
      expect(current().threadFilterState).toMatchObject(natural);
    }
  );

  it('cycles Threads sort locally, keeps it through Back, and leaves untouched Compact defaults alone', () => {
    viewMode.current = 'threaded';
    const { current, rerender, store } = mountThreadState();
    const atom = roomThreadFilterAtomFamily(USER_ID, ROOM_ID);
    const storageKey = getRoomThreadFilterStorageKey(USER_ID, ROOM_ID);
    const sort = () => current().threadFilterState;
    const clickSort = () => act(() => current().handleSortDirectionChange());
    clickSort();
    rerender({ threadId: '$thread' });
    rerender({ threadId: undefined });
    expect(sort()).toMatchObject({ sortBy: 'lastReply', sortDirection: 'desc' });
    act(() => current().handleToggleThreadSortFreeze());
    clickSort();
    expect(sort()).toMatchObject({ sortBy: 'lastReply', sortDirection: 'asc' });
    clickSort();
    expect(sort()).toMatchObject({ sortBy: 'natural', sortDirection: 'desc' });
    expect(current().threadSortFreezeState).toBeNull();
    expect(store.get(atom)).toBeNull();
    expect(localStorage.getItem(storageKey)).toBeNull();

    clickSort();
    act(() => current().handleReset());
    expect(sort()).toMatchObject({ sortBy: 'natural', sortDirection: 'desc' });
    expect(store.get(atom)).toBeNull();
    viewMode.current = 'compact';
    rerender();
    expect(sort()).toMatchObject({ resolved: 'exclude', snoozed: 'exclude' });
  });

  it('applies and resets saved Threads filters without changing stored Compact sort', () => {
    viewMode.current = 'threaded';
    storeFilter({ ...createDefaultThreadFilterState(), sortDirection: 'asc' });
    const { current, store } = mountThreadState();
    const atom = roomThreadFilterAtomFamily(USER_ID, ROOM_ID);
    const compactSort = { sortBy: 'lastReply', sortDirection: 'asc' };
    const saved = { ...createDefaultThreadFilterState(), resolved: 'include' as const };
    act(() => current().savedViewsControls.onApplyView(saved));
    expect(current().threadFilterState).toEqual(saved);
    expect(store.get(atom)).toMatchObject({ ...compactSort, resolved: 'include' });

    act(() => current().handleToggleForMe());
    expect(current().threadFilterState).toEqual({ ...saved, forMe: true });
    expect(store.get(atom)).toMatchObject({ ...compactSort, forMe: true });

    act(() => current().handleReset());
    expect(current().threadFilterState).toMatchObject({ sortBy: 'natural', sortDirection: 'desc' });
    expect(store.get(atom)).toMatchObject({ ...compactSort, resolved: 'any', forMe: false });
  });

  it('hides resolved threads in Compact until the reader chooses otherwise', () => {
    const { current } = mountThreadState();
    expect(current().threadFilterState.resolved).toBe('exclude');

    act(() => current().handleUpdateFilters((prev) => ({ ...prev, resolved: 'any' })));
    expect(current().threadFilterState.resolved).toBe('any');

    act(() => renderer?.unmount());
    expect(mountThreadState().current().threadFilterState.resolved).toBe('any');
  });

  it('hides snoozed threads in Compact, and keeps that through another filter change', () => {
    const { current } = mountThreadState();
    expect(current().threadFilterState.snoozed).toBe('exclude');

    act(() => current().handleUpdateFilters((prev) => ({ ...prev, resolved: 'any' })));
    expect(current().threadFilterState.snoozed).toBe('exclude');

    act(() => renderer?.unmount());
    viewMode.current = 'threaded';
    expect(mountThreadState().current().threadFilterState.snoozed).toBe('exclude');
  });

  it('shows snoozed threads by default outside Compact', () => {
    viewMode.current = 'threaded';
    expect(mountThreadState().current().threadFilterState.snoozed).toBe('any');
  });

  it('keeps a sending root visible when it starts streaming in default Threads', () => {
    viewMode.current = 'threaded';
    const { current } = mountThreadState();
    const root: ThreadRecord = {
      roomId: ROOM_ID,
      threadRootId: '$sending',
      presentation: {
        summaryInfo: undefined,
        summaryText: undefined,
        rootPreviewText: undefined,
        latestReplyPreviewText: undefined,
        lastSenderId: undefined,
        lastSenderDisplayName: undefined,
        messageCount: 0,
        participantIds: [],
        replyParticipantIds: [],
        primarySummaryText: undefined,
        recentThreadSummaryText: undefined,
      },
      cache: { eventCount: 0, relationSnapshotComplete: false, tailLoaded: false },
      absoluteIndex: 0,
      status: {
        isKnownThreadRoot: true,
        replyCount: 0,
        isResolved: false,
        isUnread: false,
        isStreaming: false,
        hasPendingSend: true,
        scheduledTaskCount: 0,
        tags: [],
      },
    };
    expect(matchesThreadRecordFilterState(root, current().threadFilterState)).toBe(true);
    root.status.hasPendingSend = false;
    root.status.isStreaming = true;
    expect(matchesThreadRecordFilterState(root, current().threadFilterState)).toBe(true);
  });

  it('shows resolved threads by default outside Compact', () => {
    viewMode.current = 'threaded';
    expect(mountThreadState().current().threadFilterState.resolved).toBe('any');
  });

  it('applies For me in rooms without agents until reset', () => {
    const { current } = mountThreadState({ hasMindroomAgents: false });
    act(() => current().handleToggleForMe());
    expect(current().threadFilterState.forMe).toBe(true);
    act(() => current().handleReset());
    expect(current().threadFilterState.forMe).toBe(false);
  });

  it.each(['compact', 'threaded'] as const)(
    'flushes pending search when toggling Agents only in %s and keeps For me',
    (mode) => {
      viewMode.current = mode;
      const { current } = mountThreadState();
      act(() => current().handleToggleForMe());
      act(() => current().handleSearchQueryChange('garden'));
      expect(current().threadFilterState.freeText).toBe('');
      act(() => current().handleUpdateFilters(toggleAgentsOnlyFilter));
      expect(current().threadFilterState).toMatchObject({
        freeText: 'garden',
        forMe: true,
        agent: 'include',
      });
      act(() => current().handleUpdateFilters(toggleAgentsOnlyFilter));
      expect(current().threadFilterState.agent).toBeUndefined();
    }
  );

  it('keeps agent filters stored but inactive in a room without agents', () => {
    storeFilter({
      ...createDefaultThreadFilterState(),
      agent: 'include',
      streaming: 'include',
      sortBy: 'natural',
    });

    const { store, current } = mountThreadState({ hasMindroomAgents: false });

    expect(current().threadFilterState.streaming).toBe('any');
    expect(current().threadFilterState.agent).toBeUndefined();
    expect(current().threadFilterState.sortBy).toBe('natural');
    expect(store.get(roomThreadFilterAtomFamily(USER_ID, ROOM_ID))).toMatchObject({
      agent: 'include',
      streaming: 'include',
    });
  });

  it('locks and unlocks the sort order, and forgets the lock when the sort turns natural', () => {
    const { current } = mountThreadState();

    act(() => current().handleToggleThreadSortFreeze());
    expect(current().threadSortFreezeState).toEqual({ controlSignature: null, orderedRootIds: [] });

    act(() => current().handleSortDirectionChange());
    expect(current().threadFilterState).toMatchObject({
      sortBy: 'lastReply',
      sortDirection: 'asc',
    });
    expect(current().threadSortFreezeState).not.toBeNull();

    act(() => current().handleSortDirectionChange());
    expect(current().threadFilterState.sortBy).toBe('natural');
    expect(current().threadSortFreezeState).toBeNull();
  });

  it('clears every tag filter or every chosen person in one change, keeping the rest', () => {
    storeFilter({
      ...createDefaultThreadFilterState(),
      resolved: 'exclude',
      tags: new Map([
        ['bug', 'include'],
        ['docs', 'exclude'],
      ]),
      people: ['@bob:example.org', '@carol:example.org'],
    });
    const { store, current } = mountThreadState();

    act(() => current().handleUpdateFilters((prev) => ({ ...prev, tags: new Map() })));
    expect(current().threadFilterState.tags.size).toBe(0);
    expect(current().threadFilterState.people).toEqual(['@bob:example.org', '@carol:example.org']);

    act(() => current().handleUpdateFilters((prev) => ({ ...prev, people: undefined })));
    expect(current().threadFilterState.people).toBeUndefined();
    expect(store.get(roomThreadFilterAtomFamily(USER_ID, ROOM_ID))).toMatchObject({
      resolved: 'exclude',
      people: undefined,
    });
  });

  it('applies a typed query that is still waiting before it clears the tags', () => {
    const { current } = mountThreadState();

    act(() => current().handleSearchQueryChange('tag:bug launch'));
    act(() => current().handleUpdateFilters((prev) => ({ ...prev, tags: new Map() })));

    expect(current().threadFilterState.tags.size).toBe(0);
    expect(current().threadFilterState.freeText).toBe('launch');
  });

  it('shows ignored threads without changing the other room filters', () => {
    const { current } = mountThreadState();
    const before = current().threadFilterState;

    act(() => current().handleShowIgnored());

    expect(current().threadFilterState).toEqual({ ...before, ignored: 'any' });
  });

  it('turns Compact Sections on for the account and leaves every filter as it was', () => {
    storeFilter({
      ...createDefaultThreadFilterState(),
      resolved: 'exclude',
      snoozed: 'exclude',
      unread: 'include',
      freeText: 'launch',
    });
    const { store, current } = mountThreadState();
    const before = current().threadFilterState;
    expect(current().threadSections).toBe(false);

    act(() => current().handleSelectLayout('group'));

    expect(current().threadSections).toBe(true);
    expect(store.get(getCompactRoomSectionsAtom(USER_ID)).on).toBe(true);
    // Sections group whatever the filters show: no filter changes with them.
    expect(current().threadFilterState).toEqual(before);

    act(() => current().handleSelectLayout('list'));
    expect(current().threadSections).toBe(false);
    expect(current().threadFilterState).toEqual(before);
  });

  it('keeps the sort lock off while Compact shows sections, which have their own order', () => {
    const { current } = mountThreadState();
    act(() => current().handleSelectLayout('group'));

    act(() => current().handleToggleThreadSortFreeze());

    expect(current().threadSortFreezeState).toBeNull();
  });

  it('shows no sections in a room without agents, whose cards keep their sort', () => {
    const { store, current } = mountThreadState({
      hasMindroomAgents: false,
    });

    act(() => current().handleSelectLayout('group'));

    expect(store.get(getCompactRoomSectionsAtom(USER_ID)).on).toBe(true);
    expect(current().threadSections).toBe(false);
  });

  it('shows no sections in the Threads view', () => {
    viewMode.current = 'threaded';
    const { current } = mountThreadState();

    act(() => current().handleSelectLayout('group'));

    expect(current().threadSections).toBe(false);
  });

  it('toggles Columns on wide panes, switches to vertical Group when clicking Group from Columns, and preserves stored preference when narrow', () => {
    const wide = mountThreadState({ columnsAvailable: true });
    expect(wide.current().threadColumns).toBe(false);

    act(() => wide.current().handleSelectLayout('columns'));
    expect(wide.current().threadSections).toBe(true);
    expect(wide.current().threadColumns).toBe(true);
    expect(wide.store.get(getCompactRoomSectionsAtom(USER_ID))).toMatchObject({
      on: true,
      columns: true,
    });

    // Clicking Group while Columns is active switches to vertical sections (keeps on: true).
    act(() => wide.current().handleSelectLayout('group'));
    expect(wide.current().threadSections).toBe(true);
    expect(wide.current().threadColumns).toBe(false);

    // Re-enable Columns, then narrow pane: falls back to vertical sections without losing stored columns: true.
    act(() => wide.current().handleSelectLayout('columns'));
    expect(wide.current().threadColumns).toBe(true);

    wide.rerender({ columnsAvailable: false });
    expect(wide.current().threadSections).toBe(true);
    expect(wide.current().threadColumns).toBe(false);
    expect(wide.store.get(getCompactRoomSectionsAtom(USER_ID)).columns).toBe(true);

    // Widening again restores Columns mode automatically.
    wide.rerender({ columnsAvailable: true });
    expect(wide.current().threadColumns).toBe(true);
  });
});

it('persists Time and visibility, clears to Compact defaults, and lifts only snooze exclusion', () => {
  const { current, store } = mountThreadState();
  const time = { kind: 'within', days: 7 } as const;
  act(() => current().handleUpdateFilters((prev) => ({ ...prev, time, unread: 'include' })));
  act(() => current().handleShowSnoozed());
  expect(current().threadFilterState).toMatchObject({
    time,
    unread: 'include',
    resolved: 'exclude',
    snoozed: 'any',
  });
  expect(store.get(roomThreadFilterAtomFamily(USER_ID, ROOM_ID))?.time).toEqual(time);
  act(() => current().handleReset());
  expect(current().threadFilterState).toMatchObject({
    resolved: 'exclude',
    snoozed: 'exclude',
    unread: 'any',
  });
  expect(current().threadFilterState.time).toBeUndefined();
});

describe('useRoomViewThreadState interactive swipe & live slide wiring', () => {
  const mountPhoneStage = (label: string) => {
    const stage = document.createElement('div');
    stage.setAttribute(PHONE_STAGE, '');
    const page = document.createElement('div');
    page.setAttribute(PHONE_PAGE, '');
    page.textContent = label;
    stage.append(page);
    document.body.append(stage);
    vi.spyOn(stage, 'getBoundingClientRect').mockReturnValue({
      x: 0,
      y: 0,
      width: 390,
      height: 844,
      top: 0,
      left: 0,
      right: 390,
      bottom: 844,
      toJSON: () => ({}),
    });
    return { stage, page };
  };

  const makeLiveLayers = (parent: HTMLElement) => {
    const liveStage = document.createElement('div');
    const under = document.createElement('div');
    const over = document.createElement('div');
    liveStage.append(under, over);
    parent.append(liveStage);
    vi.spyOn(liveStage, 'getBoundingClientRect').mockReturnValue({
      x: 0,
      y: 0,
      width: 390,
      height: 844,
      top: 0,
      left: 0,
      right: 390,
      bottom: 844,
      toJSON: () => ({}),
    });
    return { liveStage, under, over };
  };

  it('registers PAGE priority and interactive begin scenes on back and forward edge swipes', () => {
    const { store } = mountThreadState({ threadId: '$thread' });
    const backOptions = vi.mocked(useEdgeSwipeBack).mock.lastCall?.[2];
    expect(backOptions?.priority).toBe(SWIPE_PRIORITY.PAGE);
    expect(typeof backOptions?.begin).toBe('function');

    act(() => store.set(lastExitedThreadAtom, { roomId: ROOM_ID, threadId: '$thread' }));
    const forwardOptions = vi.mocked(useEdgeSwipeForward).mock.lastCall?.[2];
    expect(forwardOptions?.priority).toBe(SWIPE_PRIORITY.PAGE);
    expect(typeof forwardOptions?.begin).toBe('function');
  });

  it('cancelled back and forward drags leave route navigation and lastExitedThreadAtom untouched', async () => {
    const { page } = mountPhoneStage('Thread');
    const { liveStage, under, over } = makeLiveLayers(page);
    const backExit = vi.fn();
    const { store } = mountThreadState({
      threadId: '$thread',
      enterLiveRoomPeek: () => ({ stage: liveStage, over, under, exit: backExit }),
    });
    const backBegin = vi.mocked(useEdgeSwipeBack).mock.lastCall?.[2]?.begin;
    const backScene = backBegin?.({ axisSign: 1, dirSign: 1 });
    expect(backScene).not.toBeNull();

    backScene!.update(90, 90 / 390);
    expect(over.style.translate).toBe('90px');
    await backScene!.settle(false, 0, 90);
    backScene!.cleanup(false);

    expect(backExit).toHaveBeenCalledWith(false);
    expect(store.get(lastExitedThreadAtom)).toBeNull();
    expect(navigation.navigateRoomFocusEvent).not.toHaveBeenCalled();

    // Cancelled end-edge forward drag preserves lastExitedThreadAtom and cleans up live over layer.
    const fwdExit = vi.fn();
    const enterLiveForwardPeek = vi.fn((_id: string): LiveThreadBackUnder => ({
      stage: liveStage,
      over,
      under,
      exit: fwdExit,
    }));
    const fwd = mountThreadState({ enterLiveForwardPeek });
    act(() => fwd.store.set(lastExitedThreadAtom, { roomId: ROOM_ID, threadId: '$thread' }));
    fwd.rerender();

    const fwdBegin = vi.mocked(useEdgeSwipeForward).mock.lastCall?.[2]?.begin;
    const fwdScene = fwdBegin?.({ axisSign: -1, dirSign: 1 });
    expect(fwdScene).not.toBeNull();
    expect(enterLiveForwardPeek).toHaveBeenCalledWith('$thread');

    fwdScene!.update(80, 80 / 390);
    await fwdScene!.settle(false, 0, 80);
    fwdScene!.cleanup(false);

    expect(fwdExit).toHaveBeenCalledWith(false);
    expect(fwd.store.get(lastExitedThreadAtom)).toEqual({ roomId: ROOM_ID, threadId: '$thread' });
    expect(navigation.navigateRoomThread).not.toHaveBeenCalled();
  });

  it('committed live back drag exits thread, sets lastExitedThreadAtom, and completes handoff cleanly', async () => {
    const { page } = mountPhoneStage('Active Thread');
    const { liveStage, under, over } = makeLiveLayers(page);
    const exit = vi.fn();
    const { store } = mountThreadState({
      threadId: '$thread',
      enterLiveRoomPeek: () => ({ stage: liveStage, over, under, exit }),
    });
    const begin = vi.mocked(useEdgeSwipeBack).mock.lastCall?.[2]?.begin;
    const scene = begin?.({ axisSign: 1, dirSign: 1 });
    expect(scene).not.toBeNull();

    scene!.update(260, 260 / 390);
    await scene!.settle(true, 0, 260);
    act(() => {
      scene!.commit();
      scene!.cleanup(true);
    });

    expect(store.get(lastExitedThreadAtom)).toEqual({ roomId: ROOM_ID, threadId: '$thread' });
    expect(navigation.navigateRoomFocusEvent).toHaveBeenCalledWith(ROOM_ID, '$thread', {
      replace: true,
    });
    completeLiveSlideHandoff();
    expect(exit).toHaveBeenCalledWith(true);
  });

  it('passes exact peek focus targets for room exits, routes Space returns through SpaceUnderLayerContext, and falls back to neutral backdrop on cold reload', () => {
    const { stage, page } = mountPhoneStage('');
    const { liveStage, under, over } = makeLiveLayers(page);

    const enterLiveRoomPeek = vi.fn((_peekFocus?: LiveRoomPeekFocus): LiveThreadBackUnder => ({
      stage: liveStage,
      over,
      under,
      exit: vi.fn(),
    }));
    const enterLiveSpaceThreadsPeek = vi.fn((): LiveThreadBackUnder | null => ({
      stage: liveStage,
      over,
      under,
      exit: vi.fn(),
    }));
    const spaceUnderLayer: SpaceUnderLayerContextValue = {
      hasWarmSpaceThreads: () => true,
      enterLiveSpaceThreadsPeek,
      isSpaceSlideOwningThread: () => false,
    };

    const savedHistoryState: unknown = window.history.state;
    window.history.replaceState(null, '');
    try {
      // 1. Direct exit (!returnsToRoom): passes effectiveThreadId so Compact focuses the card.
      mountThreadState({ threadId: '$thread', enterLiveRoomPeek, spaceUnderLayer });
      const directScene = vi.mocked(useEdgeSwipeBack).mock.lastCall?.[2]?.begin?.({
        axisSign: 1,
        dirSign: 1,
      });
      expect(directScene).not.toBeNull();
      expect(enterLiveRoomPeek).toHaveBeenCalledWith({ eventId: '$thread' });
      expect(enterLiveSpaceThreadsPeek).not.toHaveBeenCalled();
      directScene!.cleanup(false);

      // 2. Focused room return: passes origin focus event with onlyIfUnsaved.
      enterLiveRoomPeek.mockClear();
      window.history.replaceState(
        {
          usr: withRoomThreadExitTargetState(undefined, {
            exitPath: `/home/${encodeURIComponent(ROOM_ID)}/%24older/?focusEvent=1`,
            roomId: ROOM_ID,
            threadId: '$thread',
            useHistoryBack: true,
          }),
        },
        ''
      );
      mountThreadState({ threadId: '$thread', enterLiveRoomPeek, spaceUnderLayer });
      const focusedScene = vi.mocked(useEdgeSwipeBack).mock.lastCall?.[2]?.begin?.({
        axisSign: 1,
        dirSign: 1,
      });
      expect(enterLiveRoomPeek).toHaveBeenCalledWith({ eventId: '$older', onlyIfUnsaved: true });
      focusedScene!.cleanup(false);

      // 3. Plain room return: passes undefined to keep saved scroll.
      enterLiveRoomPeek.mockClear();
      window.history.replaceState(
        {
          usr: withRoomThreadExitTargetState(undefined, {
            exitPath: `/home/${encodeURIComponent(ROOM_ID)}/`,
            roomId: ROOM_ID,
            threadId: '$thread',
            useHistoryBack: true,
          }),
        },
        ''
      );
      mountThreadState({ threadId: '$thread', enterLiveRoomPeek, spaceUnderLayer });
      const roomScene = vi.mocked(useEdgeSwipeBack).mock.lastCall?.[2]?.begin?.({
        axisSign: 1,
        dirSign: 1,
      });
      expect(enterLiveRoomPeek).toHaveBeenCalledWith(undefined);
      roomScene!.cleanup(false);

      // 4. Thread returning to Space All threads (warm): uses enterLiveSpaceThreadsPeek.
      enterLiveRoomPeek.mockClear();
      window.history.replaceState(
        {
          usr: withRoomThreadExitTargetState(undefined, {
            exitPath: '/%21space%3Aexample.org/threads/',
            roomId: ROOM_ID,
            threadId: '$thread',
            useHistoryBack: true,
            returnToOrigin: true,
          }),
        },
        ''
      );
      mountThreadState({ threadId: '$thread', enterLiveRoomPeek, spaceUnderLayer });
      const spaceScene = vi.mocked(useEdgeSwipeBack).mock.lastCall?.[2]?.begin?.({
        axisSign: 1,
        dirSign: 1,
      });
      expect(spaceScene).not.toBeNull();
      expect(enterLiveSpaceThreadsPeek).toHaveBeenCalledTimes(1);
      expect(enterLiveRoomPeek).not.toHaveBeenCalled();
      expect(stage.querySelector('[data-swipe-backdrop]')).toBeNull();
      spaceScene!.cleanup(false);

      // 5. Cold reload returning to Space All threads (enterLiveSpaceThreadsPeek returns null):
      // falls back cleanly to neutral themed backdrop without touching enterLiveRoomPeek.
      enterLiveSpaceThreadsPeek.mockReturnValueOnce(null);
      const coldScene = vi.mocked(useEdgeSwipeBack).mock.lastCall?.[2]?.begin?.({
        axisSign: 1,
        dirSign: 1,
      });
      expect(coldScene).not.toBeNull();
      expect(enterLiveRoomPeek).not.toHaveBeenCalled();
      expect(stage.querySelector('[data-swipe-backdrop]')).not.toBeNull();
      coldScene!.cleanup(false);
    } finally {
      window.history.replaceState(savedHistoryState, '');
    }
  });

  it('uses the live app-wide layer and claims Android Back to /threads/', async () => {
    const { stage, page } = mountPhoneStage('Thread');
    const { liveStage, under, over } = makeLiveLayers(page);
    const exit = vi.fn();
    const enterLiveRoomPeek = vi.fn();
    const enterLiveSpaceThreadsPeek = vi.fn();
    const enterLiveAllThreadsPeek = vi.fn((): LiveThreadBackUnder | null => ({
      stage: liveStage,
      under,
      over,
      exit,
    }));
    const back = vi.spyOn(window.history, 'back').mockImplementation(() => undefined);
    mountThreadState({
      threadId: '$thread',
      enterLiveRoomPeek,
      spaceUnderLayer: {
        hasWarmSpaceThreads: () => true,
        enterLiveSpaceThreadsPeek,
        isSpaceSlideOwningThread: () => false,
      },
      allThreadsUnderLayer: {
        enterLiveAllThreadsPeek,
        isAllThreadsSlideOwningThread: () => false,
      },
      locationState: withRoomThreadExitTargetState(undefined, {
        roomId: ROOM_ID,
        threadId: '$thread',
        exitPath: '/threads/',
        returnToOrigin: true,
      }),
    });
    const begin = () =>
      vi.mocked(useEdgeSwipeBack).mock.lastCall?.[2]?.begin?.({ axisSign: 1, dirSign: 1 });
    const live = begin();
    expect(live).not.toBeNull();
    expect(stage.querySelector('[data-swipe-backdrop]')).toBeNull();
    live!.cleanup(false);

    enterLiveAllThreadsPeek.mockReturnValueOnce(null);
    const cold = begin();
    expect(stage.querySelector('[data-swipe-backdrop]')).not.toBeNull();
    cold!.cleanup(false);
    expect(enterLiveRoomPeek).not.toHaveBeenCalled();
    expect(enterLiveSpaceThreadsPeek).not.toHaveBeenCalled();

    act(() => {
      expect(runLiveHistoryBackSlide()).toBe(true);
    });
    expect(back).not.toHaveBeenCalled();
    await act(async () => {
      finishSwipeTransitions(liveStage);
    });
    expect(back).toHaveBeenCalledTimes(1);
    expect(enterLiveAllThreadsPeek).toHaveBeenCalledTimes(3);
    completeLiveSlideHandoff();
  });

  it('preserves the app-wide origin and entry state when confirming a local-echo root', () => {
    const origin = {
      roomId: ROOM_ID,
      threadId: '~draft',
      exitPath: '/threads/',
      returnToOrigin: true,
    };
    const { rerender } = mountThreadState({
      threadId: '~draft',
      locationState: withRoomThreadExitTargetState({ existing: true }, origin),
    });
    resolvedThreadRoot.current = '$confirmed';
    rerender();
    expect(navigation.navigateRoomThread).toHaveBeenLastCalledWith(
      ROOM_ID,
      '$confirmed',
      undefined,
      {
        replace: true,
        state: {
          existing: true,
          [ROOM_THREAD_EXIT_TARGET_STATE_KEY]: {
            ...origin,
            threadId: '$confirmed',
            useHistoryBack: true,
          },
        },
      }
    );
  });

  it('does not copy location state from an unrelated local-echo exit target', () => {
    resolvedThreadRoot.current = '$confirmed';
    mountThreadState({
      threadId: '~draft',
      locationState: withRoomThreadExitTargetState(
        { existing: true },
        {
          roomId: ROOM_ID,
          threadId: '~other',
          exitPath: '/threads/',
          returnToOrigin: true,
        }
      ),
    });
    expect(navigation.navigateRoomThread).toHaveBeenLastCalledWith(
      ROOM_ID,
      '$confirmed',
      undefined,
      { replace: true }
    );
  });

  it('plays live back slide on handleExitThread with shield blocking double-tap and cancels on skipActiveLiveSlide', async () => {
    const { page } = mountPhoneStage('Thread');
    const { liveStage, under, over } = makeLiveLayers(page);
    const exit = vi.fn();
    const enterLiveRoomPeek = vi.fn((): LiveThreadBackUnder => ({
      stage: liveStage,
      over,
      under,
      exit,
    }));

    const { current } = mountThreadState({ threadId: '$thread', enterLiveRoomPeek });

    // A Back tap while the finger is dragging or the swipe is settling is consumed.
    vi.spyOn(interactiveSwipe, 'isInteractiveSwipeActive').mockReturnValueOnce(true);
    act(() => current().handleExitThread());
    expect(enterLiveRoomPeek).not.toHaveBeenCalled();
    expect(navigation.navigateRoomFocusEvent).not.toHaveBeenCalled();

    // First tap starts live back slide, mounts shield, and defers leaveThread.
    act(() => current().handleExitThread());
    expect(enterLiveRoomPeek).toHaveBeenCalledTimes(1);
    expect(isLiveSlideActive()).toBe(true);
    expect(liveStage.querySelector('[data-swipe-hold-shield]')).not.toBeNull();
    expect(navigation.navigateRoomFocusEvent).not.toHaveBeenCalled();

    // Rapid double-tap while slide plays is blocked.
    act(() => current().handleExitThread());
    expect(enterLiveRoomPeek).toHaveBeenCalledTimes(1);

    // External cancel (drawer open / Universal Link) aborts slide without firing leaveThread.
    act(() => skipActiveLiveSlide());
    expect(exit).toHaveBeenCalledWith(false);
    expect(navigation.navigateRoomFocusEvent).not.toHaveBeenCalled();

    // Normal completion invokes leaveThread in onCommit once over is offscreen.
    exit.mockClear();
    act(() => current().handleExitThread());
    await act(async () => {
      finishSwipeTransitions(liveStage);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(navigation.navigateRoomFocusEvent).toHaveBeenCalledWith(ROOM_ID, '$thread', {
      replace: true,
    });
    completeLiveSlideHandoff();
    expect(exit).toHaveBeenCalledWith(true);
  });

  it('slides out a filling phone thread on Android hardware Back while preserving exact window.history.back(), and does not drop Back during a forward slide', async () => {
    const stage = document.createElement('div');
    stage.setAttribute(PHONE_STAGE, '');
    const liveStage = document.createElement('div');
    const under = document.createElement('div');
    const over = document.createElement('div');
    liveStage.append(under, over);
    stage.append(liveStage);
    document.body.append(stage);
    vi.spyOn(liveStage, 'getBoundingClientRect').mockReturnValue({
      width: 390,
      height: 800,
      top: 0,
      left: 0,
      right: 390,
      bottom: 800,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });

    const historyBackSpy = vi.spyOn(window.history, 'back').mockImplementation(() => undefined);
    const exit = vi.fn();
    const enterLiveRoomPeek = vi.fn((): LiveThreadBackUnder => ({
      stage: liveStage,
      over,
      under,
      exit,
    }));

    try {
      // 1. Thread opened from the room: Android Back slides and calls window.history.back().
      window.history.replaceState(
        {
          usr: withRoomThreadExitTargetState(undefined, {
            exitPath: `/home/${encodeURIComponent(ROOM_ID)}/`,
            roomId: ROOM_ID,
            threadId: '$thread',
            useHistoryBack: true,
          }),
        },
        ''
      );
      const { current } = mountThreadState({ threadId: '$thread', enterLiveRoomPeek });

      let claimed = false;
      act(() => {
        claimed = runLiveHistoryBackSlide();
      });
      expect(claimed).toBe(true);
      expect(isLiveSlideActive()).toBe(true);
      expect(historyBackSpy).not.toHaveBeenCalled();

      await act(async () => {
        finishSwipeTransitions(liveStage);
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(historyBackSpy).toHaveBeenCalledTimes(1);
      expect(navigation.navigateRoomFocusEvent).not.toHaveBeenCalled();
      completeLiveSlideHandoff();

      // 2. When history back does not exit directly to Room/SpaceThreads (e.g. direct link), returns false.
      window.history.replaceState(null, '');
      expect(runLiveHistoryBackSlide()).toBe(false);

      // 3. Pressing Back while a forward push slide is mid-flight skips the forward slide and proceeds!
      const forwardExit = vi.fn();
      act(() => {
        playLiveSlide({
          direction: 'forward',
          stage: liveStage,
          over,
          under,
          exit: forwardExit,
        });
      });
      expect(isLiveSlideActive()).toBe(true);

      enterLiveRoomPeek.mockClear();
      act(() => current().handleExitThread());
      expect(forwardExit).toHaveBeenCalledWith(false);
      expect(enterLiveRoomPeek).toHaveBeenCalledTimes(1);
      expect(isLiveSlideActive()).toBe(true);
    } finally {
      historyBackSpy.mockRestore();
    }
  });
});
