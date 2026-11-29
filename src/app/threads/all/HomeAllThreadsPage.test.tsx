// @vitest-environment jsdom
import { EventEmitter } from 'node:events';
import { act, cleanup, render, screen } from '@testing-library/react';
import { createStore, Provider, useAtomValue } from 'jotai';
import {
  ClientEvent,
  createClient,
  KnownMembership,
  MatrixEvent,
  Room,
  SyncState,
  type MatrixClient,
  type SyncStateData,
} from 'matrix-js-sdk';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';
import {
  composerUploadItemsAtom,
  getHomeAskDraftKey,
  getMsgDraftStorageKey,
  getSpaceThreadsDraftKey,
  homeAskPendingAtomFamily,
  roomIdToMsgDraftAtomFamily,
  spaceThreadsHasDraftAtom,
} from '../../composer/roomInputDrafts';
import {
  hasThreadScopeRules,
  type ThreadScopeRules,
} from '../../event-store/threads/threadFilterScope';
import { MatrixClientProvider } from '../../matrix/hooks/useMatrixClient';
import { allRoomsAtom } from '../../matrix/state/roomList';
import { HOME_ASK_VIEW } from '../../navigation/conversationView';
import { crossRoomThreadIndexAtom } from '../cross-room/crossRoomThreadIndex';
import { makeSpaceThreadEntry } from './allThreads.test.shared';
import { AllThreadsContent } from './AllThreadsView';
import { HomeAllThreadsPage } from './HomeAllThreadsPage';
import { ALL_THREADS_SCOPE_KEY } from './roomCatalog';
import { useAllThreadsController } from './useAllThreadsController';

const ME = '@tester:example.org';
const ASK_DRAFT_KEY = getHomeAskDraftKey(ME);
const postingDraftAtom = spaceThreadsHasDraftAtom(getSpaceThreadsDraftKey(ME, ALL_THREADS_SCOPE_KEY));
const data = vi.hoisted(() => ({
  bootstrapped: false,
  threads: 0,
  scope: undefined as ThreadScopeRules | undefined,
}));
vi.mock('./useAllThreadsController', () => ({
  useAllThreadsController: vi.fn(function useMockAllThreadsController(
    _scope: unknown,
    syncPending: boolean
  ) {
    return {
      myUserId: ME,
      isSettled: data.bootstrapped && !syncPending,
      unfilteredThreadCount: data.threads,
      hasDraft: useAtomValue(postingDraftAtom),
      scopeActive: hasThreadScopeRules(data.scope),
    };
  }),
}));
vi.mock('./AllThreadsView', () => ({
  AllThreadsContent: vi.fn(({ onboardingSlot }: { onboardingSlot: ReactNode }) => (
    <main>All Threads{onboardingSlot}</main>
  )),
}));
vi.mock('./AllThreadsComposer', () => ({ AllThreadsComposer: () => null }));

afterEach(() => {
  cleanup();
  vi.mocked(useAllThreadsController).mockReset();
  vi.mocked(AllThreadsContent).mockReset();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.removeItem(getMsgDraftStorageKey(ASK_DRAFT_KEY));
  data.bootstrapped = false;
  data.threads = 0;
  data.scope = undefined;
});

function makeHome() {
  const store = createStore();
  let state = SyncState.Prepared;
  let syncData: SyncStateData = { fromCache: true };
  const events = new EventEmitter();
  const client = Object.assign(events, {
    getSyncState: () => state,
    getSyncStateData: () => syncData,
    getSafeUserId: () => ME,
  }) as unknown as MatrixClient;
  const page = () => (
    <Provider store={store}>
      <MatrixClientProvider value={client}>
        <HomeAllThreadsPage welcome={<p>Welcome</p>} onboardingSlot={<p>Onboarding</p>} />
      </MatrixClientProvider>
    </Provider>
  );
  function sync(next: SyncState, nextData: SyncStateData = {}) {
    const prev = state;
    state = next;
    syncData = nextData;
    act(() => {
      events.emit(ClientEvent.Sync, next, prev, nextData);
    });
  }
  return { page, sync, store };
}

it('does not show Welcome from the cached sync or during server catch-up or index bootstrap', () => {
  const { page, sync } = makeHome();
  const view = render(page());
  const expectLoading = () => {
    expect(screen.getByRole('main')).toBeTruthy();
    expect(screen.queryByText('Welcome')).toBeNull();
  };
  expectLoading();
  sync(SyncState.Syncing, { catchingUp: true });
  expectLoading();
  sync(SyncState.Syncing);
  expectLoading();
  data.bootstrapped = true;
  view.rerender(page());
  expect(screen.getByText('Welcome')).toBeTruthy();
});

it('shows All Threads on a fresh active Home despite a draft from Direct', () => {
  data.threads = 1;
  data.bootstrapped = true;
  const { page, sync, store } = makeHome();
  store.set(roomIdToMsgDraftAtomFamily(ASK_DRAFT_KEY), [
    { type: 'paragraph', children: [{ text: 'A question drafted in Direct' }] },
  ]);
  render(page());
  sync(SyncState.Syncing);
  expect(screen.getByRole('main')).toBeTruthy();
  expect(screen.queryByText('Welcome')).toBeNull();
});

it('shows inline onboarding once active and does not regress to Welcome on an empty remount', () => {
  const { page, sync } = makeHome();
  const view = render(page());
  data.threads = 1;
  data.bootstrapped = true;
  sync(SyncState.Syncing);
  expect(screen.getByText('Onboarding')).toBeTruthy();
  view.unmount();
  data.threads = 0;
  render(page());
  expect(screen.getByText('Onboarding')).toBeTruthy();
  expect(screen.queryByText('Welcome')).toBeNull();
});

it('does not replace away the controls that can clear a persisted scope on an empty cold load', () => {
  data.bootstrapped = true;
  data.scope = { include: ['room:!missing'] };
  const { page, sync } = makeHome();
  render(page());
  sync(SyncState.Syncing);
  expect(screen.getByText('Onboarding')).toBeTruthy();
  expect(screen.queryByText('Welcome')).toBeNull();
});

function renderWelcome() {
  data.bootstrapped = true;
  const { page, sync, store } = makeHome();
  const view = render(page());
  sync(SyncState.Syncing);
  return {
    store,
    page,
    view,
    welcome: screen.getByText('Welcome'),
    refresh: () => view.rerender(page()),
  };
}

it('replaces idle Welcome immediately when the first thread arrives', () => {
  const { store, refresh } = renderWelcome();
  data.threads = 1;
  refresh();
  expect(screen.queryByText('Welcome')).toBeNull();
  expect(screen.getByText('Onboarding')).toBeTruthy();

  // Later activity in Direct must not revive the Welcome this mount left.
  act(() => {
    store.set(roomIdToMsgDraftAtomFamily(ASK_DRAFT_KEY), [
      { type: 'paragraph', children: [{ text: 'A later question' }] },
    ]);
  });
  expect(screen.queryByText('Welcome')).toBeNull();
});

it('keeps Welcome mounted while a new agent DM joins before there is Ask activity', () => {
  const { welcome, refresh } = renderWelcome();
  data.bootstrapped = false;
  refresh();
  expect(screen.getByText('Welcome')).toBe(welcome);
});

it('keeps Welcome mounted through a join and a question echo until Ask settles', () => {
  const { store, page, view, welcome, refresh } = renderWelcome();
  const draft = roomIdToMsgDraftAtomFamily(ASK_DRAFT_KEY);
  const pending = homeAskPendingAtomFamily(ME);
  const target = { agentId: '@mindroom_helper:example.org', roomId: '!room', isDirect: false };

  // A room join restarts index bootstrap while a question is typed.
  act(() => store.set(draft, [{ type: 'paragraph', children: [{ text: 'Where do we start?' }] }]));
  data.bootstrapped = false;
  refresh();
  expect(screen.getByText('Welcome')).toBe(welcome);

  // The composer consumes the draft on submit, before there is a local echo.
  act(() => {
    store.set(pending, { ...target, state: 'sending' });
    store.set(draft, []);
  });
  expect(screen.getByText('Welcome')).toBe(welcome);

  act(() => store.set(pending, { ...target, state: 'echo', eventId: '~!room:txn-1' }));
  data.threads = 1;
  data.bootstrapped = true;
  refresh();
  expect(screen.getByText('Welcome')).toBe(welcome);

  // HomeAsk clears its pending echo on confirmation.
  act(() => store.set(pending, undefined));
  expect(screen.queryByText('Welcome')).toBeNull();
  expect(screen.getByText('Onboarding')).toBeTruthy();

  view.unmount();
  render(page());
  expect(screen.getByText('Onboarding')).toBeTruthy();
  expect(screen.queryByText('Welcome')).toBeNull();
});

it('keeps Welcome for an Ask attachment alone without marking Home as active', () => {
  const { store, welcome, refresh } = renderWelcome();
  const uploads = composerUploadItemsAtom(ASK_DRAFT_KEY, HOME_ASK_VIEW);
  const file = new File(['notes'], 'notes.txt', { type: 'text/plain' });
  const item = {
    file,
    originalFile: file,
    encInfo: undefined,
    metadata: { markedAsSpoiler: false },
  };
  act(() => store.set(uploads, { type: 'PUT', item }));

  data.bootstrapped = false;
  data.threads = 1;
  refresh();
  expect(screen.getByText('Welcome')).toBe(welcome);

  // A transient indexed thread while Ask held Welcome must not latch the overview.
  data.threads = 0;
  act(() => store.set(uploads, { type: 'DELETE', item }));
  expect(screen.getByText('Welcome')).toBe(welcome);
});

it('offers Columns when the All Threads page widens after leaving Welcome', async () => {
  const controller = await vi.importActual<typeof import('./useAllThreadsController')>(
    './useAllThreadsController'
  );
  const view = await vi.importActual<typeof import('./AllThreadsView')>('./AllThreadsView');
  vi.mocked(useAllThreadsController).mockImplementation(controller.useAllThreadsController);
  vi.mocked(AllThreadsContent).mockImplementation(view.AllThreadsContent);

  const observers: TestResizeObserver[] = [];
  class TestResizeObserver implements ResizeObserver {
    private readonly targets = new Set<Element>();
    constructor(private readonly callback: ResizeObserverCallback) {
      observers.push(this);
    }
    observe(target: Element) {
      this.targets.add(target);
    }
    unobserve(target: Element) {
      this.targets.delete(target);
    }
    disconnect() {
      this.targets.clear();
    }
    resize(target: Element, width: number) {
      if (this.targets.has(target)) {
        this.callback([{ target, contentRect: { width } } as ResizeObserverEntry], this);
      }
    }
  }
  vi.stubGlobal('ResizeObserver', TestResizeObserver);

  const agent = '@mindroom_helper:example.org';
  const mx = createClient({ baseUrl: 'https://example.org', userId: ME, timelineSupport: true });
  vi.spyOn(mx, 'getSyncState').mockReturnValue(SyncState.Syncing);
  const room = new Room('!workshop:example.org', mx, ME, { timelineSupport: true });
  room.setMaxListeners(0);
  room.updateMyMembership(KnownMembership.Join);
  room.currentState.setStateEvents([
    new MatrixEvent({
      type: 'm.room.create',
      room_id: room.roomId,
      event_id: '$create',
      state_key: '',
      sender: ME,
      content: { room_version: '11' },
    }),
    new MatrixEvent({
      type: 'm.room.member',
      room_id: room.roomId,
      event_id: '$agent-join',
      state_key: agent,
      sender: agent,
      content: { membership: KnownMembership.Join },
    }),
  ]);
  vi.spyOn(room, 'fetchRoomThreads').mockResolvedValue(undefined);
  vi.spyOn(room, 'membersLoaded').mockReturnValue(true);
  mx.store.storeRoom(room);
  const store = createStore();
  store.set(allRoomsAtom, { type: 'INITIALIZE', rooms: [room.roomId] });
  store.set(crossRoomThreadIndexAtom, (index) => ({ ...index, bootstrapped: true }));
  const { container } = render(
    <Provider store={store}>
      <MatrixClientProvider value={mx}>
        <MemoryRouter initialEntries={['/home/']}>
          <HomeAllThreadsPage welcome={<p>Welcome</p>} />
        </MemoryRouter>
      </MatrixClientProvider>
    </Provider>
  );
  expect(await screen.findByText('Welcome')).toBeTruthy();

  const entry = makeSpaceThreadEntry({
    roomId: room.roomId,
    threadRootId: '$workshop',
    rootSenderId: agent,
    summaryText: 'Workshop notes',
  });
  act(() =>
    store.set(crossRoomThreadIndexAtom, (index) => ({
      ...index,
      entries: new Map([[entry.key, entry]]),
      version: 1,
    }))
  );
  expect(screen.queryByText('Welcome')).toBeNull();
  expect(screen.getByRole('button', { name: /Workshop notes/ })).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Group' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Columns' })).toBeNull();

  const page = container.firstElementChild!;
  act(() => observers.forEach((observer) => observer.resize(page, 1400)));
  expect(screen.getByRole('button', { name: 'Columns' })).toBeTruthy();
});
