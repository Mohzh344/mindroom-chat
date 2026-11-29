// @vitest-environment jsdom
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { act, cleanup, render, screen } from '@testing-library/react';
import { createStore, Provider } from 'jotai';
import type { MatrixClient } from 'matrix-js-sdk';
import {
  createMemoryRouter,
  createRoutesFromElements,
  Outlet,
  Route,
  RouterProvider,
  type NavigateOptions,
} from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { usePanePaused } from '../lib/hooks/usePaneCollapsed';
import { ScreenSize, ScreenSizeProvider } from '../lib/hooks/useScreenSize';
import { MatrixClientProvider } from '../matrix/hooks/useMatrixClient';
import { phoneNavSectionRootAtom } from '../navigation/phoneNavDrawer';
import {
  createLiveBackSwipeScene,
  isLiveHandoffActive,
  isLiveSlideActive,
  PHONE_STAGE,
  skipActiveLiveSlide,
} from '../navigation/phonePageSlide';
import { SPACE_PATH, SPACE_ROOM_PATH } from '../routes/paths';
import {
  withRoomThreadExitTargetState,
  type RoomThreadExitTarget,
} from '../routes/roomNavigateState';
import { useSpaceUnderLayer } from '../spaces/spaceUnderLayerContext';
import { AllThreadsHeader } from '../threads/all/AllThreadsHeader';
import { useIsAllThreadsPassive } from '../threads/all/allThreadsPassiveContext';
import { useAllThreadsUnderLayer } from '../threads/all/allThreadsUnderLayerContext';
import { ALL_THREADS_SCOPE } from '../threads/all/roomCatalog';
import { PageMain } from '../ui/page/Page';
import { AllThreadsStage } from './AllThreadsStage';
import { SectionIndex, SectionPage } from './clientPages';
import { SpaceSectionPage } from './SpaceSectionPage';

const ROOM = '!room:example.org';
const SPACE = '!space:example.org';
const roomSegment = encodeURIComponent(ROOM);
const spaceRoom = `/${encodeURIComponent(SPACE)}/${roomSegment}/`;
const homeRoom = `/home/${roomSegment}/`;
const directRoom = `/direct/${roomSegment}/`;
const thread = (roomPath: string) => `${roomPath}?threadId=%24first`;
const origin = (kind: 'home' | 'threads', overrides?: Partial<RoomThreadExitTarget>) =>
  withRoomThreadExitTargetState(undefined, {
    roomId: ROOM,
    threadId: '$first',
    returnToOrigin: true,
    exitPath: `/${kind}/`,
    sessionId: 'test-session',
    ...overrides,
  });

vi.mock('../matrix/session/useSessionStore', () => ({
  useActiveSession: () => ({ sessionId: 'test-session' }),
}));
vi.mock('../matrix/hooks/useSpace', () => ({ useSpace: () => ({ roomId: SPACE }) }));
vi.mock('../routes/useNavToActivePathMapper', () => ({ useNavToActivePathMapper: vi.fn() }));
vi.mock('../sidebar/ResizablePageNav', () => ({ CollapsiblePageNav: OutletPassthrough }));
vi.mock('../sidebar/space/Space', () => ({ Space: () => null }));
vi.mock('../spaces/threads/SpaceThreadsPage', () => ({ SpaceThreadsPage: () => null }));
vi.mock('../threads/all/SpaceSwitcher', () => ({ SpaceSwitcher: () => null }));
vi.mock('react-i18next', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  useTranslation: () => ({ t: (key: string) => (key.endsWith('.back') ? 'Back' : key) }),
}));

function OutletPassthrough({ children }: { children: ReactNode }) {
  return children;
}

const mx = { getRoom: () => undefined } as unknown as MatrixClient;
const probe = {
  under: null as ReturnType<typeof useAllThreadsUnderLayer>,
  space: null as ReturnType<typeof useSpaceUnderLayer>,
  mounts: 0,
  activePolls: 0,
  hideWithMarker: [] as boolean[],
};

function Overview({ kind }: { kind: 'home' | 'threads' }) {
  const passive = useIsAllThreadsPassive();
  const paused = usePanePaused();
  const ref = useRef<HTMLDivElement>(null);
  const [instance] = useState(() => ++probe.mounts);
  useEffect(() => {
    if (!paused) probe.activePolls += 1;
  }, [paused]);
  useLayoutEffect(() => {
    const node = ref.current;
    return () => {
      probe.hideWithMarker.push(Boolean(node?.closest('[data-swipe-under-thread]')));
    };
  }, []);
  return (
    <div ref={ref} data-testid={kind} data-instance={instance} data-passive={String(passive)}>
      <AllThreadsHeader scope={ALL_THREADS_SCOPE} showBackToHome={kind === 'threads'} />
      <input aria-label="Find a thread" />
    </div>
  );
}

function Thread() {
  probe.under = useAllThreadsUnderLayer();
  probe.space = useSpaceUnderLayer();
  return <p data-testid="thread">Thread</p>;
}

function mountStage(
  entry: string | { pathname: string; search: string; state: unknown },
  initialSize = ScreenSize.Mobile
) {
  const store = createStore();
  let changeWaiting: (waiting: boolean) => void;
  function Outer() {
    const [waiting, setWaiting] = useState(false);
    changeWaiting = setWaiting;
    return (
      <AllThreadsStage
        page={waiting ? null : <Outlet />}
        threads={<Overview kind="threads" />}
        home={<Overview kind="home" />}
        waitingForAlias={waiting}
      />
    );
  }
  const router = createMemoryRouter(
    createRoutesFromElements(
      <Route element={<Outer />}>
        <Route path="/threads" element={<PageMain>Unstaged threads</PageMain>} />
        <Route path="/home" element={<SectionPage navId="home" nav={<nav>Home list</nav>} />}>
          <Route index element={<SectionIndex page={<p>Unstaged home</p>} />} />
          <Route path=":room" element={<Thread />} />
          <Route path="search" element={<p>Search</p>} />
        </Route>
        <Route
          path="/direct/:room"
          element={
            <PageMain>
              <Thread />
            </PageMain>
          }
        />
        <Route path={SPACE_PATH} element={<SpaceSectionPage />}>
          <Route path={SPACE_ROOM_PATH} element={<Thread />} />
          <Route path="search" element={<p>Search</p>} />
          <Route path="lobby" element={<p>Lobby</p>} />
          <Route path="threads" element={<p>Space Threads</p>} />
        </Route>
        <Route path="/p/:plugin" element={<PageMain>Plugin</PageMain>} />
      </Route>
    ),
    { initialEntries: [entry] }
  );
  const tree = (size: ScreenSize) => (
    <Provider store={store}>
      <MatrixClientProvider value={mx}>
        <ScreenSizeProvider value={size}>
          <div {...(size === ScreenSize.Mobile ? { [PHONE_STAGE]: '' } : {})}>
            <RouterProvider router={router} />
          </div>
        </ScreenSizeProvider>
      </MatrixClientProvider>
    </Provider>
  );
  const { rerender } = render(tree(initialSize));
  const navigate = (to: string, options?: NavigateOptions) =>
    act(async () => {
      await router.navigate(to, options);
    });
  const step = (delta: number) =>
    act(async () => {
      await router.navigate(delta);
    });
  return {
    router,
    store,
    navigate,
    step,
    resize: (size: ScreenSize) => rerender(tree(size)),
    waitForAlias: (value: boolean) => act(() => changeWaiting(value)),
  };
}

const main = () => {
  const element = screen.getByRole('main');
  expect(document.querySelectorAll('#main-content')).toHaveLength(1);
  expect(element.tagName).toBe('MAIN');
  expect(element.id).toBe('main-content');
  return element;
};

beforeEach(() => {
  Object.assign(probe, { mounts: 0, activePolls: 0, hideWithMarker: [], under: null, space: null });
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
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
});
afterEach(() => {
  act(() => skipActiveLiveSlide(false));
  cleanup();
  vi.restoreAllMocks();
});

it('preserves active overview instances across rotation and switches between the two overviews cleanly', async () => {
  const { navigate, resize } = mountStage('/threads', ScreenSize.Desktop);
  const threads = screen.getByTestId('threads');
  expect(main()).toContain(threads);
  resize(ScreenSize.Mobile);
  expect(screen.getByTestId('threads')).toBe(threads);
  resize(ScreenSize.Desktop);
  expect(screen.getByTestId('threads')).toBe(threads);

  await navigate('/home');
  const home = screen.getByTestId('home');
  const nav = screen.getByRole('navigation');
  expect(threads.isConnected).toBe(false);
  expect(main()).toContain(home);
  expect(probe.mounts).toBe(2);
  resize(ScreenSize.Mobile);
  expect(screen.getByTestId('home')).toBe(home);
  resize(ScreenSize.Desktop);
  expect(screen.getByTestId('home')).toBe(home);
  await navigate(thread(homeRoom), { state: origin('home') });
  expect(main()).toContain(screen.getByTestId('thread'));
  expect(screen.getByRole('navigation')).toBe(nav);
  expect(home.isConnected).toBe(false);
});

it.each([
  ['threads', spaceRoom],
  ['threads', directRoom],
  ['threads', homeRoom],
  ['home', homeRoom],
] as const)(
  'parks /%s for %s and reveals it passively, with no remount on commit',
  async (kind, roomPath) => {
    const { navigate, step, store, router } = mountStage(`/${kind}`);
    const overview = screen.getByTestId(kind);
    const layer = overview.closest<HTMLElement>('[data-all-threads-layer]')!;
    const overviewMain = main();
    const nav = kind === 'home' ? screen.getByRole('navigation') : null;
    overview.scrollTop = 230;
    screen.getByRole('textbox', { name: 'Find a thread' }).focus();
    if (kind === 'home') expect(store.get(phoneNavSectionRootAtom)).toBe(router.state.location.key);

    await navigate(thread(roomPath), { state: origin(kind) });
    expect(isLiveSlideActive()).toBe(true);
    expect(layer.inert).toBe(true);
    expect(layer.getAttribute('aria-hidden')).toBe('true');
    expect(overview.closest('main')).toBe(overviewMain);
    expect(overviewMain.id).toBe('');
    if (nav) expect(screen.getByRole('navigation')).toBe(nav);
    expect(document.activeElement).toBe(document.body);
    expect(main()).toContain(screen.getByTestId('thread'));
    if (roomPath === spaceRoom) expect(probe.space?.hasWarmSpaceThreads()).toBe(false);
    act(() => skipActiveLiveSlide());
    expect(overview.style.display).toBe('none');
    expect(probe.mounts).toBe(1);

    const lastPoll = probe.activePolls;
    const peek = () => probe.under?.enterLiveAllThreadsPeek() ?? null;
    const begin = () =>
      createLiveBackSwipeScene({ enterLiveUnder: peek, onCommit: () => undefined });
    let scene: ReturnType<typeof begin>;
    act(() => {
      scene = begin();
    });
    expect(layer.hasAttribute('data-swipe-under-thread')).toBe(true);
    expect(overview.style.display).not.toBe('none');
    expect(overview.dataset.passive).toBe('true');
    expect(overview.scrollTop).toBe(230);
    expect(probe.activePolls).toBe(lastPoll);
    expect(overview.querySelector('[aria-label="Back"]') !== null).toBe(kind === 'threads');
    expect(main()).not.toContain(overview);
    act(() => scene!.cleanup(false));
    expect(overview.style.display).toBe('none');
    expect(probe.hideWithMarker.at(-1)).toBe(true);
    expect(layer.hasAttribute('data-swipe-under-thread')).toBe(false);

    act(() => {
      begin()?.commit();
    });
    expect(isLiveHandoffActive()).toBe(true);
    await step(-1);
    expect(isLiveHandoffActive()).toBe(false);
    expect(main()).toBe(overviewMain);
    expect(screen.getByTestId(kind)).toBe(overview);
    expect(overview.scrollTop).toBe(230);
    expect(layer.inert).toBe(false);
    expect(layer.hasAttribute('aria-hidden')).toBe(false);
    if (nav) expect(screen.getByRole('navigation')).toBe(nav);
    if (kind === 'home') expect(store.get(phoneNavSectionRootAtom)).toBe(router.state.location.key);

    await step(1);
    expect(overview.isConnected).toBe(true);
    expect(overview.style.display).toBe('none');
    expect(isLiveSlideActive()).toBe(false);
  }
);

it('defers an alias entry slide and survives alias and local-echo replacement, but not desktop parking', async () => {
  const { navigate, waitForAlias, resize } = mountStage('/threads/');
  const overview = screen.getByTestId('threads');
  waitForAlias(true);
  const alias = `/home/${encodeURIComponent('#workshop:example.org')}/?threadId=~draft`;
  const state = origin('threads', { threadId: '~draft' });
  await navigate(alias, { state });
  expect(isLiveSlideActive()).toBe(false);
  expect(overview.isConnected).toBe(true);
  expect(overview.style.display).toBe('none');
  await navigate(`${homeRoom}?threadId=~draft`, { replace: true, state });
  waitForAlias(false);
  expect(isLiveSlideActive()).toBe(true);
  act(() => skipActiveLiveSlide());
  await navigate(thread(homeRoom), { replace: true, state: origin('threads') });
  expect(overview.isConnected).toBe(true);
  const threadView = screen.getByTestId('thread');
  resize(ScreenSize.Desktop);
  expect(main()).toContain(threadView);
  expect(overview.isConnected).toBe(false);
  resize(ScreenSize.Mobile);
  expect(screen.getByTestId('thread')).toBe(threadView);
  expect(probe.under?.enterLiveAllThreadsPeek()).toBeNull();
});

it.each([
  ['threads', spaceRoom],
  ['home', homeRoom],
] as const)('does not mount /%s on cold entry to %s', (kind, pathname) => {
  mountStage({ pathname, search: '?threadId=%24first', state: origin(kind) });
  expect(main()).toContain(screen.getByTestId('thread'));
  expect(probe.mounts).toBe(0);
  expect(probe.under?.enterLiveAllThreadsPeek()).toBeNull();
});

it.each([
  ['/home/search/?threadId=%24first', origin('threads')],
  [`/${encodeURIComponent(SPACE)}/threads/?threadId=%24first`, origin('threads')],
  [`/p/${roomSegment}/?threadId=%24first`, origin('threads')],
  [homeRoom, origin('threads')],
  [thread(homeRoom), origin('home')],
  [thread(homeRoom), origin('threads', { sessionId: 'other-session' })],
  [thread(homeRoom), origin('threads', { returnToOrigin: false })],
])('unparks immediately on a non-returning route: %s', async (path, state) => {
  const { navigate } = mountStage('/threads/');
  const overview = screen.getByTestId('threads');
  await navigate(thread(directRoom), { state: origin('threads') });
  act(() => skipActiveLiveSlide());
  await navigate(path, { state });
  expect(overview.isConnected).toBe(false);
  expect(isLiveSlideActive()).toBe(false);
});
