// @vitest-environment jsdom
import { Activity, type ReactNode } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createStore, Provider } from 'jotai';
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from 'react-router-dom';
import {
  ClientEvent,
  MatrixEvent,
  MatrixEventEvent,
  RelationType,
  RoomEvent,
  RoomStateEvent,
  SyncState,
  type MatrixClient,
  type Room,
} from 'matrix-js-sdk';
import { MAIN_ROOM_TIMELINE } from 'matrix-js-sdk/lib/@types/read_receipts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  clearRoomInputDrafts,
  composerUploadItemsAtom,
  getSpaceThreadsDraftKey,
  keepStagedFileNames,
  roomIdToMsgDraftAtomFamily,
  spaceThreadsDestinationAtomFamily,
} from '../../composer/roomInputDrafts';
import { ClientConfigProvider } from '../../config/useClientConfig';
import { PassivePeekContext } from '../../lib/hooks/usePaneCollapsed';
import { ScreenSize, ScreenSizeProvider } from '../../lib/hooks/useScreenSize';
import { MatrixClientProvider } from '../../matrix/hooks/useMatrixClient';
import { SpaceProvider } from '../../matrix/hooks/useSpace';
import { archivedRoomsAtom } from '../../matrix/state/archivedRooms';
import { mDirectAtom } from '../../matrix/state/mDirectList';
import { allRoomsAtom } from '../../matrix/state/roomList';
import { roomToParentsAtom } from '../../matrix/state/roomToParents';
import { AccountDataEvent } from '../../matrix/types/accountData';
import { StateEvent } from '../../matrix/types/room';
import { getModelController } from '../../models/modelController';
import { ThreadModelPicker } from '../../models/ModelPicker';
import { createDefaultThreadFilterState } from '../../event-store/threads/roomThreadOverviewModel';
import {
  pendingSavedThreadViewsAtom,
  savedThreadViewsAccountAtom,
  saveSavedThreadView,
} from '../../event-store/threads/savedThreadViews';
import { QUIET_AFTER_MS } from '../../event-store/threads/threadWorkflow';
import { useHistoryStackRecorder } from '../../routes/historyStack';
import { AllThreadsPassiveContext } from '../../threads/all/allThreadsPassiveContext';
import { clearAllThreadsLastDestinationStore } from '../../threads/all/allThreadsLastDestination';
import {
  crossRoomThreadIndexAtom,
  getCrossRoomThreadIndexKey,
  normalizeThreadSearchText,
  type CrossRoomThreadIndexEntry,
} from '../../threads/cross-room/crossRoomThreadIndex';
import {
  clearCompactRoomSectionsStore,
  getCompactRoomSectionsAtom,
} from '../../threads/overview/compactRoomSections';
import { COMPACT_COLUMNS_MIN_WIDTH_PX } from '../../threads/overview/compactColumnsLayout';
import { clearRoomThreadFiltersStore } from '../../threads/overview/roomThreadFilterState';
import type { FilterFacetId } from '../../threads/overview/threadFilterFacets';
import {
  ALL_THREADS_TEST_USER_ID as ME,
  makeSpaceThreadEntry,
  SPACE_THREADS_TEST_NOW as NOW,
} from '../../threads/all/allThreads.test.shared';
import { createEmitter } from '../../threads/all/test-utils/createEmitter';
import { makeFakeRoom as makeRoom, type FakeRoom } from '../../threads/all/test-utils/fakeRoom';
import { parseRoomTriggersResponse, type ClientTriggerRooms } from '../../triggers/roomTriggersApi';
import { triggerRowJson } from '../../triggers/useRoomTriggers.test.shared';
import { SpaceThreadsPage } from './SpaceThreadsPage';

const mocks = vi.hoisted(() => ({
  navigateRoom: vi.fn(),
  navigateRoomThread: vi.fn(),
  threadListsSettled: true,
  threadListCalls: [] as Array<{ allPages: boolean; roomIds?: readonly string[] }>,
  threadCardBadgesCalls: [] as string[],
  renderModelPicker: false,
  fetchTriggers: vi.fn<() => Promise<ClientTriggerRooms>>(),
}));

vi.mock('../../matrix/openidAudience', async (original) => ({
  ...(await original<typeof import('../../matrix/openidAudience')>()),
  readOpenIdBinding: async () => false,
}));
vi.mock('../../triggers/roomTriggersApi', async (original) => ({
  ...(await original<typeof import('../../triggers/roomTriggersApi')>()),
  fetchClientTriggers: mocks.fetchTriggers,
}));

vi.mock('focus-trap-react', () => ({
  FocusTrap: ({ children }: { children: ReactNode }) => children,
}));

vi.mock('../../navigation/useRoomNavigate', () => ({
  useRoomNavigate: () => ({
    navigateRoom: mocks.navigateRoom,
    navigateRoomThread: mocks.navigateRoomThread,
  }),
}));

vi.mock('../../threads/page/useJoinedRoomThreadLists', () => ({
  useJoinedRoomThreadLists: (allPages = false, roomIds?: readonly string[]) => {
    mocks.threadListCalls.push({ allPages, roomIds });
    return mocks.threadListsSettled;
  },
}));

vi.mock('../../composer/RoomInput', () => ({
  RoomInput: (props: {
    room: Room;
    roomId: string;
    stagedDraftKey?: string;
    pauseModelDiscovery?: boolean;
    onRestoreDestination?: (roomId: string) => void;
    onRoomMessageSent?: (id: string) => boolean | void;
  }) => (
    <div
      data-testid="mock-room-input"
      data-room-id={props.roomId}
      data-staged-draft-key={props.stagedDraftKey}
    >
      {mocks.renderModelPicker && (
        <ThreadModelPicker room={props.room} newThread pauseDiscovery={props.pauseModelDiscovery} />
      )}
      <button
        type="button"
        data-testid="mock-send-message"
        onClick={() => props.onRoomMessageSent?.('$sent-root')}
      >
        Send
      </button>
      <button
        type="button"
        data-testid="mock-send-local-echo"
        onClick={() => props.onRoomMessageSent?.('~local-root')}
      >
        Send local echo
      </button>
      <button
        type="button"
        data-testid="mock-restore-eng"
        onClick={() => props.onRestoreDestination?.(ROOM_ENG)}
      >
        Restore eng
      </button>
    </div>
  ),
}));

vi.mock('../../threads/overview/ThreadCardBadges', () => ({
  ThreadCardBadges: (props: { threadId: string }) => {
    mocks.threadCardBadgesCalls.push(props.threadId);
    return null;
  },
}));

const BLOCKED_USER = '@blocked:example.org';
const SPACE_ID = '!space:example.org';
const ROOM_ENG = '!eng:example.org';
const ROOM_DES = '!des:example.org';
const ROOM_OPS = '!ops:example.org';

const makeEntry = (
  roomId: string,
  roomName: string,
  threadRootId: string,
  summaryText: string,
  lastActivityTs: number,
  rootSenderId = ME,
  replyCount = 1
): CrossRoomThreadIndexEntry =>
  makeSpaceThreadEntry({
    roomId,
    roomName,
    threadRootId,
    summaryText,
    rootPreviewText: `Root: ${summaryText}`,
    latestReplyPreviewText: `Reply: ${summaryText}`,
    lastSenderDisplayName: 'Me',
    lastActivityTs,
    rootSenderId,
    replyCount,
    isForUser: true,
    searchableText: normalizeThreadSearchText(summaryText),
  });

const makeIgnoredAccountDataEvent = (userIds: string[]) => ({
  getType: () => AccountDataEvent.IgnoredUserList,
  getContent: () => ({
    ignored_users: Object.fromEntries(userIds.map((id) => [id, {}])),
  }),
});

type SpaceThreadsPhase = 'active' | 'forward' | 'hidden' | 'peek';

const renderSpaceThreads = ({
  rooms,
  entries,
  bootstrapped = true,
  threadListsSettled = true,
  ignoredUsers = [],
  screenSize = ScreenSize.Desktop,
  store = createStore(),
  phase = 'active',
  triggerApiUrl,
}: {
  rooms: FakeRoom[];
  entries: CrossRoomThreadIndexEntry[];
  bootstrapped?: boolean;
  threadListsSettled?: boolean;
  ignoredUsers?: string[];
  screenSize?: ScreenSize;
  store?: ReturnType<typeof createStore>;
  phase?: SpaceThreadsPhase;
  triggerApiUrl?: string;
}) => {
  mocks.threadListsSettled = threadListsSettled;
  const space = makeRoom(SPACE_ID, 'Product', { isSpace: true });
  const roomMap = new Map<string, FakeRoom>([
    [SPACE_ID, space],
    ...rooms.map((r) => [r.roomId, r] as const),
  ]);
  const clientEmitter = createEmitter();
  // The SDK re-emits room and room-state events from sync-created rooms on MatrixClient.
  roomMap.forEach((room) => {
    room.on(RoomEvent.Name, () => clientEmitter.emit(RoomEvent.Name, room));
    room.on(RoomEvent.Timeline, (event) => clientEmitter.emit(RoomEvent.Timeline, event, room));
    room.on(RoomEvent.Receipt, (event) => clientEmitter.emit(RoomEvent.Receipt, event, room));
    const state = { roomId: room.roomId };
    room.on(RoomStateEvent.Members, (event) =>
      clientEmitter.emit(RoomStateEvent.Members, event, state)
    );
    room.on(RoomStateEvent.Events, (event) =>
      clientEmitter.emit(
        RoomStateEvent.Events,
        { ...(event as object), getRoomId: () => room.roomId },
        state
      )
    );
  });
  let ignoredEvent =
    ignoredUsers.length > 0 ? makeIgnoredAccountDataEvent(ignoredUsers) : undefined;
  const client = {
    getSafeUserId: () => ME,
    getUserId: () => ME,
    getHomeserverUrl: () => 'https://example.org',
    getUser: () => null,
    getRoom: (id: string) => roomMap.get(id) ?? null,
    getRooms: () => [...roomMap.values()],
    getSyncState: () => SyncState.Syncing,
    getCrypto: () => undefined,
    getAccountData: (type: string) =>
      type === (AccountDataEvent.IgnoredUserList as string) ? ignoredEvent : undefined,
    on: clientEmitter.on,
    off: clientEmitter.off,
    removeListener: clientEmitter.removeListener,
    mxcUrlToHttp: (mxc: string) =>
      mxc ? mxc.replace('mxc://', 'https://example.org/_matrix/media/v3/download/') : null,
  } as unknown as MatrixClient;

  store.set(allRoomsAtom, { type: 'INITIALIZE', rooms: [SPACE_ID, ...rooms.map((r) => r.roomId)] });
  store.set(mDirectAtom, { type: 'INITIALIZE', rooms: new Set<string>() });
  store.set(roomToParentsAtom, {
    type: 'INITIALIZE',
    roomToParents: new Map(rooms.map((r) => [r.roomId, new Set([SPACE_ID])] as const)),
  });
  store.set(crossRoomThreadIndexAtom, {
    entries: new Map(entries.map((entry) => [entry.key, entry] as const)),
    eventIdToThreadRoots: new Map(),
    version: 1,
    bootstrapped,
  });

  const queryClient = new QueryClient();
  const clientConfig = triggerApiUrl ? { mindroom: { computers: { apiUrl: triggerApiUrl } } } : {};
  const renderPage = (current: SpaceThreadsPhase) => (
    <ClientConfigProvider value={clientConfig}>
      <QueryClientProvider client={queryClient}>
        <Provider store={store}>
          <ScreenSizeProvider value={screenSize}>
            <MatrixClientProvider value={client}>
              <MemoryRouter initialEntries={[`/${encodeURIComponent(SPACE_ID)}/threads/`]}>
                <SpaceProvider value={space}>
                  <PassivePeekContext.Provider value={current !== 'active'}>
                    <AllThreadsPassiveContext.Provider value={current === 'peek'}>
                      <Activity mode={current === 'hidden' ? 'hidden' : 'visible'}>
                        <SpaceThreadsPage />
                      </Activity>
                    </AllThreadsPassiveContext.Provider>
                  </PassivePeekContext.Provider>
                </SpaceProvider>
              </MemoryRouter>
            </MatrixClientProvider>
          </ScreenSizeProvider>
        </Provider>
      </QueryClientProvider>
    </ClientConfigProvider>
  );
  const view = render(renderPage(phase));
  const setIgnoredUsers = (nextUserIds: string[]) => {
    ignoredEvent = makeIgnoredAccountDataEvent(nextUserIds);
    clientEmitter.emit(ClientEvent.AccountData, ignoredEvent);
  };
  const setPhase = (next: SpaceThreadsPhase) => view.rerender(renderPage(next));
  return { ...view, client, store, emitClient: clientEmitter.emit, setIgnoredUsers, setPhase };
};

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  mocks.navigateRoom.mockReset();
  mocks.navigateRoomThread.mockReset();
  mocks.threadListsSettled = true;
  mocks.threadListCalls.length = 0;
  mocks.threadCardBadgesCalls.length = 0;
  mocks.renderModelPicker = false;
  mocks.fetchTriggers.mockReset();
  clearCompactRoomSectionsStore(ME);
  clearRoomThreadFiltersStore(ME);
  clearRoomInputDrafts(ME);
  clearAllThreadsLastDestinationStore(ME);
  localStorage.clear();
});

const openFacet = (container: HTMLElement, facet: FilterFacetId) => {
  if (!container.querySelector('[data-filters-popover]')) {
    fireEvent.click(container.querySelector('[data-filters-button]')!);
  }
  const tab = container.querySelector<HTMLButtonElement>(`[data-filter-facet="${facet}"]`)!;
  if (tab.getAttribute('aria-selected') !== 'true') fireEvent.click(tab);
};
const openRoomsDropdown = (container: HTMLElement) => openFacet(container, 'rooms');
const expectFiltersName = (container: HTMLElement, name: string) => {
  const button = within(container).getByRole('button', { name });
  expect(button).toBe(container.querySelector('[data-filters-button]'));
  expect(button.hasAttribute('aria-label')).toBe(false);
};

const toggleRoomOption = (container: HTMLElement, roomId: string) => {
  openRoomsDropdown(container);
  const row = container.querySelector<HTMLElement>(`[data-room-option="${roomId}"]`)!;
  fireEvent.click(within(row).getByRole('checkbox'));
};

describe('SpaceThreadsPage', () => {
  it('keeps read standalone trigger threads in Later, including during a back peek', async () => {
    const store = createStore();
    store.set(getCompactRoomSectionsAtom(ME), { type: 'SET_LAYOUT', layout: 'group' });
    const rootId = '$standalone-trigger';
    const unread = makeEntry(ROOM_ENG, 'Engineering', '$unread', 'Unread thread', Date.now());
    unread.threadRecord = {
      ...unread.threadRecord,
      status: { ...unread.threadRecord.status, isUnread: true },
    };
    const room = makeRoom(ROOM_ENG, 'Engineering', {
      hasAgent: true,
      timelineEvents: [
        new MatrixEvent({
          event_id: rootId,
          type: 'm.room.message',
          room_id: ROOM_ENG,
          sender: ME,
          origin_server_ts: Date.now(),
          content: { msgtype: 'm.text', body: 'Watch for new messages' },
        }),
      ],
    });
    mocks.fetchTriggers.mockResolvedValue({
      [ROOM_ENG]: parseRoomTriggersResponse({
        triggers: [rootId, '$unread'].map((id) =>
          triggerRowJson({
            target_thread_id: id,
            target_room_id: ROOM_ENG,
            trigger_id: `trigger-${id}`,
          })
        ),
      })!,
    });
    const { container, setPhase } = renderSpaceThreads({
      rooms: [room],
      entries: [unread],
      store,
      triggerApiUrl: 'https://triggers.example.org',
    });
    const sectionOf = (id: string) => {
      let section: string | null = null;
      for (const row of container.querySelectorAll(
        '[data-compact-section], [data-thread-root-id]'
      )) {
        if (row.getAttribute('data-thread-root-id') === id) return section;
        section = row.getAttribute('data-compact-section') ?? section;
      }
      return undefined;
    };
    await waitFor(() => expect(sectionOf(rootId)).toBe('later'));
    expect(
      container.querySelector(`[data-thread-root-id="${rootId}"] [data-thread-triggers]`)
    ).toBeTruthy();
    expect(sectionOf('$unread')).toBe('needsYou');

    setPhase('peek');
    expect(sectionOf(rootId)).toBe('later');
    expect(sectionOf('$unread')).toBe('needsYou');
    setPhase('active');
    expect(sectionOf(rootId)).toBe('later');
  });

  it('bands newest activity across rooms and keeps the bands when grouping by workflow', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const now = new Date(2026, 10, 29, 12).getTime();
    vi.setSystemTime(now);
    const day = 86_400_000;
    const rooms = [
      makeRoom(ROOM_ENG, 'Engineering', { hasAgent: true }),
      makeRoom(ROOM_DES, 'Design', { hasAgent: true }),
    ];
    const entries = [
      makeEntry(ROOM_ENG, 'Engineering', '$today', 'Today card', now),
      makeEntry(ROOM_DES, 'Design', '$week', 'Week card', now - 2 * day),
      makeEntry(ROOM_DES, 'Design', '$old', 'Older card', now - 8 * day, ME, 0),
    ];
    const { container, store } = renderSpaceThreads({ rooms, entries });
    const bands = () =>
      Array.from(
        container.querySelectorAll<HTMLElement>('[data-time-band]'),
        (node) => node.dataset.timeBand
      );
    expect(bands()).toEqual(['today', 'thisWeek', 'older']);
    act(() => store.set(getCompactRoomSectionsAtom(ME), { type: 'SET_LAYOUT', layout: 'group' }));
    expect(bands()).toEqual(['today', 'thisWeek']);
  });

  it('starts model discovery only when the parked Space composer becomes active', ({
    onTestFinished,
  }) => {
    mocks.renderModelPicker = true;
    const room = makeRoom(ROOM_ENG, 'Engineering', { hasAgent: true });
    const { client, setPhase } = renderSpaceThreads({
      rooms: [room],
      entries: [],
      screenSize: ScreenSize.Mobile,
      phase: 'hidden',
    });
    const controller = getModelController(client);
    const subscribe = vi.spyOn(controller, 'subscribe');
    onTestFinished(() => controller.dispose());

    setPhase('forward');
    setPhase('hidden');
    setPhase('peek');
    expect(subscribe).not.toHaveBeenCalled();

    setPhase('active');
    expect(subscribe).toHaveBeenCalledExactlyOnceWith(room, undefined, expect.any(Function));
  });

  it('filters via the Rooms dropdown (1 room, 2 rooms, search, Clear), updates badges and composer', () => {
    const rooms = [
      makeRoom(ROOM_ENG, 'Engineering', { hasAgent: true }),
      makeRoom(ROOM_DES, 'Design', { hasAgent: true }),
      makeRoom(ROOM_OPS, 'Ops', { hasAgent: true }),
    ];
    const entries = [
      makeEntry(ROOM_ENG, 'Engineering', '$t-eng', 'Build failure', NOW),
      makeEntry(ROOM_DES, 'Design', '$t-des', 'New button spec', NOW - 1000),
      makeEntry(ROOM_OPS, 'Ops', '$t-ops', 'Cluster upgrade', NOW - 2000),
    ];

    const { container } = renderSpaceThreads({ rooms, entries });

    expect(mocks.threadListCalls.at(-1)).toEqual({
      allPages: true,
      roomIds: [ROOM_ENG, ROOM_DES, ROOM_OPS],
    });
    expect(screen.getByText('Build failure')).toBeTruthy();
    expect(screen.getByText('New button spec')).toBeTruthy();
    expect(screen.getByText('Cluster upgrade')).toBeTruthy();
    expect(container.querySelectorAll('[data-space-thread-room-badge]').length).toBe(3);
    expect(
      container.querySelector('[data-thread-root-id="$t-eng"]')?.getAttribute('aria-label')
    ).toContain('Engineering');
    expect(container.querySelector('[data-space-rooms-badge]')?.textContent).toBe('3 rooms');
    expectFiltersName(container, 'Filters');
    expect(screen.getByTestId('mock-room-input').getAttribute('data-room-id')).toBe(ROOM_ENG);

    // Open Rooms facet, verify unified popover tabs without nested dialog, search, then downselect to Design (1 room).
    openRoomsDropdown(container);
    const popover = container.querySelector<HTMLElement>('[data-filters-popover]')!;
    expect(
      [...popover.querySelectorAll<HTMLElement>('[data-filter-facet]')].map(
        (el) => el.dataset.filterFacet
      )
    ).toEqual(['rooms', 'people', 'tags', 'visibility', 'saved']);
    expect(popover.querySelector('[role="dialog"]')).toBeNull();
    expect(popover.querySelector('[data-room-filter-panel]')?.getAttribute('role')).toBe('group');
    const search = container.querySelector<HTMLInputElement>('[data-room-filter-search]')!;
    fireEvent.change(search, { target: { value: 'des' } });
    expect(container.querySelectorAll('[data-room-option]').length).toBe(1);
    fireEvent.change(search, { target: { value: '' } });
    expect(container.querySelectorAll('[data-room-option]').length).toBe(3);

    toggleRoomOption(container, ROOM_DES);
    expect(screen.queryByText('Build failure')).toBeNull();
    expect(screen.getByText('New button spec')).toBeTruthy();
    expect(screen.queryByText('Cluster upgrade')).toBeNull();
    expect(container.querySelectorAll('[data-space-thread-room-badge]').length).toBe(0);
    expect(container.querySelector('[data-space-rooms-badge]')?.textContent).toBe('1 of 3 rooms');
    expectFiltersName(container, 'Filters 1');
    expect(container.querySelectorAll('[data-active-filter-chips="true"]')).toHaveLength(1);
    expect(screen.getByRole('button', { name: 'Remove filter: Include: Design' })).toBeTruthy();
    expect(screen.getByTestId('mock-room-input').getAttribute('data-room-id')).toBe(ROOM_DES);

    fireEvent.click(screen.getByTestId('mock-send-message'));
    expect(mocks.navigateRoomThread).toHaveBeenCalledWith(ROOM_DES, '$sent-root', undefined, {
      returnToOrigin: true,
    });

    // Check a 2nd room: room badges reappear and trigger shows "Filters 2".
    toggleRoomOption(container, ROOM_OPS);
    expect(screen.queryByText('Build failure')).toBeNull();
    expect(screen.getByText('New button spec')).toBeTruthy();
    expect(screen.getByText('Cluster upgrade')).toBeTruthy();
    expect(container.querySelectorAll('[data-space-thread-room-badge]').length).toBe(2);
    expect(container.querySelector('[data-space-rooms-badge]')?.textContent).toBe('2 of 3 rooms');
    expectFiltersName(container, 'Filters 2');

    // The chip header owns Clear; the split action is outside the popover.
    expect(within(popover).queryByRole('button', { name: 'Clear facet filters' })).toBeNull();
    fireEvent.click(within(popover).getByRole('button', { name: 'Clear' }));
    expect(screen.getByText('Build failure')).toBeTruthy();
    expect(screen.getByText('New button spec')).toBeTruthy();
    expect(screen.getByText('Cluster upgrade')).toBeTruthy();
    expect(container.querySelectorAll('[data-space-thread-room-badge]').length).toBe(3);
    expect(container.querySelector('[data-space-rooms-badge]')?.textContent).toBe('3 rooms');
    expectFiltersName(container, 'Filters');

    fireEvent.click(container.querySelector('[data-thread-root-id="$t-eng"]')!);
    expect(mocks.navigateRoomThread).toHaveBeenCalledWith(ROOM_ENG, '$t-eng', undefined, {
      returnToOrigin: true,
    });
  });

  it('saves the search draft from the Filters footer and replaces a later draft when applying it', () => {
    vi.useFakeTimers();
    const store = createStore();
    store.set(savedThreadViewsAccountAtom, { userId: ME, views: {}, legacyViews: {} });
    store.set(pendingSavedThreadViewsAtom, { userId: ME, deviceId: 'garden-club', edits: {} });
    const { container } = renderSpaceThreads({
      store,
      rooms: [makeRoom(ROOM_ENG, 'Garden Club', { hasAgent: true })],
      entries: [
        makeEntry(ROOM_ENG, 'Garden Club', '$garden', 'Garden plans', NOW),
        makeEntry(ROOM_ENG, 'Garden Club', '$design', 'Design System', NOW - 1000),
      ],
    });
    expect(screen.queryByRole('group', { name: 'Active thread filters' })).toBeNull();
    toggleRoomOption(container, ROOM_ENG);
    fireEvent.click(screen.getByRole('button', { name: 'Search threads' }));
    const search = screen.getByRole<HTMLInputElement>('textbox', { name: 'Search threads' });
    // Let Search take focus before typing, without advancing the draft debounce.
    act(() => {
      vi.advanceTimersByTime(0);
    });
    expect(document.activeElement).toBe(search);
    fireEvent.change(search, { target: { value: 'Garden plans' } });

    openRoomsDropdown(container);
    const drawer = () => screen.getByRole('dialog', { name: /^Filters/ });
    const originalDrawer = drawer();
    fireEvent.click(within(originalDrawer).getByRole('button', { name: 'Save filter' }));
    const name = within(originalDrawer).getByRole('textbox', { name: 'View name' });
    expect(document.activeElement).toBe(name);
    fireEvent.change(name, { target: { value: 'Weekly Triage' } });
    fireEvent.click(within(originalDrawer).getByRole('button', { name: 'Save' }));
    const saved = () =>
      within(within(drawer()).getByRole('tabpanel')).getByRole('button', { name: 'Weekly Triage' });
    expect(saved().getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByText('Design System')).toBeTruthy();
    act(() => {
      vi.advanceTimersByTime(250);
    });
    expect(drawer()).toBe(originalDrawer);
    expect(saved().getAttribute('aria-pressed')).toBe('true');
    expect(screen.queryByText('Design System')).toBeNull();

    act(() => search.focus());
    expect(screen.queryByRole('dialog', { name: /^Filters/ })).toBeNull();
    fireEvent.change(search, { target: { value: 'Design System' } });
    openFacet(container, 'saved');
    expect(saved().getAttribute('aria-pressed')).toBe('false');
    fireEvent.click(saved());
    expect(screen.queryByRole('dialog', { name: /^Filters/ })).toBeNull();
    expect(search.value).toBe('Garden plans');
    openFacet(container, 'saved');
    expect(document.activeElement).toBe(within(drawer()).getByRole('tab', { name: 'Saved' }));
    act(() => {
      vi.advanceTimersByTime(250);
    });
    expect(screen.queryByText('Design System')).toBeNull();
  });

  it('uses activity sorting when a saved view uses room timeline order', () => {
    const store = createStore();
    store.set(savedThreadViewsAccountAtom, { userId: ME, views: {}, legacyViews: {} });
    store.set(pendingSavedThreadViewsAtom, { userId: ME, deviceId: 'garden-club', edits: {} });
    expect(
      saveSavedThreadView(store, 'Weekly Triage', {
        ...createDefaultThreadFilterState(),
        freeText: 'Garden plans',
        sortBy: 'natural',
      }).ok
    ).toBe(true);
    const { container } = renderSpaceThreads({
      store,
      rooms: [makeRoom(ROOM_ENG, 'Garden Club', { hasAgent: true })],
      entries: [makeEntry(ROOM_ENG, 'Garden Club', '$garden', 'Garden plans', NOW)],
    });
    openFacet(container, 'saved');
    fireEvent.click(screen.getByRole('button', { name: 'Weekly Triage' }));
    const sort = screen.getByRole('button', { name: 'Last Reply' });
    expect(sort.getAttribute('data-sort-by')).toBe('lastReply');
    expect(sort.getAttribute('data-sort-direction')).toBe('desc');
    expectFiltersName(container, 'Filters Weekly Triage');
  });

  it('excludes the entire Space without falling back, then restores threads and posting in one click', () => {
    const rooms = [makeRoom(ROOM_ENG, 'Engineering'), makeRoom(ROOM_DES, 'Design')];
    const entries = [makeEntry(ROOM_ENG, 'Engineering', '$one', 'Example thread', NOW)];
    const { container } = renderSpaceThreads({ rooms, entries });
    openRoomsDropdown(container);
    const root = container.querySelector(`[data-subspace-option="${SPACE_ID}"]`)!;
    const exclude = within(root.parentElement!).getByRole('button', { name: /^Exclude:/ });
    fireEvent.click(exclude);
    expect(exclude.getAttribute('aria-pressed')).toBe('true');
    expect(screen.queryByText('Example thread')).toBeNull();
    expect(screen.queryByTestId('mock-room-input')).toBeNull();
    expect(
      screen.getByText('No rooms in the current scope. Change the scope to post a thread.')
    ).toBeTruthy();
    const chips = within(screen.getByRole('group', { name: 'Active thread filters' }));
    expect(chips.getByRole('button', { name: /^Remove filter: Exclude:/ })).toBeTruthy();
    fireEvent.click(container.querySelector('[data-search-toggle]')!);
    const search = container.querySelector<HTMLInputElement>('[data-search-input]')!;
    fireEvent.change(search, { target: { value: 'Not yet applied' } });
    expect(search.value).toBe('Not yet applied');
    openRoomsDropdown(container);
    fireEvent.click(screen.getByRole('button', { name: 'Clear' }));
    expect(search.value).toBe('');
    expect(screen.getByText('Example thread')).toBeTruthy();
    expect(screen.getByTestId('mock-room-input').getAttribute('data-room-id')).toBe(ROOM_ENG);
  });

  it('navigates room-mode sends with confirmed IDs and omits local-echo IDs, while thread mode keeps local echoes', () => {
    const rooms = [
      makeRoom(ROOM_ENG, 'Engineering', { hasAgent: true, threadMode: 'room' }),
      makeRoom(ROOM_DES, 'Design', { hasAgent: true, threadMode: 'thread' }),
    ];
    const { container } = renderSpaceThreads({ rooms, entries: [] });

    // Room mode with local-echo ~... ID opens the room without putting ~... in the URL.
    fireEvent.click(container.querySelector(`[data-space-composer-target="${ROOM_ENG}"]`)!);
    fireEvent.click(screen.getByTestId('mock-send-local-echo'));
    expect(mocks.navigateRoom).toHaveBeenCalledWith(ROOM_ENG);
    expect(mocks.navigateRoomThread).not.toHaveBeenCalled();

    // Room mode with confirmed $... ID passes eventId to navigateRoom.
    fireEvent.click(screen.getByTestId('mock-send-message'));
    expect(mocks.navigateRoom).toHaveBeenCalledWith(ROOM_ENG, '$sent-root');

    // Thread mode still preserves local-echo navigation via navigateRoomThread.
    fireEvent.click(container.querySelector(`[data-space-composer-target="${ROOM_DES}"]`)!);
    fireEvent.click(screen.getByTestId('mock-send-local-echo'));
    expect(mocks.navigateRoomThread).toHaveBeenCalledWith(ROOM_DES, '~local-root', undefined, {
      returnToOrigin: true,
    });
  });

  it('hides blocked/ignored users threads and updates live when ignored users change', () => {
    const rooms = [makeRoom(ROOM_ENG, 'Engineering', { hasAgent: true })];
    const entries = [
      makeEntry(ROOM_ENG, 'Engineering', '$t-ok', 'Allowed thread', NOW, ME),
      makeEntry(ROOM_ENG, 'Engineering', '$t-blocked', 'Spam thread', NOW - 500, BLOCKED_USER),
    ];

    const { container, setIgnoredUsers } = renderSpaceThreads({
      rooms,
      entries,
      ignoredUsers: [BLOCKED_USER],
    });
    expect(screen.getByText('Allowed thread')).toBeTruthy();
    expect(screen.queryByText('Spam thread')).toBeNull();
    expectFiltersName(container, 'Filters');
    expect(container.querySelector('[data-thread-count="true"]')?.textContent).toContain('1');

    // Unblocking brings it back; blocking again removes it immediately.
    act(() => setIgnoredUsers([]));
    expect(screen.getByText('Spam thread')).toBeTruthy();
    act(() => setIgnoredUsers([BLOCKED_USER]));
    expect(screen.queryByText('Spam thread')).toBeNull();
  });

  it('parks text and upload drafts when their destination is outside the scope, and restores on Reset', () => {
    const rooms = [
      makeRoom(ROOM_ENG, 'Engineering', { hasAgent: true }),
      makeRoom(ROOM_DES, 'Design', { hasAgent: true }),
    ];
    const entries = [
      makeEntry(ROOM_ENG, 'Engineering', '$t-eng', 'Build failure', NOW),
      makeEntry(ROOM_DES, 'Design', '$t-des', 'New button spec', NOW - 1000),
    ];
    const spaceDraftKey = getSpaceThreadsDraftKey(ME, SPACE_ID);
    const store = createStore();
    store.set(roomIdToMsgDraftAtomFamily(spaceDraftKey), [
      { type: 'paragraph', children: [{ text: 'WIP deploy note' }] } as never,
    ]);

    const { container } = renderSpaceThreads({ rooms, entries, store });
    expect(screen.getByTestId('mock-room-input').getAttribute('data-room-id')).toBe(ROOM_ENG);

    toggleRoomOption(container, ROOM_DES);
    expect(screen.queryByTestId('mock-room-input')).toBeNull();
    expect(screen.getByText(/Draft for Engineering is outside the current scope/)).toBeTruthy();
    const popover = within(screen.getByRole('dialog', { name: /^Filters/ }));
    fireEvent.click(popover.getByRole('button', { name: 'Clear' }));
    expect(screen.getByTestId('mock-room-input').getAttribute('data-room-id')).toBe(ROOM_ENG);
    expect(store.get(roomIdToMsgDraftAtomFamily(spaceDraftKey))).toHaveLength(1);

    cleanup();
    clearRoomThreadFiltersStore(ME);
    clearRoomInputDrafts(ME);
    const uploadStore = createStore();
    uploadStore.set(composerUploadItemsAtom(spaceDraftKey, undefined), {
      type: 'PUT',
      item: { file: {} as File, originalFile: { name: 'spec.png' } as File, metadata: {} } as never,
    });
    const { container: c2 } = renderSpaceThreads({ rooms, entries, store: uploadStore });
    toggleRoomOption(c2, ROOM_DES);
    expect(screen.queryByTestId('mock-room-input')).toBeNull();
    expect(screen.getByText(/Draft for Engineering is outside the current scope/)).toBeTruthy();
  });

  it('preserves chosen target across remount, reload, and temporary permission loss', () => {
    const spaceDraftKey = getSpaceThreadsDraftKey(ME, SPACE_ID);
    const rooms = [
      makeRoom(ROOM_ENG, 'Engineering', { hasAgent: true }),
      makeRoom(ROOM_DES, 'Design', { hasAgent: true }),
    ];
    const store = createStore();
    const first = renderSpaceThreads({ rooms, entries: [], screenSize: ScreenSize.Mobile, store });
    expect(screen.getByTestId('mock-room-input').getAttribute('data-staged-draft-key')).toBe(
      spaceDraftKey
    );
    fireEvent.click(
      first.container.querySelector<HTMLButtonElement>(
        '[data-space-composer-picker="true"] button'
      )!
    );
    fireEvent.click(screen.getByRole('menuitemradio', { name: 'Design' }));
    act(() => {
      store.set(roomIdToMsgDraftAtomFamily(spaceDraftKey), [
        { type: 'paragraph', children: [{ text: 'Saved note' }] } as never,
      ]);
    });
    expect(screen.getByTestId('mock-room-input').getAttribute('data-room-id')).toBe(ROOM_DES);

    // Remount and simulated reload both keep Design paired with the Space draft.
    first.unmount();
    const remounted = renderSpaceThreads({ rooms, entries: [], store });
    expect(screen.getByTestId('mock-room-input').getAttribute('data-room-id')).toBe(ROOM_DES);
    fireEvent.click(screen.getByTestId('mock-restore-eng'));
    expect(screen.getByTestId('mock-room-input').getAttribute('data-room-id')).toBe(ROOM_ENG);
    fireEvent.click(
      remounted.container.querySelector(`[data-space-composer-target="${ROOM_DES}"]`)!
    );
    remounted.unmount();

    // A draft for a temporarily non-sendable room must not fall back to another room.
    const readOnlyDesign = [
      makeRoom(ROOM_ENG, 'Engineering', { hasAgent: true }),
      makeRoom(ROOM_DES, 'Design', { hasAgent: true, canSend: false }),
    ];
    const readOnlyStore = createStore();
    const readOnlyView = renderSpaceThreads({
      rooms: readOnlyDesign,
      entries: [],
      store: readOnlyStore,
    });
    expect(screen.queryByTestId('mock-room-input')).toBeNull();
    expect(screen.getByText('Draft for Design')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Move draft to…' })).toBeTruthy();
    expect(readOnlyStore.get(spaceThreadsDestinationAtomFamily(spaceDraftKey))).toBe(ROOM_DES);
    readOnlyView.unmount();

    // Once Design is sendable again, the stored target returns.
    const restoredStore = createStore();
    const restored = renderSpaceThreads({ rooms, entries: [], store: restoredStore });
    expect(screen.getByTestId('mock-room-input').getAttribute('data-room-id')).toBe(ROOM_DES);
    expect(restoredStore.get(roomIdToMsgDraftAtomFamily(spaceDraftKey))).toMatchObject([
      { children: [{ text: 'Saved note' }] },
    ]);
    restored.unmount();

    // A file-only draft stays paired with Design and is parked if its room is outside the filter.
    clearRoomInputDrafts(ME);
    const fileStore = createStore();
    const file = new File(['x'], 'spec.pdf', { type: 'application/pdf' });
    fileStore.set(spaceThreadsDestinationAtomFamily(spaceDraftKey), ROOM_DES);
    keepStagedFileNames(
      spaceDraftKey,
      [{ file, originalFile: file, encInfo: undefined, metadata: { markedAsSpoiler: false } }],
      fileStore
    );
    const fileReloaded = renderSpaceThreads({ rooms, entries: [], store: createStore() });
    toggleRoomOption(fileReloaded.container, ROOM_ENG);
    expect(screen.queryByTestId('mock-room-input')).toBeNull();
    expect(screen.getByText(/Draft for Design is outside the current scope/)).toBeTruthy();
  });

  it('reopens the composer room picker menu without throwing and lists only eligible rooms', () => {
    const destinations = Array.from({ length: 12 }, (_, i) =>
      makeRoom(`!room${i}:example.org`, `Room ${i}`)
    );
    const { container } = renderSpaceThreads({ rooms: destinations, entries: [] });
    expect(container.querySelector('[data-filters-button]')).toBeTruthy();

    const trigger = container.querySelector<HTMLButtonElement>(
      '[data-space-composer-picker="true"] button'
    )!;
    fireEvent.click(trigger);
    expect(screen.getByRole('menu')).toBeTruthy();
    fireEvent.click(trigger);
    expect(screen.queryByRole('menu')).toBeNull();
    fireEvent.click(trigger);
    expect(screen.getByRole('menu')).toBeTruthy();

    const search = screen.getByRole('searchbox', { name: 'Search destinations' });
    fireEvent.change(search, { target: { value: 'room 3' } });
    expect(screen.getAllByRole('menuitemradio')).toHaveLength(1);
    fireEvent.click(screen.getByRole('menuitemradio', { name: 'Room 3' }));
    expect(screen.getByTestId('mock-room-input').getAttribute('data-room-id')).toBe(
      '!room3:example.org'
    );

    // Filter to 5 rooms (Room 1..Room 5) so composer keeps its picker menu while excluding Room 0.
    for (const id of [
      '!room1:example.org',
      '!room2:example.org',
      '!room3:example.org',
      '!room4:example.org',
      '!room5:example.org',
    ]) {
      toggleRoomOption(container, id);
    }
    fireEvent.click(
      container.querySelector<HTMLButtonElement>('[data-space-composer-picker="true"] button')!
    );
    expect(screen.queryByRole('menuitemradio', { name: 'Room 0' })).toBeNull();
    expect(screen.getByRole('menuitemradio', { name: 'Room 1' })).toBeTruthy();
  });

  it('holds sort until unlocked and clears freeze on explicit sort direction toggle', () => {
    const rooms = [makeRoom(ROOM_ENG, 'Engineering', { hasAgent: true })];
    const entries = [
      makeEntry(ROOM_ENG, 'Engineering', '$first', 'First thread', NOW),
      makeEntry(ROOM_ENG, 'Engineering', '$second', 'Second thread', NOW - 5_000),
    ];
    const store = createStore();
    const { container } = renderSpaceThreads({ rooms, entries, store });

    const cardOrder = () =>
      [...container.querySelectorAll('[data-thread-root-id]')].map((el) =>
        el.getAttribute('data-thread-root-id')
      );
    expect(cardOrder()).toEqual(['$first', '$second']);

    // Freeze sort order.
    fireEvent.click(container.querySelector('[data-thread-sort-freeze="true"]')!);

    // Explicit sort-direction toggle while frozen immediately reverses order and clears freeze.
    fireEvent.click(container.querySelector('[data-sort-direction]')!);
    expect(cardOrder()).toEqual(['$second', '$first']);
    expect(
      container.querySelector('[data-thread-sort-freeze="true"]')?.getAttribute('aria-pressed')
    ).toBe('false');

    // Toggle back to newest-first, re-freeze, then make $second newer.
    fireEvent.click(container.querySelector('[data-sort-direction]')!);
    expect(cardOrder()).toEqual(['$first', '$second']);
    fireEvent.click(container.querySelector('[data-thread-sort-freeze="true"]')!);

    act(() => {
      store.set(crossRoomThreadIndexAtom, {
        entries: new Map([
          [
            getCrossRoomThreadIndexKey(ROOM_ENG, '$first'),
            makeEntry(ROOM_ENG, 'Engineering', '$first', 'First thread', NOW),
          ],
          [
            getCrossRoomThreadIndexKey(ROOM_ENG, '$second'),
            makeEntry(ROOM_ENG, 'Engineering', '$second', 'Second thread', NOW + 10_000),
          ],
        ]),
        eventIdToThreadRoots: new Map(),
        version: 2,
        bootstrapped: true,
      });
    });
    expect(cardOrder()).toEqual(['$first', '$second']);

    fireEvent.click(container.querySelector('[data-thread-sort-freeze="true"]')!);
    expect(cardOrder()).toEqual(['$second', '$first']);
  });

  it('refreshes decrypted and edited standalone roots (debounced) while ignoring streaming edits', () => {
    vi.useFakeTimers();
    let decrypted = false;
    let body = 'Decrypted standalone root';
    const standaloneEvent = {
      isDecryptionFailure: () => false,
      isState: () => false,
      getAssociatedId: () => undefined,
      getOriginalContent: () => ({}),
      getId: () => '$enc-root',
      getRoomId: () => ROOM_ENG,
      getType: () => (decrypted ? 'm.room.message' : 'm.room.encrypted'),
      getContent: () => (decrypted ? { msgtype: 'm.text', body } : {}),
      getSender: () => ME,
      getTs: () => NOW,
      getRelation: () => undefined,
      getUnsigned: () => ({}),
      replacingEvent: () => null,
      isRedacted: () => false,
    };
    const eng = makeRoom(ROOM_ENG, 'Engineering', {
      hasAgent: true,
      timelineEvents: [standaloneEvent],
    });
    const { emitClient } = renderSpaceThreads({ rooms: [eng], entries: [] });
    expect(screen.queryByText('Decrypted standalone root')).toBeNull();

    // Streaming m.replace edits do not trigger a fallback rescan.
    decrypted = true;
    const streamingEdit = {
      isDecryptionFailure: () => false,
      isState: () => false,
      getAssociatedId: () => undefined,
      getType: () => 'm.room.message',
      isRelation: (type: string) => type === (RelationType.Replace as string),
      getId: () => '$stream-edit-1',
      getRoomId: () => ROOM_ENG,
      getContent: () => ({
        msgtype: 'm.text',
        body: '* streaming',
        'm.new_content': {
          msgtype: 'm.text',
          body: 'streaming',
          'io.mindroom.stream_status': 'streaming',
        },
      }),
      getRelation: () => ({ rel_type: RelationType.Replace, event_id: '$enc-root' }),
    };
    act(() => {
      eng.emit(RoomEvent.Timeline, streamingEdit);
      vi.advanceTimersByTime(300);
    });
    expect(screen.queryByText('Decrypted standalone root')).toBeNull();

    // Decryption of the standalone root schedules a debounced rescan and reveals its decrypted body.
    act(() => {
      emitClient(MatrixEventEvent.Decrypted, standaloneEvent);
      vi.advanceTimersByTime(100);
    });
    expect(screen.queryByText('Decrypted standalone root')).toBeNull();
    act(() => {
      vi.advanceTimersByTime(100);
    });
    expect(screen.getByText('Decrypted standalone root')).toBeTruthy();

    // A non-streaming m.replace edit targeting the standalone zero-reply root updates the card text.
    body = 'Edited standalone root';
    const userEdit = {
      isDecryptionFailure: () => false,
      isState: () => false,
      getAssociatedId: () => undefined,
      getType: () => 'm.room.message',
      isRelation: (type: string) => type === (RelationType.Replace as string),
      getId: () => '$user-edit-1',
      getRoomId: () => ROOM_ENG,
      getContent: () => ({
        msgtype: 'm.text',
        body: '* Edited standalone root',
        'm.new_content': { msgtype: 'm.text', body: 'Edited standalone root' },
      }),
      getRelation: () => ({ rel_type: RelationType.Replace, event_id: '$enc-root' }),
    };
    act(() => {
      eng.emit(RoomEvent.Timeline, userEdit);
      vi.advanceTimersByTime(200);
    });
    expect(screen.getByText('Edited standalone root')).toBeTruthy();
  });

  it('refreshes unread standalone roots on main-timeline and unthreaded read receipts while ignoring other users and threaded receipts', () => {
    vi.useFakeTimers();
    const makeStandalone = (id: string, body: string, ts: number) => ({
      getOriginalContent: () => ({}),
      getId: () => id,
      getRoomId: () => ROOM_ENG,
      getType: () => 'm.room.message',
      getContent: () => ({ msgtype: 'm.text', body }),
      getSender: () => '@bob:example.org',
      getTs: () => ts,
      getRelation: () => undefined,
      getUnsigned: () => ({}),
      replacingEvent: () => null,
      isRedacted: () => false,
    });
    const eng = makeRoom(ROOM_ENG, 'Engineering', {
      hasAgent: true,
      timelineEvents: [
        makeStandalone('$unread-root', 'Unread standalone root', NOW),
        makeStandalone('$unread-root-2', 'Second unread standalone root', NOW + 1000),
      ],
    });
    const { container } = renderSpaceThreads({ rooms: [eng], entries: [] });
    const cardOf = (id: string) => container.querySelector(`[data-thread-root-id="${id}"]`);
    expect(cardOf('$unread-root')?.getAttribute('data-thread-unread')).toBe('true');
    expect(cardOf('$unread-root-2')?.getAttribute('data-thread-unread')).toBe('true');

    // Update underlying room receipt first so only events that schedule a rescan refresh the card.
    eng.setReadReceipt({ eventId: '$unread-root', ts: NOW });

    // Another user's receipt does not trigger a rescan.
    act(() => {
      eng.emit(RoomEvent.Receipt, {
        getContent: () => ({
          '$unread-root': { 'm.read': { '@bob:example.org': { ts: NOW } } },
        }),
      });
      vi.advanceTimersByTime(200);
    });
    expect(cardOf('$unread-root')?.getAttribute('data-thread-unread')).toBe('true');

    // Current user's threaded receipt does not trigger a rescan.
    act(() => {
      eng.emit(RoomEvent.Receipt, {
        getContent: () => ({
          '$reply-1': { 'm.read': { [ME]: { ts: NOW, thread_id: '$other-thread' } } },
        }),
      });
      vi.advanceTimersByTime(200);
    });
    expect(cardOf('$unread-root')?.getAttribute('data-thread-unread')).toBe('true');

    // Current user's unthreaded receipt schedules a debounced rescan and clears the unread state.
    act(() => {
      eng.emit(RoomEvent.Receipt, {
        getContent: () => ({
          '$unread-root': { 'm.read': { [ME]: { ts: NOW } } },
        }),
      });
      vi.advanceTimersByTime(100);
    });
    expect(cardOf('$unread-root')?.getAttribute('data-thread-unread')).toBe('true');
    act(() => {
      vi.advanceTimersByTime(100);
    });
    expect(cardOf('$unread-root')?.getAttribute('data-thread-unread')).toBeNull();
    expect(cardOf('$unread-root-2')?.getAttribute('data-thread-unread')).toBe('true');

    // Current user's MAIN_ROOM_TIMELINE receipt also schedules a rescan and clears remaining unread.
    eng.setReadReceipt({ eventId: '$unread-root-2', ts: NOW + 1000 });
    act(() => {
      eng.emit(RoomEvent.Receipt, {
        getContent: () => ({
          '$unread-root-2': {
            'm.read': { [ME]: { ts: NOW + 1000, thread_id: MAIN_ROOM_TIMELINE } },
          },
        }),
      });
      vi.advanceTimersByTime(200);
    });
    expect(cardOf('$unread-root-2')?.getAttribute('data-thread-unread')).toBeNull();
  });

  it('keeps a missing room rule active until removed, hides archives, and updates room metadata', () => {
    const eng = makeRoom(ROOM_ENG, 'Engineering');
    const des = makeRoom(ROOM_DES, 'Design');
    const ops = makeRoom(ROOM_OPS, 'Ops');
    const entries = [
      makeEntry(ROOM_ENG, 'Engineering', '$t-eng', 'Build failure', NOW),
      makeEntry(ROOM_DES, 'Design', '$t-des', 'New button spec', NOW - 1000),
    ];
    const store = createStore();
    const { container } = renderSpaceThreads({ rooms: [eng, des, ops], entries, store });

    act(() => {
      store.set(archivedRoomsAtom, new Set([ROOM_OPS]));
    });
    openRoomsDropdown(container);
    expect(container.querySelector(`[data-room-option="${ROOM_OPS}"]`)).toBeNull();
    expect(container.querySelector('[data-space-rooms-badge]')?.textContent).toBe('2 rooms');

    toggleRoomOption(container, ROOM_DES);
    expect(screen.queryByText('Build failure')).toBeNull();
    act(() => {
      store.set(allRoomsAtom, { type: 'INITIALIZE', rooms: [SPACE_ID, ROOM_ENG] });
    });
    expect(screen.queryByText('Build failure')).toBeNull();
    expect(container.querySelector('[data-space-rooms-badge]')?.textContent).toBe('0 of 1 rooms');
    expect(screen.queryByTestId('mock-room-input')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: `Remove filter: Include: ${ROOM_DES}` }));
    expect(screen.getByText('Build failure')).toBeTruthy();
    expect(container.querySelector('[data-space-rooms-badge]')?.textContent).toBe('1 room');
    expectFiltersName(container, 'Filters');

    const timelineOnCountBefore = (eng.on as ReturnType<typeof vi.fn>).mock.calls.filter(
      ([eventName]) => eventName === RoomEvent.Timeline
    ).length;
    expect(container.querySelector('[data-thread-count="true"]')).toBeTruthy();
    expect(container.querySelector('[data-layout-option="group"]')).toBeNull();
    act(() => {
      vi.useFakeTimers();
      eng.setName('Platform');
      eng.emit(RoomEvent.Name);
      eng.setMembers([{ userId: '@mindroom_code:example.org', membership: 'join', name: 'Code' }]);
      eng.emit(RoomStateEvent.Members);
      vi.advanceTimersByTime(150);
    });
    expect(
      container.querySelector(`[data-space-composer-target="${ROOM_ENG}"]`)?.textContent
    ).toContain('Platform');
    expect(container.querySelector('[data-layout-option="group"]')).toBeTruthy();
    expect(container.querySelector('[data-thread-count="true"]')).toBeTruthy();
    const timelineOnCountAfter = (eng.on as ReturnType<typeof vi.fn>).mock.calls.filter(
      ([eventName]) => eventName === RoomEvent.Timeline
    ).length;
    expect(timelineOnCountAfter).toBe(timelineOnCountBefore);
  });

  it('shows empty states for filtered-out threads, loading while unsettled, and read-only spaces', () => {
    const eng = makeRoom(ROOM_ENG, 'Engineering', { hasAgent: true });
    const des = makeRoom(ROOM_DES, 'Design', { hasAgent: true });
    const entries = [makeEntry(ROOM_ENG, 'Engineering', '$t-eng', 'Build failure', NOW)];

    const { container } = renderSpaceThreads({ rooms: [eng, des], entries });
    toggleRoomOption(container, ROOM_DES);
    expect(screen.getByText('No threads match current filters.')).toBeTruthy();

    // Unsettled thread lists keep loading visible instead of flashing "No threads in this space yet."
    cleanup();
    clearRoomThreadFiltersStore(ME);
    const { container: cUnsettled } = renderSpaceThreads({
      rooms: [eng],
      entries: [],
      bootstrapped: true,
      threadListsSettled: false,
    });
    expect(cUnsettled.querySelector('[data-space-threads-loading="true"]')).toBeTruthy();
    expect(cUnsettled.querySelector('[data-space-threads-empty]')).toBeNull();

    cleanup();
    const { container: cLoading } = renderSpaceThreads({
      rooms: [eng],
      entries: [],
      bootstrapped: false,
    });
    expect(cLoading.querySelector('[data-space-threads-loading="true"]')).toBeTruthy();

    cleanup();
    const readOnlyRooms = [makeRoom(ROOM_ENG, 'Read only', { canSend: false })];
    renderSpaceThreads({ rooms: readOnlyRooms, entries: [] });
    expect(screen.queryByTestId('mock-room-input')).toBeNull();
    expect(screen.getByText('No rooms in this space allow posting.')).toBeTruthy();
  });

  it('keeps loading visible when downselecting to an empty room while thread lists are still settling', () => {
    const eng = makeRoom(ROOM_ENG, 'Engineering', { hasAgent: true });
    const des = makeRoom(ROOM_DES, 'Design', { hasAgent: true });
    const entries = [makeEntry(ROOM_ENG, 'Engineering', '$t-eng', 'Build failure', NOW)];

    const { container } = renderSpaceThreads({
      rooms: [eng, des],
      entries,
      bootstrapped: true,
      threadListsSettled: false,
    });
    expect(screen.getByText('Build failure')).toBeTruthy();
    expect(container.querySelector('[data-space-threads-loading="true"]')).toBeNull();

    // Selecting Design (0 entries yet) while lists are unsettled shows loading, not empty-match.
    toggleRoomOption(container, ROOM_DES);
    expect(container.querySelector('[data-space-threads-loading="true"]')).toBeTruthy();
    expect(container.querySelector('[data-space-threads-empty]')).toBeNull();
  });

  it('renders local-echo root cards and room badges without passing unconfirmed IDs to ThreadCardBadges', () => {
    const eng = makeRoom(ROOM_ENG, 'Engineering', { hasAgent: true });
    const des = makeRoom(ROOM_DES, 'Design', { hasAgent: true });
    const entries = [
      makeEntry(ROOM_ENG, 'Engineering', '~local-root', 'Unsent local root', NOW),
      makeEntry(ROOM_DES, 'Design', '$confirmed-root', 'Confirmed thread', NOW - 1000),
    ];

    const { container } = renderSpaceThreads({ rooms: [eng, des], entries });
    expect(screen.getByText('Unsent local root')).toBeTruthy();
    expect(screen.getByText('Confirmed thread')).toBeTruthy();
    expect(container.querySelectorAll('[data-space-thread-room-badge]').length).toBe(2);
    expect(mocks.threadCardBadgesCalls).toContain('$confirmed-root');
    expect(mocks.threadCardBadgesCalls).not.toContain('~local-root');
  });

  it('folds inactive read Needs you threads into a collapsible Quiet section when Sections are enabled', () => {
    const now = Date.now();
    const eng = makeRoom(ROOM_ENG, 'Engineering', { hasAgent: true });
    const entries = [
      makeEntry(ROOM_ENG, 'Engineering', '$fresh', 'Fresh thread', now - 10_000, ME, 0),
      makeEntry(
        ROOM_ENG,
        'Engineering',
        '$stale',
        'Quiet thread',
        now - QUIET_AFTER_MS - 60_000,
        ME,
        0
      ),
    ];
    const store = createStore();
    store.set(getCompactRoomSectionsAtom(ME), { type: 'SET_LAYOUT', layout: 'group' });

    const { container } = renderSpaceThreads({ rooms: [eng], entries, store });
    expect(container.querySelector('[data-compact-section="needsYou"]')).toBeTruthy();
    const quietSection = container.querySelector('[data-compact-section="quiet"]');
    expect(quietSection).toBeTruthy();
    expect(screen.getByText('Fresh thread')).toBeTruthy();
    // Quiet starts collapsed by default.
    expect(screen.queryByText('Quiet thread')).toBeNull();

    fireEvent.click(within(quietSection as HTMLElement).getByRole('button'));
    expect(screen.getByText('Quiet thread')).toBeTruthy();
  });

  it('keeps pinned >5-day-old unresolved threads in needsYou and updates live when room pins change', () => {
    const now = Date.now();
    const staleTs = now - QUIET_AFTER_MS - 60_000;
    const eng = makeRoom(ROOM_ENG, 'Engineering', {
      hasAgent: true,
      pinnedEventIds: ['$pinned-stale'],
    });
    const des = makeRoom(ROOM_DES, 'Design', { hasAgent: true });
    const entries = [
      makeEntry(ROOM_ENG, 'Engineering', '$pinned-stale', 'Pinned stale thread', staleTs, ME, 0),
      makeEntry(ROOM_DES, 'Design', '$quiet-stale', 'Unpinned stale thread', staleTs, ME, 0),
    ];
    const store = createStore();
    store.set(getCompactRoomSectionsAtom(ME), { type: 'SET_LAYOUT', layout: 'group' });

    const { container } = renderSpaceThreads({ rooms: [eng, des], entries, store });
    expect(container.querySelector('[data-compact-section="needsYou"]')).toBeTruthy();
    expect(container.querySelector('[data-compact-section="quiet"]')).toBeTruthy();
    expect(screen.getByText('Pinned stale thread')).toBeTruthy();
    expect(screen.queryByText('Unpinned stale thread')).toBeNull();

    act(() => {
      eng.setPinnedEventIds([]);
      eng.emit(RoomStateEvent.Events, {
        getType: () => StateEvent.RoomPinnedEvents,
        getStateKey: () => '',
      });
    });
    const emptyNeedsYou = container.querySelector('[data-compact-section="needsYou"]');
    expect(emptyNeedsYou?.querySelector('[data-workflow-count] > :last-child')?.textContent).toBe(
      '0'
    );
    expect(emptyNeedsYou?.contains(screen.getByText('Nothing needs you'))).toBe(true);
    expect(screen.queryByText('Pinned stale thread')).toBeNull();

    act(() => {
      des.setPinnedEventIds(['$quiet-stale']);
      des.emit(RoomStateEvent.Events, {
        getType: () => StateEvent.RoomPinnedEvents,
        getStateKey: () => '',
      });
    });
    expect(container.querySelector('[data-compact-section="needsYou"]')).toBeTruthy();
    expect(screen.queryByText('Nothing needs you')).toBeNull();
    expect(screen.getByText('Unpinned stale thread')).toBeTruthy();
  });

  it('updates memoized card sender display name when child room members load or change without changing entry', async () => {
    vi.useFakeTimers();
    const bobId = '@bob:example.org';
    let resolveLoadMembers!: (loaded: boolean) => void;
    const loadMembersPromise = new Promise<boolean>((resolve) => {
      resolveLoadMembers = resolve;
    });
    const eng = makeRoom(ROOM_ENG, 'Engineering', {
      hasAgent: true,
      membersLoaded: false,
      loadMembersIfNeeded: () => loadMembersPromise,
    });
    const entry = makeSpaceThreadEntry({
      roomId: ROOM_ENG,
      roomName: 'Engineering',
      threadRootId: '$member-update',
      summaryText: 'Deploy status',
      rootPreviewText: 'Root: Deploy status',
      latestReplyPreviewText: 'Checking in',
      rootSenderId: bobId,
      participantIds: [bobId],
      lastActivityTs: NOW,
      isForUser: true,
    });

    const { store } = renderSpaceThreads({ rooms: [eng], entries: [entry] });
    expect(screen.getByText('bob: Checking in')).toBeTruthy();

    await act(async () => {
      eng.setMembers([
        { userId: '@mindroom_code:example.org', membership: 'join', name: 'Code' },
        { userId: bobId, membership: 'join', name: 'Bob Builder' },
      ]);
      resolveLoadMembers(true);
      await loadMembersPromise;
    });
    act(() => {
      vi.advanceTimersByTime(250);
    });
    expect(screen.getByText('Bob Builder: Checking in')).toBeTruthy();
    expect(store.get(crossRoomThreadIndexAtom).entries.get(entry.key)).toBe(entry);

    act(() => {
      eng.setMembers([
        { userId: '@mindroom_code:example.org', membership: 'join', name: 'Code' },
        { userId: bobId, membership: 'join', name: 'Robert Builder' },
      ]);
      eng.emit(RoomStateEvent.Members);
      vi.advanceTimersByTime(150);
    });
    expect(screen.getByText('Robert Builder: Checking in')).toBeTruthy();
    expect(store.get(crossRoomThreadIndexAtom).entries.get(entry.key)).toBe(entry);
  });

  it('steps back on mobile when opened from the room-ID lobby path for a space with a canonical alias', () => {
    const alias = '#product:example.org';
    const space = makeRoom(SPACE_ID, 'Product', { isSpace: true, canonicalAlias: alias });
    const eng = makeRoom(ROOM_ENG, 'Engineering', { hasAgent: true });
    const roomMap = new Map<string, FakeRoom>([
      [SPACE_ID, space],
      [ROOM_ENG, eng],
    ]);
    const clientEmitter = createEmitter();
    const client = {
      getSafeUserId: () => ME,
      getUserId: () => ME,
      getHomeserverUrl: () => 'https://example.org',
      getRoom: (id: string) => roomMap.get(id) ?? null,
      getRooms: () => [...roomMap.values()],
      getAccountData: () => undefined,
      on: clientEmitter.on,
      off: clientEmitter.off,
      removeListener: clientEmitter.removeListener,
      mxcUrlToHttp: () => null,
    } as unknown as MatrixClient;

    const store = createStore();
    store.set(allRoomsAtom, { type: 'INITIALIZE', rooms: [SPACE_ID, ROOM_ENG] });
    store.set(mDirectAtom, { type: 'INITIALIZE', rooms: new Set<string>() });
    store.set(roomToParentsAtom, {
      type: 'INITIALIZE',
      roomToParents: new Map([[ROOM_ENG, new Set([SPACE_ID])]]),
    });
    store.set(crossRoomThreadIndexAtom, {
      entries: new Map(),
      eventIdToThreadRoots: new Map(),
      version: 1,
      bootstrapped: true,
    });

    const roomIdLobbyPath = `/${encodeURIComponent(SPACE_ID)}/lobby`;
    const aliasThreadsPath = `/${encodeURIComponent(alias)}/threads`;

    function Harness() {
      useHistoryStackRecorder('phone-back-test');
      const location = useLocation();
      const navigate = useNavigate();
      return (
        <>
          <div data-testid="current-pathname">{location.pathname}</div>
          <Routes>
            <Route
              path="/:spaceIdOrAlias/lobby"
              element={
                <button type="button" onClick={() => void navigate(aliasThreadsPath)}>
                  Open threads
                </button>
              }
            />
            <Route path="/:spaceIdOrAlias/threads" element={<SpaceThreadsPage />} />
            <Route path="/:spaceIdOrAlias/*" element={<div data-testid="fallback-space" />} />
          </Routes>
        </>
      );
    }

    render(
      <Provider store={store}>
        <ScreenSizeProvider value={ScreenSize.Mobile}>
          <MatrixClientProvider value={client}>
            <MemoryRouter initialEntries={[roomIdLobbyPath]}>
              <SpaceProvider value={space}>
                <Harness />
              </SpaceProvider>
            </MemoryRouter>
          </MatrixClientProvider>
        </ScreenSizeProvider>
      </Provider>
    );

    fireEvent.click(screen.getByRole('button', { name: 'Open threads' }));
    expect(screen.getByTestId('current-pathname').textContent).toBe(aliasThreadsPath);

    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    expect(screen.getByTestId('current-pathname').textContent).toBe(roomIdLobbyPath);
  });

  it('scopes People to selected rooms and filters or clears participants', () => {
    const alice = '@alice:example.org';
    const bob = '@bob:example.org';
    const agent = { userId: '@mindroom_code:example.org', membership: 'join', name: 'Code' };
    const rooms = [
      makeRoom(ROOM_ENG, 'Engineering', {
        members: [
          agent,
          {
            userId: alice,
            membership: 'join',
            name: 'Alice',
            avatarMxc: 'mxc://example.org/alice',
          },
        ],
      }),
      makeRoom(ROOM_DES, 'Design', {
        members: [agent, { userId: bob, membership: 'join', name: 'Bob' }],
      }),
    ];
    const entries = [
      makeEntry(ROOM_ENG, 'Engineering', '$t-a1', 'API migration', NOW, alice),
      makeEntry(ROOM_ENG, 'Engineering', '$t-a2', 'Cache tuning', NOW - 1000, alice),
      makeEntry(ROOM_DES, 'Design', '$t-b1', 'Color tokens', NOW - 2000, bob),
    ];

    const { container } = renderSpaceThreads({ rooms, entries });

    openFacet(container, 'people');

    const aliceRow = container.querySelector<HTMLElement>(`[data-person-option="${alice}"]`)!;
    const bobRow = container.querySelector<HTMLElement>(`[data-person-option="${bob}"]`)!;
    expect(aliceRow.textContent).toContain('Alice');
    expect(aliceRow.textContent).toContain('2');
    expect(aliceRow.querySelector('img')?.getAttribute('src')).toBe(
      'https://example.org/_matrix/media/v3/download/example.org/alice'
    );
    expect(bobRow.textContent).toContain('Bob');
    expect(bobRow.textContent).toContain('1');

    fireEvent.click(within(bobRow).getByRole('checkbox'));
    expect(screen.getByText('Color tokens')).toBeTruthy();
    expect(screen.queryByText('API migration')).toBeNull();
    expect(screen.queryByText('Cache tuning')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Clear' }));
    expect(screen.getByText('API migration')).toBeTruthy();
    expect(screen.getByText('Color tokens')).toBeTruthy();

    // Selecting a room prefers that room's display name for shared participants.
    rooms[1]!.setMembers([
      agent,
      { userId: bob, membership: 'join', name: 'Bob' },
      { userId: alice, membership: 'join', name: 'Alice Design' },
    ]);
    act(() => rooms[1]!.emit(RoomStateEvent.Members));
    fireEvent.click(
      within(container.querySelector<HTMLElement>(`[data-person-option="${alice}"]`)!).getByRole(
        'checkbox'
      )
    );
    toggleRoomOption(container, ROOM_DES);
    openFacet(container, 'people');
    expect(container.querySelector(`[data-person-option="${alice}"]`)?.textContent).toContain(
      'Alice Design'
    );
    fireEvent.click(
      within(container.querySelector<HTMLElement>(`[data-person-option="${alice}"]`)!).getByRole(
        'checkbox'
      )
    );

    // Scoping to Engineering limits People options to Engineering's participants.
    toggleRoomOption(container, ROOM_DES);
    toggleRoomOption(container, ROOM_ENG);
    openFacet(container, 'people');
    expect(container.querySelector(`[data-person-option="${alice}"]`)).toBeTruthy();
    expect(container.querySelector(`[data-person-option="${bob}"]`)).toBeNull();
  });

  it('persists selected rooms and people across remounts, survives a transient empty room list, and clears on Reset', () => {
    const alice = '@alice:example.org';
    const bob = '@bob:example.org';
    const agent = { userId: '@mindroom_code:example.org', membership: 'join', name: 'Code' };
    const makeFixtureRooms = () => [
      makeRoom(ROOM_ENG, 'Engineering', {
        members: [agent, { userId: alice, membership: 'join', name: 'Alice' }],
      }),
      makeRoom(ROOM_DES, 'Design', {
        members: [agent, { userId: bob, membership: 'join', name: 'Bob' }],
      }),
      makeRoom(ROOM_OPS, 'Ops', {
        members: [agent, { userId: alice, membership: 'join', name: 'Alice' }],
      }),
    ];
    const entries = [
      makeEntry(ROOM_ENG, 'Engineering', '$t-eng', 'API migration', NOW, alice),
      makeEntry(ROOM_DES, 'Design', '$t-des', 'Color tokens', NOW - 1000, bob),
      makeEntry(ROOM_OPS, 'Ops', '$t-ops', 'Deploy script', NOW - 2000, alice),
    ];

    const first = renderSpaceThreads({
      rooms: makeFixtureRooms(),
      entries,
      store: createStore(),
    });
    toggleRoomOption(first.container, ROOM_ENG);
    toggleRoomOption(first.container, ROOM_DES);
    openFacet(first.container, 'people');
    fireEvent.click(
      within(
        first.container.querySelector<HTMLElement>(`[data-person-option="${alice}"]`)!
      ).getByRole('checkbox')
    );
    expect(screen.getByText('API migration')).toBeTruthy();
    expect(screen.queryByText('Color tokens')).toBeNull();
    expect(screen.queryByText('Deploy script')).toBeNull();

    // Unmount and transiently remount with an empty room list before hydration.
    cleanup();
    const transient = renderSpaceThreads({ rooms: [], entries: [], store: createStore() });
    openRoomsDropdown(transient.container);
    expect(
      within(transient.container).getByRole('group', { name: 'Active thread filters' })
    ).toBeTruthy();
    cleanup();

    // Remounting with rooms hydrated restores both the 2 selected rooms and selected person.
    const restored = renderSpaceThreads({
      rooms: makeFixtureRooms(),
      entries,
      store: createStore(),
    });
    expectFiltersName(restored.container, 'Filters 3');
    expect(screen.getByText('API migration')).toBeTruthy();
    expect(screen.queryByText('Color tokens')).toBeNull();
    expect(screen.queryByText('Deploy script')).toBeNull();

    // Uncheck Engineering (leaving Design + Alice -> 0 matching threads) and click Reset.
    toggleRoomOption(restored.container, ROOM_ENG);
    fireEvent.click(screen.getByRole('button', { name: 'Reset all thread filters' }));
    expect(screen.getByText('API migration')).toBeTruthy();
    expect(screen.getByText('Color tokens')).toBeTruthy();
    expect(screen.getByText('Deploy script')).toBeTruthy();
    expectFiltersName(restored.container, 'Filters');

    // Confirm Reset persisted across another remount.
    cleanup();
    const afterReset = renderSpaceThreads({
      rooms: makeFixtureRooms(),
      entries,
      store: createStore(),
    });
    expectFiltersName(afterReset.container, 'Filters');
    expect(screen.getByText('Deploy script')).toBeTruthy();
  });

  it('keeps Space List cards in cross-room activity order with pins in both directions', () => {
    const now = Date.now();
    const eng = makeRoom(ROOM_ENG, 'Engineering', { hasAgent: true, pinnedEventIds: ['$pinned'] });
    const des = makeRoom(ROOM_DES, 'Design', { hasAgent: true });
    const entries = [
      makeEntry(ROOM_DES, 'Design', '$latest', 'Latest card', now),
      makeEntry(ROOM_ENG, 'Engineering', '$pinned', 'Pinned card', now - 2 * 86_400_000),
      makeEntry(ROOM_DES, 'Design', '$older', 'Older card', now - 8 * 86_400_000),
    ];
    const { container } = renderSpaceThreads({ rooms: [eng, des], entries });
    const order = () =>
      Array.from(container.querySelectorAll('[data-scroll-anchor]'), (row) =>
        row.getAttribute('data-scroll-anchor')
      );
    expect(order()).toEqual(['$latest', '$pinned', '$older']);
    expect(container.querySelectorAll('[data-time-band]')).toHaveLength(3);
    fireEvent.click(container.querySelector('[data-sort-direction="desc"]')!);
    expect(container.querySelector('[data-sort-direction="asc"]')).toBeTruthy();
    expect(order()).toEqual(['$older', '$pinned', '$latest']);
  });

  it('tracks pinned state in flat mode and refreshes card permissions live on power-level updates', () => {
    const eng = makeRoom(ROOM_ENG, 'Engineering', {
      hasAgent: true,
      pinnedEventIds: ['$pinned'],
    });
    const entries = [
      makeEntry(ROOM_ENG, 'Engineering', '$pinned', 'Pinned card', NOW - 10_000),
      makeEntry(ROOM_ENG, 'Engineering', '$open', 'Open card', NOW - 20_000),
    ];
    const { container } = renderSpaceThreads({ rooms: [eng], entries });

    const pinnedShell = () =>
      container.querySelector<HTMLElement>('[data-scroll-anchor="$pinned"]')!;
    const openShell = () => container.querySelector<HTMLElement>('[data-scroll-anchor="$open"]')!;

    // Initially user has power level 0 (cannot toggle/pin).
    expect(openShell().querySelector('[data-compact-thread-resolve]')).toBeNull();
    expect(openShell().querySelector('[data-compact-thread-pin]')).toBeNull();

    // Promote user to moderator via RoomPowerLevels state event -> live permission refresh.
    vi.useFakeTimers();
    act(() => {
      eng.setPowerLevels({ users_default: 50, state_default: 50, events_default: 0 });
      eng.emit(RoomStateEvent.Events, {
        getType: () => StateEvent.RoomPowerLevels,
        getStateKey: () => '',
      });
      vi.advanceTimersByTime(150);
    });

    // Open card gets Resolve + Pin; pinned card omits Resolve and shows Unpin even in flat mode.
    expect(openShell().querySelector('[data-compact-thread-resolve]')).toBeTruthy();
    expect(openShell().querySelector('[data-compact-thread-pin]')).toBeTruthy();
    expect(pinnedShell().querySelector('[data-compact-thread-resolve]')).toBeNull();
    expect(
      pinnedShell()
        .querySelector<HTMLButtonElement>('[data-compact-thread-pin]')
        ?.getAttribute('aria-label')
    ).toBe('Unpin thread');
  });

  it('refreshes room names, standalone messages, and remote pins updated while SpaceThreadsPage was hidden in Activity immediately on reveal', () => {
    const eng = makeRoom(ROOM_ENG, 'Engineering', { hasAgent: true });
    eng.setPowerLevels({ users_default: 50, state_default: 50, events_default: 0 });
    const entries = [
      makeEntry(ROOM_ENG, 'Engineering', '$t-rename', 'Rename thread', NOW - 10_000),
    ];
    const store = createStore();
    const space = makeRoom(SPACE_ID, 'Product', { isSpace: true });
    const roomMap = new Map<string, FakeRoom>([
      [SPACE_ID, space],
      [ROOM_ENG, eng],
    ]);
    const client = {
      getSafeUserId: () => ME,
      getUserId: () => ME,
      getHomeserverUrl: () => 'https://example.org',
      getUser: () => null,
      getRoom: (id: string) => roomMap.get(id) ?? null,
      getRooms: () => [...roomMap.values()],
      getSyncState: () => SyncState.Syncing,
      getAccountData: () => undefined,
      isRoomEncrypted: () => false,
      mxcUrlToHttp: () => null,
      on: vi.fn(),
      off: vi.fn(),
      removeListener: vi.fn(),
    } as unknown as MatrixClient;
    store.set(allRoomsAtom, { type: 'INITIALIZE', rooms: [SPACE_ID, ROOM_ENG] });
    store.set(mDirectAtom, { type: 'INITIALIZE', rooms: new Set<string>() });
    store.set(roomToParentsAtom, {
      type: 'INITIALIZE',
      roomToParents: new Map([[ROOM_ENG, new Set([SPACE_ID])] as const]),
    });
    store.set(crossRoomThreadIndexAtom, {
      entries: new Map(entries.map((entry) => [entry.key, entry] as const)),
      eventIdToThreadRoots: new Map(),
      version: 1,
      bootstrapped: true,
    });
    const queryClient = new QueryClient();
    const renderTree = (mode: 'visible' | 'hidden') => (
      <ClientConfigProvider value={{}}>
        <QueryClientProvider client={queryClient}>
          <Provider store={store}>
            <MatrixClientProvider value={client}>
              <ScreenSizeProvider value={ScreenSize.Mobile}>
                <MemoryRouter initialEntries={[`/${encodeURIComponent(SPACE_ID)}/threads`]}>
                  <SpaceProvider value={space}>
                    <Activity mode={mode}>
                      <SpaceThreadsPage />
                    </Activity>
                  </SpaceProvider>
                </MemoryRouter>
              </ScreenSizeProvider>
            </MatrixClientProvider>
          </Provider>
        </QueryClientProvider>
      </ClientConfigProvider>
    );

    const { rerender, container } = render(renderTree('visible'));
    expect(container.textContent).toContain('Engineering');
    expect(container.textContent).not.toContain('Standalone arrived while hidden');
    expect(
      container
        .querySelector('[data-scroll-anchor="$t-rename"] [data-compact-thread-pin]')
        ?.getAttribute('aria-label')
    ).toBe('Pin thread');

    // Hide inside Activity (detaching room metadata, timeline, and pin listeners), then apply:
    // (1) room rename, (2) a standalone zero-reply message, and (3) a remote pin update.
    rerender(renderTree('hidden'));
    eng.setName('Platform Core');
    eng.setTimelineEvents([
      {
        getOriginalContent: () => ({}),
        getId: () => '$standalone-hidden',
        getRoomId: () => ROOM_ENG,
        getType: () => 'm.room.message',
        getContent: () => ({ msgtype: 'm.text', body: 'Standalone arrived while hidden' }),
        getSender: () => '@bob:example.org',
        getTs: () => NOW,
        getRelation: () => undefined,
        getUnsigned: () => ({}),
        replacingEvent: () => null,
        isRedacted: () => false,
      },
    ]);
    eng.setPinnedEventIds(['$t-rename']);

    // Reveal: metadata, standalone timeline message, and remote pin all update immediately.
    rerender(renderTree('visible'));
    expect(container.textContent).toContain('Platform Core');
    expect(container.textContent).toContain('Standalone arrived while hidden');
    expect(
      container
        .querySelector('[data-scroll-anchor="$t-rename"] [data-compact-thread-pin]')
        ?.getAttribute('aria-label')
    ).toBe('Unpin thread');
  });

  it('only forces Done open for a resolved search without OR', () => {
    vi.useFakeTimers();
    const { container } = renderSpaceThreads({
      rooms: [makeRoom(ROOM_ENG, 'Engineering', { hasAgent: true })],
      entries: [
        makeSpaceThreadEntry({
          roomId: ROOM_ENG,
          threadRootId: '$done',
          isResolved: true,
          summaryText: 'Done item',
        }),
      ],
    });
    fireEvent.click(container.querySelector('[data-layout-option="group"]')!);
    fireEvent.click(container.querySelector('[data-search-toggle]')!);
    const input = container.querySelector('[data-search-input]')!;
    fireEvent.change(input, { target: { value: 'is:resolved OR is:unread' } });
    act(() => {
      vi.advanceTimersByTime(250);
    });
    const toggle = screen.getByRole('button', { name: 'Done · 1', expanded: false });
    fireEvent.click(toggle);
    expect(screen.getByText('Done item')).toBeTruthy();
    fireEvent.click(toggle);
    expect(screen.queryByText('Done item')).toBeNull();
    fireEvent.change(input, { target: { value: 'is:resolved' } });
    act(() => {
      vi.advanceTimersByTime(250);
    });
    expect(screen.getByText('Done item')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Done · 1' })).toBeNull();
  });

  it('lifts Open in Group and width-gated Columns without losing it in List', () => {
    let observedWidth = COMPACT_COLUMNS_MIN_WIDTH_PX + 80;
    const observers: Array<{ cb: ResizeObserverCallback; targets: Set<Element> }> = [];
    const origRO = globalThis.ResizeObserver;
    vi.stubGlobal(
      'ResizeObserver',
      class {
        private readonly rec: { cb: ResizeObserverCallback; targets: Set<Element> };
        constructor(cb: ResizeObserverCallback) {
          this.rec = { cb, targets: new Set() };
          observers.push(this.rec);
        }
        observe(target: Element) {
          this.rec.targets.add(target);
          this.rec.cb(
            [{ target, contentRect: { width: observedWidth } } as ResizeObserverEntry],
            this
          );
        }
        unobserve(target: Element) {
          this.rec.targets.delete(target);
        }
        disconnect() {
          this.rec.targets.clear();
        }
      }
    );
    try {
      const now = Date.now();
      const eng = makeRoom(ROOM_ENG, 'Engineering', { hasAgent: true });
      const entries = [
        makeEntry(ROOM_ENG, 'Engineering', '$needs', 'Needs attention', now - 5_000, ME, 0),
        makeSpaceThreadEntry({
          roomId: ROOM_ENG,
          threadRootId: '$done',
          isResolved: true,
          summaryText: 'Done item',
          lastActivityTs: now,
        }),
        makeEntry(
          ROOM_ENG,
          'Engineering',
          '$quiet',
          'Quiet item',
          now - QUIET_AFTER_MS - 60_000,
          ME,
          0
        ),
      ];
      const store = createStore();
      const { container } = renderSpaceThreads({ rooms: [eng], entries, store });

      openFacet(container, 'visibility');
      fireEvent.click(
        within(screen.getByRole('group', { name: 'Status' })).getByRole('button', { name: 'Open' })
      );
      expect(screen.queryByText('Done item')).toBeNull();

      fireEvent.click(container.querySelector('[data-layout-option="group"]')!);
      const done = container.querySelector<HTMLElement>('[data-compact-section="done"]')!;
      expect(
        within(done).getByRole('button', { name: 'Done · 1' }).getAttribute('aria-expanded')
      ).toBe('false');
      expect(screen.queryByText('Done item')).toBeNull();

      const columnsBtn = container.querySelector<HTMLButtonElement>(
        '[data-layout-option="columns"]'
      );
      expect(columnsBtn).toBeTruthy();
      fireEvent.click(columnsBtn!);

      expect(container.querySelector('[data-compact-columns-board]')).toBeTruthy();
      expect(container.querySelector('[data-compact-column="needsYou"]')).toBeTruthy();
      expect(
        container.querySelector('[data-compact-column="done"][data-collapsed="true"]')
      ).toBeTruthy();
      expect(
        container.querySelector('[data-compact-column="quiet"][data-collapsed="true"]')
      ).toBeTruthy();
      expect(store.get(getCompactRoomSectionsAtom(ME))).toMatchObject({ on: true, columns: true });

      // Narrow below structural threshold -> hides Columns button and falls back to vertical sections,
      // while preserving stored columns: true preference.
      observedWidth = COMPACT_COLUMNS_MIN_WIDTH_PX - 40;
      act(() => {
        observers.forEach(({ cb, targets }) => {
          if (targets.size === 0) return;
          cb(
            [...targets].map(
              (target) => ({ target, contentRect: { width: observedWidth } }) as ResizeObserverEntry
            ),
            {} as ResizeObserver
          );
        });
      });
      expect(container.querySelector('[data-layout-option="columns"]')).toBeNull();
      expect(container.querySelector('[data-compact-columns-board]')).toBeNull();
      expect(container.querySelector('[data-compact-section="needsYou"]')).toBeTruthy();
      expect(store.get(getCompactRoomSectionsAtom(ME)).columns).toBe(true);

      fireEvent.click(container.querySelector('[data-layout-option="list"]')!);
      expect(screen.queryByText('Done item')).toBeNull();
      openFacet(container, 'visibility');
      expect(
        within(screen.getByRole('group', { name: 'Status' })).getByRole('button', {
          name: 'Open',
          pressed: true,
        })
      ).toBeTruthy();
    } finally {
      vi.stubGlobal('ResizeObserver', origRO);
    }
  });
});
