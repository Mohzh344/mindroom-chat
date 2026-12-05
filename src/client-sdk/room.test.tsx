// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
} from '@testing-library/react';
import type { FocusTrap } from 'focus-trap-react';
import { createStore, getDefaultStore, Provider as StoreProvider } from 'jotai';
import {
  createClient,
  KnownMembership,
  MatrixEvent,
  Room,
  RoomStateEvent,
  type MatrixClient,
} from 'matrix-js-sdk';
import type { ComponentProps, MouseEvent, ReactNode } from 'react';
import {
  BrowserRouter,
  HashRouter,
  MemoryRouter,
  RouterProvider,
  createBrowserRouter,
  createHashRouter,
  useLocation,
} from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { saveCachedThreadSummary } from '../app/event-store/cache/db';
import { clearThreadSummarySharedState } from '../app/event-store/threads/threadSummaryState';
import { setRoomEventPinned } from '../app/event-store/threads/threadPinning';
import { QUIET_AFTER_MS } from '../app/event-store/threads/threadWorkflow';
import type { ThreadStatusSnapshot } from '../app/event-store/threads/types';
import {
  buildPerTagStateKey,
  MINDROOM_THREAD_TAGS_EVENT,
  RESOLVED_TAG,
} from '../app/event-store/threads/threadTags';
import {
  resetPendingThreadTagsForTests,
  setPendingThreadTag,
} from '../app/threads/tags/threadTagPending';
import { MatrixClientProvider } from '../app/matrix/hooks/useMatrixClient';
import { putSession, removeSession } from '../app/matrix/session/sessions';
import { popOutPx } from '../test/popOutPlacement';
import { useBindMDirectAtom } from '../app/matrix/state/mDirectList';
import { roomToParentsAtom, useBindRoomToParentsAtom } from '../app/matrix/state/roomToParents';
import { UserRoomProfileRenderer } from '../app/members/profile/UserRoomProfileRenderer';
import { pendingPluginPanelAtom } from '../app/plugins/sidePanels';
import {
  buildCrossRoomThreadIndexEntry,
  crossRoomThreadIndexAtom,
  emptyCrossRoomThreadIndexSnapshot,
  getCrossRoomThreadIndexKey,
} from '../app/threads/cross-room/crossRoomThreadIndex';
import {
  getParentRooms,
  getResolvedThreadIds,
  offersSubRooms,
  UserProfileCard,
  useOpenUserProfile,
  useParentRooms,
  useRoomHref,
  useRoomNavigate,
  useCloseUserProfile,
  useShownThread,
  useShownUserProfile,
  useThreadTitle,
  useThreadStatus,
  useThreadStatuses,
  type RoomNavigate,
} from './room';

// jsdom lays nothing out, so every element counts as shown for the floating card's focus trap.
vi.mock('focus-trap-react', async (original) => {
  const { FocusTrap: RealTrap } = await original<{ FocusTrap: typeof FocusTrap }>();
  return {
    FocusTrap: ({ focusTrapOptions, ...props }: ComponentProps<typeof FocusTrap>) => (
      <RealTrap
        {...props}
        focusTrapOptions={{ ...focusTrapOptions, tabbableOptions: { displayCheck: 'none' } }}
      />
    ),
  };
});

const ROOM = '!lobby:example.org';
const THREAD = '$root:example.org';
const REPLY = '$reply:example.org';
// A client that knows no room by an alias, so paths name rooms by their ID.
const client = { getRoom: () => null } as unknown as MatrixClient;

afterEach(cleanup);

/** Renders `ui` signed in to `client`. */
const renderSignedIn = (ui: ReactNode) =>
  render(<MatrixClientProvider value={client}>{ui}</MatrixClientProvider>);

describe('useRoomHref', () => {
  function Links() {
    return (
      <>
        <a href={useRoomHref(ROOM)}>Room</a>
        <a href={useRoomHref(ROOM, THREAD)}>Thread</a>
      </>
    );
  }
  const hrefs = (createRouter: typeof createBrowserRouter, basename: string) => {
    const router = createRouter([{ path: '*', element: <Links /> }], { basename });
    renderSignedIn(<RouterProvider router={router} />);
    const href = (name: string) => screen.getByRole('link', { name }).getAttribute('href');
    const found = [href('Room'), href('Thread')];
    cleanup();
    router.dispose();
    return found;
  };

  it("links to a room and to its thread under the browser router's base path", () => {
    window.history.replaceState(null, '', '/chat/p/example/');
    expect(hrefs(createBrowserRouter, '/chat')).toEqual([
      '/chat/home/!lobby%3Aexample.org',
      '/chat/home/!lobby%3Aexample.org?threadId=%24root%3Aexample.org',
    ]);
  });

  it('puts the paths after the hash with the hash router', () => {
    window.history.replaceState(null, '', '/#/p/example/');
    expect(hrefs(createHashRouter, '/')).toEqual([
      '#/home/!lobby%3Aexample.org',
      '#/home/!lobby%3Aexample.org?threadId=%24root%3Aexample.org',
    ]);
  });
});

describe('useRoomNavigate', () => {
  /** A room picker that tells its callbacks more than the room: an index, a name, or the click. */
  function Picker({
    onPick,
    onPickThread,
  }: {
    onPick: (roomId: string, how: number | string | MouseEvent) => void;
    onPickThread: (roomId: string, threadId: string, index: number) => void;
  }) {
    return (
      <>
        <button type="button" onClick={() => onPick(ROOM, 1)}>
          Pick the second
        </button>
        <button type="button" onClick={() => onPick(ROOM, 'clicked')}>
          Pick by name
        </button>
        <button type="button" onClick={(event) => onPick(ROOM, event)}>
          Pick by click
        </button>
        <button type="button" onClick={() => onPickThread(ROOM, THREAD, 2)}>
          Pick the thread
        </button>
      </>
    );
  }
  function Buttons() {
    const { navigateRoom, navigateRoomThread } = useRoomNavigate();
    /** A plugin's own wrapper, typed by the SDK's parameters, so the options may be left out. */
    const openRoom = (...args: Parameters<RoomNavigate['navigateRoom']>) => navigateRoom(...args);
    return (
      <>
        <button type="button" onClick={() => openRoom(ROOM)}>
          Room
        </button>
        <button type="button" onClick={() => navigateRoomThread(ROOM, THREAD)}>
          Thread
        </button>
        <button type="button" onClick={() => navigateRoom(ROOM, { eventId: THREAD })}>
          Room at the root
        </button>
        <button type="button" onClick={() => navigateRoomThread(ROOM, THREAD, { eventId: REPLY })}>
          Thread at the reply
        </button>
        <button type="button" onClick={() => navigateRoom(ROOM, { replace: true })}>
          Room in place
        </button>
        <button type="button" onClick={() => navigateRoomThread(ROOM, THREAD, { replace: true })}>
          Thread in place
        </button>
        <Picker onPick={navigateRoom} onPickThread={navigateRoomThread} />
      </>
    );
  }
  function Address() {
    const { pathname, search } = useLocation();
    return <output>{`${pathname}${search}`}</output>;
  }
  const renderButtons = () =>
    renderSignedIn(
      <MemoryRouter initialEntries={['/p/example/']}>
        <Buttons />
        <Address />
      </MemoryRouter>
    );
  const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
  const address = () => screen.getByRole('status').textContent;

  it('hands off a panel request by room ID even when navigating by a canonical alias', () => {
    const store = createStore();
    const aliasedRoom = { roomId: ROOM, getCanonicalAlias: () => '#lobby:example.org' };
    const aliasedClient = {
      getRoom: (id: string) => (id === ROOM ? aliasedRoom : null),
      getRooms: () => [aliasedRoom],
    } as unknown as MatrixClient;
    const { result } = renderHook(() => ({ ...useRoomNavigate(), location: useLocation() }), {
      wrapper: ({ children }) => (
        <StoreProvider store={store}>
          <MatrixClientProvider value={aliasedClient}>
            <MemoryRouter initialEntries={['/p/example']}>{children}</MemoryRouter>
          </MatrixClientProvider>
        </StoreProvider>
      ),
    });
    const sidePanel = { pluginId: 'example', panelId: 'notes', request: { note: 2 } };
    act(() => result.current.navigateRoom(ROOM, { sidePanel }));
    expect(result.current.location.pathname).toBe('/home/%23lobby%3Aexample.org');
    expect(store.get(pendingPluginPanelAtom)).toEqual({
      roomId: ROOM,
      id: 'example/notes',
      request: { note: 2 },
    });
    act(() =>
      result.current.navigateRoomThread(ROOM, THREAD, {
        sidePanel: { ...sidePanel, request: THREAD },
      })
    );
    expect(result.current.location.search).toBe('?threadId=%24root%3Aexample.org');
    expect(store.get(pendingPluginPanelAtom)).toEqual({
      roomId: ROOM,
      threadId: THREAD,
      id: 'example/notes',
      request: THREAD,
    });
    act(() => result.current.navigateRoom(ROOM, { sidePanel: { ...sidePanel, panelId: '' } }));
    expect(store.get(pendingPluginPanelAtom)).toBeUndefined();
    act(() => result.current.navigateRoom(ROOM, { sidePanel }));
    act(() => result.current.navigateRoomThread(ROOM, THREAD));
    expect(store.get(pendingPluginPanelAtom)).toBeUndefined();
  });

  it('opens a room, and a thread in it', () => {
    renderButtons();
    click('Room');
    expect(address()).toBe('/home/!lobby%3Aexample.org');
    click('Thread');
    expect(address()).toBe('/home/!lobby%3Aexample.org?threadId=%24root%3Aexample.org');
  });

  it("opens the room at an event and the thread at a reply, at the app's own addresses", () => {
    renderButtons();
    click('Room at the root');
    expect(address()).toBe('/home/!lobby%3Aexample.org/%24root%3Aexample.org');
    click('Thread at the reply');
    expect(address()).toBe(
      '/home/!lobby%3Aexample.org/%24reply%3Aexample.org?threadId=%24root%3Aexample.org'
    );
  });

  it('opens the room or the thread itself, as a new page, as a callback that gets more arguments', () => {
    window.history.replaceState(null, '', '/p/example/');
    renderSignedIn(
      <BrowserRouter>
        <Buttons />
        <Address />
      </BrowserRouter>
    );
    for (const [from, pick, opened] of [
      ['Thread', 'Pick the second', '/home/!lobby%3Aexample.org'],
      ['Thread', 'Pick by name', '/home/!lobby%3Aexample.org'],
      ['Thread', 'Pick by click', '/home/!lobby%3Aexample.org'],
      ['Room', 'Pick the thread', '/home/!lobby%3Aexample.org?threadId=%24root%3Aexample.org'],
    ] as const) {
      click(from);
      const entries = window.history.length;
      click(pick);
      expect(address()).toBe(opened);
      expect(window.history.length).toBe(entries + 1);
    }
  });

  for (const [name, Router, start] of [
    ['browser', BrowserRouter, '/p/example/'],
    ['hash', HashRouter, '/#/p/example/'],
  ] as const) {
    it(`replaces the page it leaves with the ${name} router, and adds one without replace`, () => {
      window.history.replaceState(null, '', start);
      renderSignedIn(
        <Router>
          <Buttons />
          <Address />
        </Router>
      );
      const entries = window.history.length;
      click('Room in place');
      expect(address()).toBe('/home/!lobby%3Aexample.org');
      click('Thread in place');
      expect(address()).toBe('/home/!lobby%3Aexample.org?threadId=%24root%3Aexample.org');
      expect(window.history.length).toBe(entries);
      click('Room');
      expect(window.history.length).toBe(entries + 1);
    });
  }
});

describe('thread status hooks', () => {
  afterEach(() => vi.useRealTimers());

  it('tracks the index, keeps read replies eligible for Quiet, and wakes an expired snooze', () => {
    vi.useFakeTimers();
    const store = createStore();
    const userId = '@ada:example.org';
    const account = createClient({ baseUrl: 'https://example.org', userId });
    const room = new Room(ROOM, account, userId);
    account.store.storeRoom(room);
    const wrapper = ({ children }: { children: ReactNode }) => (
      <MatrixClientProvider value={account}>
        <StoreProvider store={store}>{children}</StoreProvider>
      </MatrixClientProvider>
    );
    const ts = Date.now() - QUIET_AFTER_MS - 1;
    const snoozedUntilTs = Date.now() + 500;
    const entry = buildCrossRoomThreadIndexEntry({
      room,
      threadRootId: THREAD,
      threadRootEvent: new MatrixEvent({
        type: 'm.room.message',
        room_id: ROOM,
        event_id: THREAD,
        origin_server_ts: ts,
        sender: userId,
        content: { msgtype: 'm.text', body: 'Start here' },
      }),
    });
    if (!entry) throw new Error('Expected an indexed thread');
    const cases: [string, Partial<ThreadStatusSnapshot>][] = [
      ['working', { hasBackgroundJob: true, replyCount: 2, snoozedUntilTs }],
      ['needsYou', {}],
      ['later', { snoozedUntilTs }],
      ['done', { isResolved: true, isStreaming: true }],
      ['idle', { replyCount: 2 }],
    ];
    const threads = [
      ...cases.map(([state]) => ({ roomId: ROOM, threadId: `$${state}` })),
      { roomId: '!other:example.org', threadId: '$working' },
    ];
    const { result } = renderHook(
      () => ({
        single: useThreadStatus(ROOM, '$working'),
        snoozed: useThreadStatus(ROOM, '$later'),
        batch: useThreadStatuses(threads),
      }),
      { wrapper }
    );
    expect(result.current.batch).toEqual(threads.map(() => undefined));
    expect(result.current.single).toBeUndefined();

    const entries = new Map(
      cases.map(([state, status]) => {
        const threadRootId = `$${state}`;
        const key = getCrossRoomThreadIndexKey(ROOM, threadRootId);
        const working = state === 'working';
        return [
          key,
          {
            ...entry,
            key,
            threadRootId,
            lastActivityTs: working ? 0 : ts + 1,
            rootPreviewText: ' Start here ',
            isUnread: state === 'needsYou', // Even when the record itself is read, this is not Quiet.
            isResolved: status.isResolved ?? false,
            snoozedUntilTs: status.snoozedUntilTs,
            hasAttention: working,
            threadRecord: {
              ...entry.threadRecord,
              threadRootId,
              status: {
                ...entry.threadRecord.status,
                ...status,
                lastActivityTs: ts,
                isUnread: false,
              },
              presentation: {
                ...entry.threadRecord.presentation,
                latestReplyPreviewText: working ? '  Running  ' : '  ',
                lastSenderDisplayName: 'Ada',
              },
            },
          },
        ] as const;
      })
    );
    act(() =>
      store.set(crossRoomThreadIndexAtom, { ...emptyCrossRoomThreadIndexSnapshot(), entries })
    );
    const { single, batch } = result.current;
    expect(batch.map((status) => status?.state)).toEqual([
      ...cases.map(([state]) => state),
      undefined,
    ]);
    expect(single).toEqual(batch[0]);
    expect(single).toEqual({
      state: 'working',
      isActive: true,
      isUnread: false,
      isResolved: false,
      hasAttention: true,
      lastActivityTs: ts,
      preview: 'Running',
      replyCount: 2,
      lastSenderDisplayName: 'Ada',
    });
    expect(batch[1]).toMatchObject({
      isUnread: true,
      lastActivityTs: ts + 1,
      preview: 'Start here',
    });
    expect(batch[3]).toMatchObject({ isActive: true, isResolved: true });
    expect(batch[4]).toMatchObject({ state: 'idle', replyCount: 2 });
    expect(result.current.snoozed?.state).toBe('later');

    act(() => {
      vi.advanceTimersByTime(500);
    });
    expect(result.current.snoozed?.state).toBe('needsYou');
    expect(result.current.batch[2]).toEqual(result.current.snoozed);
  });
});

describe('useOpenUserProfile, useShownUserProfile, useCloseUserProfile and UserProfileCard', () => {
  const ME = '@ada:example.org';
  const BOB = '@bob:example.org';
  const CAROL = '@carol:example.org';
  // The rectangle of what a plugin's user clicked, as `getBoundingClientRect()` gives it.
  const ANCHOR = { x: 100, y: 200, width: 50, height: 20 };

  beforeEach(() => {
    // The card asks the homeserver for the person's profile; the stub keeps that off the network.
    vi.stubGlobal('fetch', async () => new Response('{}', { status: 404 }));
    // jsdom lays nothing out; the card places itself in a window of 1024 by 768.
    vi.spyOn(document.documentElement, 'clientWidth', 'get').mockReturnValue(1024);
    vi.spyOn(document.documentElement, 'clientHeight', 'get').mockReturnValue(768);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  /** A client signed in as Ada, who moderates the room she shares with Bob and Carol. */
  const signedIn = () => {
    const account = createClient({ baseUrl: 'https://example.org', userId: ME });
    const room = new Room(ROOM, account, ME);
    room.currentState.setStateEvents([
      ...[
        [ME, 'Ada'],
        [BOB, 'Bob Builder'],
        [CAROL, 'Carol'],
      ].map(
        ([member, displayname]) =>
          new MatrixEvent({
            type: 'm.room.member',
            room_id: ROOM,
            sender: member,
            state_key: member,
            content: { membership: KnownMembership.Join, displayname },
          })
      ),
      new MatrixEvent({
        type: 'm.room.power_levels',
        room_id: ROOM,
        sender: ME,
        state_key: '',
        content: { users: { [ME]: 100 } },
      }),
    ]);
    account.store.storeRoom(room);
    return { account, room };
  };

  /** A plugin's buttons that open Bob's card in the room `roomId`, below or on the left. */
  function BobButtons({ roomId }: { roomId: string }) {
    const openUserProfile = useOpenUserProfile();
    return (
      <>
        <button type="button" onClick={() => openUserProfile(roomId, BOB, ANCHOR)}>
          Bob
        </button>
        <button type="button" onClick={() => openUserProfile(roomId, BOB, ANCHOR, 'Left')}>
          Bob on the left
        </button>
      </>
    );
  }

  /** `ui` in the app, signed in to `account`, with the app's floating profile card. */
  const inApp = (account: MatrixClient, ui: ReactNode) => (
    <StoreProvider>
      <MatrixClientProvider value={account}>
        <MemoryRouter>
          {ui}
          <UserRoomProfileRenderer />
        </MemoryRouter>
      </MatrixClientProvider>
    </StoreProvider>
  );
  const renderInApp = (account: MatrixClient, ui: ReactNode) => render(inApp(account, ui));

  it("opens the app's floating card of the person in the room at the anchor, which Escape closes", () => {
    const { account } = signedIn();
    renderInApp(account, <BobButtons roomId={ROOM} />);
    expect(screen.queryByRole('dialog')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Bob' }));
    const card = screen.getByRole('dialog', { name: BOB });
    expect(card.querySelector('h2')?.textContent).toBe('Bob Builder');
    expect(card.textContent).toContain(BOB);
    // Under the anchor, lined up with its start, as a mention pill's card opens.
    expect(popOutPx(card.parentElement?.style.top)).toBe('228px');
    expect(popOutPx(card.parentElement?.style.left)).toBe('100px');

    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();

    // On the side it is given: its end 8 pixels before the anchor's start (x100 - 8 = 92px).
    fireEvent.click(screen.getByRole('button', { name: 'Bob on the left' }));
    expect(popOutPx(screen.getByRole('dialog', { name: BOB }).parentElement?.style.left)).toBe(
      '92px'
    );
  });

  it('names the floating card that is open, and closes it', () => {
    const { account } = signedIn();
    let shown: ReturnType<typeof useShownUserProfile>;
    let close = (): void => undefined;
    function Probe() {
      shown = useShownUserProfile();
      close = useCloseUserProfile();
      return null;
    }
    renderInApp(
      account,
      <>
        <BobButtons roomId={ROOM} />
        <Probe />
      </>
    );
    expect(shown).toBeUndefined();

    fireEvent.click(screen.getByRole('button', { name: 'Bob' }));
    expect(shown).toEqual({ roomId: ROOM, userId: BOB });
    // Opened again for the same person elsewhere, it is the same card.
    const first = shown;
    fireEvent.click(screen.getByRole('button', { name: 'Bob on the left' }));
    expect(shown).toBe(first);

    act(() => close());
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(shown).toBeUndefined();
  });

  it('opens nothing for a room the client does not have, also once the room arrives', () => {
    const { account } = signedIn();
    const LATER = '!later:example.org';
    const ui = <BobButtons roomId={LATER} />;
    const view = renderInApp(account, ui);
    fireEvent.click(screen.getByRole('button', { name: 'Bob' }));
    expect(screen.queryByRole('dialog')).toBeNull();

    // Sync brings the room, and the app renders again: the click long past opens nothing then.
    account.store.storeRoom(new Room(LATER, account, ME));
    view.rerender(inApp(account, ui));
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it("shows the person's card inline, without the floating frame", () => {
    const { account, room } = signedIn();
    renderInApp(account, <UserProfileCard room={room} userId={ME} onDone={() => undefined} />);
    expect(screen.getByRole('heading', { name: 'Ada' })).toBeTruthy();
    expect(screen.getByText(ME)).toBeTruthy();
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('starts afresh for another person, so a ban begun for one never goes to the next', () => {
    const { account, room } = signedIn();
    const card = (userId: string) => (
      <UserProfileCard room={room} userId={userId} onDone={() => undefined} />
    );
    const view = renderInApp(account, card(BOB));
    fireEvent.click(screen.getByRole('button', { name: 'Ban' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'Reason (Optional)' }), {
      target: { value: 'Spam' },
    });

    view.rerender(inApp(account, card(CAROL)));
    expect(screen.getByRole('heading', { name: 'Carol' })).toBeTruthy();
    expect(screen.queryByRole('textbox', { name: 'Reason (Optional)' })).toBeNull();
  });
});

describe('useParentRooms, getParentRooms and offersSubRooms', () => {
  const ME = '@ada:example.org';
  const GARDEN = '!garden:example.org';
  const ESTATE = '!estate:example.org';
  const IDEAS = '!ideas:example.org';
  const WITH_BOB = '!with-bob:example.org';
  const VIA = { via: ['example.org'] };

  const stateEvent = (roomId: string, type: string, stateKey: string, content: object) =>
    new MatrixEvent({
      type,
      state_key: stateKey,
      sender: ME,
      room_id: roomId,
      event_id: `$${roomId}-${type}-${stateKey}-${JSON.stringify(content)}`,
      content,
    });

  /**
   * Ada's client, in which the chat room Garden and the space Estate both list Ideas, which names
   * Garden as its parent, and her direct chat with Bob; the rooms' events reach the client as
   * sync's do.
   */
  const signedIn = () => {
    const account = createClient({ baseUrl: 'https://example.org', userId: ME });
    const joined = (roomId: string, state: MatrixEvent[]) => {
      const room = new Room(roomId, account, ME);
      room.currentState.setStateEvents(state);
      room.updateMyMembership(KnownMembership.Join);
      account.reEmitter.reEmit(room, [RoomStateEvent.Events]);
      account.store.storeRoom(room);
      return room;
    };
    const garden = joined(GARDEN, [stateEvent(GARDEN, 'm.space.child', IDEAS, VIA)]);
    const estate = joined(ESTATE, [
      stateEvent(ESTATE, 'm.room.create', '', { type: 'm.space' }),
      stateEvent(ESTATE, 'm.space.child', IDEAS, VIA),
    ]);
    const ideas = joined(IDEAS, [
      stateEvent(IDEAS, 'm.space.parent', GARDEN, { canonical: true, ...VIA }),
    ]);
    const withBob = joined(WITH_BOB, []);
    account.store.storeAccountDataEvents([
      new MatrixEvent({ type: 'm.direct', content: { '@bob:example.org': [WITH_BOB] } }),
    ]);
    return { account, garden, estate, ideas, withBob };
  };

  /** The app's own map of parents and list of direct chats for `account`, as the app keeps them. */
  function AppState({ account }: { account: MatrixClient }) {
    useBindRoomToParentsAtom(account);
    useBindMDirectAtom(account);
    return null;
  }
  /** A plugin's list of the rooms `room` is a sub-room of. */
  function Parents({ room }: { room: Room }) {
    return (
      <output>
        {useParentRooms(room)
          .map(({ roomId }) => roomId)
          .join(' ')}
      </output>
    );
  }
  const renderParents = (account: MatrixClient, room: Room) =>
    render(
      <>
        <AppState account={account} />
        <Parents room={room} />
      </>
    );
  const shown = () => screen.getByRole('status').textContent;
  const readOnce = (room: Room) => getParentRooms(room).map(({ roomId }) => roomId);

  it('lists the chat room a room is a sub-room of, not the space that lists it too', () => {
    const { account, ideas } = signedIn();
    renderParents(account, ideas);
    expect(shown()).toBe(GARDEN);
    expect(readOnce(ideas)).toEqual([GARDEN]);
  });

  it('leaves out a parent the client does not have', () => {
    const { account, ideas } = signedIn();
    renderParents(account, ideas);
    act(() =>
      getDefaultStore().set(roomToParentsAtom, {
        type: 'PUT',
        parent: '!gone:example.org',
        children: [IDEAS],
        chatRoom: true,
      })
    );
    expect(shown()).toBe(GARDEN);
    expect(readOnce(ideas)).toEqual([GARDEN]);
  });

  it('renders again when the parent takes the room off its list, and when it lists it again', () => {
    const { account, garden, ideas } = signedIn();
    renderParents(account, ideas);
    expect(shown()).toBe(GARDEN);

    act(() => {
      garden.currentState.setStateEvents([stateEvent(GARDEN, 'm.space.child', IDEAS, {})]);
    });
    expect(shown()).toBe('');
    expect(readOnce(ideas)).toEqual([]);

    act(() => {
      garden.currentState.setStateEvents([stateEvent(GARDEN, 'm.space.child', IDEAS, VIA)]);
    });
    expect(shown()).toBe(GARDEN);
    expect(readOnce(ideas)).toEqual([GARDEN]);
  });

  it('offers sub-rooms in a chat room, not in a space or a direct chat', () => {
    const { account, garden, estate, ideas, withBob } = signedIn();
    render(<AppState account={account} />);
    expect(offersSubRooms(garden)).toBe(true);
    expect(offersSubRooms(ideas)).toBe(true);
    expect(offersSubRooms(estate)).toBe(false);
    expect(offersSubRooms(withBob)).toBe(false);
  });
});

// In a room's page, src/app/room/Room.panelBesideThread.test.tsx reads it through the room.
describe('useShownThread', () => {
  it("is undefined outside a room's page", () => {
    expect(renderHook(() => useShownThread()).result.current).toBeUndefined();
  });
});

describe('SDK thread titles and resolution', () => {
  const userId = '@ada:example.org';
  const makeRoom = () => {
    const mx = createClient({ baseUrl: 'https://example.org', userId });
    return { mx, room: new Room(ROOM, mx, userId) };
  };
  const state = (type: string, state_key: string, content: object) =>
    new MatrixEvent({ type, state_key, content, room_id: ROOM, sender: userId });

  afterEach(resetPendingThreadTagsForTests);

  it('names a thread by its root preview, with member display names', async () => {
    const { mx, room } = makeRoom();
    room.currentState.setStateEvents([
      state('m.room.member', userId, { displayname: 'Ada', membership: KnownMembership.Join }),
    ]);
    await room.addLiveEvents(
      [
        new MatrixEvent({
          event_id: THREAD,
          room_id: ROOM,
          sender: userId,
          type: 'm.room.message',
          content: { msgtype: 'm.text', body: 'Review with @ada:example.org' },
        }),
      ],
      { addToState: false }
    );
    const { result } = renderHook(() => useThreadTitle(room, THREAD), {
      wrapper: ({ children }) => <MatrixClientProvider value={mx}>{children}</MatrixClientProvider>,
    });
    expect(result.current).toBe('Review with Ada');
  });

  it('picks up a saved summary without loading the thread or its replies', async ({
    onTestFinished,
  }) => {
    const { mx, room } = makeRoom();
    const { sessionId } = putSession({
      baseUrl: mx.getHomeserverUrl(),
      userId,
      deviceId: 'test-device',
      accessToken: 'test-token',
    });
    onTestFinished(() => {
      clearThreadSummarySharedState(sessionId);
      removeSession(sessionId);
    });
    await saveCachedThreadSummary(sessionId, ROOM, THREAD, { summaryText: 'Review plan' });
    const { result } = renderHook(() => useThreadTitle(room, THREAD), {
      wrapper: ({ children }) => <MatrixClientProvider value={mx}>{children}</MatrixClientProvider>,
    });
    await waitFor(() => expect(result.current).toBe('Review plan'));
  });

  it('reads live tags and optimistic changes together, with pinning taking precedence', async () => {
    const { mx, room } = makeRoom();
    const metadata = { set_by: userId, set_at: '2026-01-02T00:00:00Z' };
    const tag = (thread: string, content: object) =>
      state(MINDROOM_THREAD_TAGS_EVENT, buildPerTagStateKey(thread, RESOLVED_TAG), content);
    room.currentState.setStateEvents([
      state('m.room.create', '', { room_version: '11' }),
      state('m.room.power_levels', '', { users: { [userId]: 100 } }),
      state('m.room.pinned_events', '', { pinned: ['$pinned'] }),
      state(MINDROOM_THREAD_TAGS_EVENT, THREAD, { tags: { resolved: metadata } }),
      tag('$done', metadata),
      tag('$pinned', metadata),
    ]);
    expect(getResolvedThreadIds(room)).toEqual(new Set([THREAD, '$done']));

    setPendingThreadTag(ROOM, '$new', RESOLVED_TAG, metadata);
    setPendingThreadTag(ROOM, THREAD, RESOLVED_TAG, null);
    expect(getResolvedThreadIds(room)).toEqual(new Set(['$done', '$new']));

    vi.spyOn(mx, 'getStateEvent')
      .mockResolvedValueOnce({ pinned: ['$pinned'] })
      .mockResolvedValue({ pinned: ['$pinned', '$new'] });
    vi.spyOn(mx, 'sendStateEvent').mockResolvedValue({ event_id: '$pin' });
    const pin = setRoomEventPinned(mx, room, '$new', true);
    expect(getResolvedThreadIds(room)).toEqual(new Set(['$done']));
    await pin;
    expect(getResolvedThreadIds(room)).toEqual(new Set(['$done']));
  });
});
