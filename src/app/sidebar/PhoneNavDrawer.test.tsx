// @vitest-environment jsdom
import { Capacitor } from '@capacitor/core';
import { Profiler, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { Provider, createStore } from 'jotai';
import { act as domAct, fireEvent, render, screen } from '@testing-library/react';
import { act, create } from 'react-test-renderer';
import {
  Link,
  MemoryRouter,
  Outlet,
  RouterProvider,
  createMemoryRouter,
  useLocation,
} from 'react-router-dom';
import type { MatrixClient } from 'matrix-js-sdk';
import { describe, expect, it, vi } from 'vitest';
import { ClientConfigProvider } from '../config/useClientConfig';
import {
  PHONE_NAV_MENU_BUTTON_ID,
  PHONE_SLIDE_OUT_MS,
  phoneNavDrawerOpenAtom,
  phoneNavSectionRootAtom,
  phonePageElementAtom,
  useMarkPhoneSectionRoot,
} from '../navigation/phoneNavDrawer';
import {
  isLiveSlideActive,
  PHONE_STAGE,
  playLiveSlide,
  skipActiveLiveSlide,
} from '../navigation/phonePageSlide';
import { finishSwipeTransitions } from '../navigation/__tests__/swipeTransitions';
import { edgeSwipeBackCountAtom, useEdgeSwipeBack } from '../navigation/useEdgeSwipeBack';
import { ScreenSize, ScreenSizeProvider } from '../lib/hooks/useScreenSize';
import { MatrixClientProvider } from '../matrix/hooks/useMatrixClient';
import { useHistoryStackRecorder } from '../routes/historyStack';
import { clearNavToActivePathStore, makeNavToActivePathAtom } from '../routes/navToActivePath';
import { NavToActivePathProvider } from '../routes/useNavToActivePath';
import { useNavToActivePathMapper } from '../routes/useNavToActivePathMapper';
import { AllThreadsHeader } from '../threads/all/AllThreadsHeader';
import { ALL_THREADS_SCOPE } from '../threads/all/roomCatalog';
import { PhoneBackButton } from '../ui/page/PhoneBackButton';
import { NoticeSlot, drawerNoticeSlotAtom, pageNoticeSlotAtom } from '../ui/noticeSlots';
import { MobileFriendlyPageNav } from './MobileFriendly';
import { PhoneNavDrawer } from './PhoneNavDrawer';
import { PHONE_NAV_DRAWER_ID } from './PhoneTopBar';
import { HomeTab } from './rail/HomeTab';
import { followRouterSignalsInNode } from '../../test/utils/nodeSignalRequests';

// Partly: the app's i18n setup, which the plugin registry loads, takes the rest of the module.
vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-i18next')>()),
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('./PhoneNavDrawer.css', () => ({
  SheetSlot: 'sheet-slot',
  Scrim: 'scrim',
  Panel: 'panel',
  ListColumn: 'list-column',
  Slot: 'slot',
}));

// The data router builds a Request per navigation; under jsdom its signal needs this.
followRouterSignalsInNode();

/** A finger dragged 112 px to the right, then lifted. */
const swipeRight = (startX = 8) => {
  const touch = (type: string, touches: { clientX: number; clientY: number }[]) =>
    document.body.dispatchEvent(
      Object.assign(new Event(type, { bubbles: true, cancelable: true }), { touches })
    );
  act(() => {
    touch('touchstart', [{ clientX: startX, clientY: 300 }]);
    touch('touchmove', [{ clientX: startX + 112, clientY: 304 }]);
    touch('touchend', []);
  });
};

/** A thread on the page, whose swipe from the left edge goes back. */
function ThreadWithBackSwipe({ onBack }: { onBack: () => void }) {
  useEdgeSwipeBack(onBack);
  return null;
}

const renderPhoneDrawerRoute = (store: ReturnType<typeof createStore>, children: ReactNode) => {
  const client = {
    getAccountData: () => undefined,
    on: vi.fn(),
    off: vi.fn(),
  } as unknown as MatrixClient;
  return render(
    <Provider store={store}>
      <MatrixClientProvider value={client}>
        <ScreenSizeProvider value={ScreenSize.Mobile}>{children}</ScreenSizeProvider>
      </MatrixClientProvider>
    </Provider>
  );
};

function HomeSectionRoot() {
  useMarkPhoneSectionRoot();
  return null;
}

describe('PhoneNavDrawer', () => {
  it('puts the drawer away when it unmounts, as a phone turned sideways does', () => {
    const store = createStore();
    const router = createMemoryRouter([{ path: '*', element: <PhoneNavDrawer nav={null} /> }], {
      initialEntries: ['/home/!room:example.org/'],
    });
    let renderer: ReturnType<typeof create> | undefined;
    act(() => {
      renderer = create(
        <Provider store={store}>
          <RouterProvider router={router} />
        </Provider>
      );
    });
    act(() => store.set(phoneNavDrawerOpenAtom, true));
    act(() => renderer?.unmount());
    expect(store.get(phoneNavDrawerOpenAtom)).toBe(false);
  });

  it('offers a notice place of its own from when it comes out until it has slid away', () => {
    vi.useFakeTimers();
    const store = createStore();
    let renderer: ReturnType<typeof create> | undefined;
    act(() => {
      renderer = create(
        <Provider store={store}>
          <MemoryRouter initialEntries={['/home/!room:example.org/']}>
            <PhoneNavDrawer nav={null} />
          </MemoryRouter>
        </Provider>
      );
    });
    const places = () => renderer?.root.findAllByType(NoticeSlot).map((slot) => slot.props.place);
    expect(places()).toEqual([]);
    act(() => store.set(phoneNavDrawerOpenAtom, true));
    expect(places()).toEqual(['drawer']);
    // Put away, it keeps the place while it slides: a notice there does not jump to the page.
    act(() => store.set(phoneNavDrawerOpenAtom, false));
    expect(places()).toEqual(['drawer']);
    act(() => {
      vi.advanceTimersByTime(PHONE_SLIDE_OUT_MS);
    });
    expect(places()).toEqual([]);
    act(() => renderer?.unmount());
    vi.useRealTimers();
  });

  it('comes out over the page with no page slide, not even a moment of one', () => {
    // On the phone layout, where a navigation is marked as a page slide from its call.
    const stage = document.createElement('div');
    stage.setAttribute(PHONE_STAGE, '');
    document.body.append(stage);
    try {
      const store = createStore();
      let renderer: ReturnType<typeof create> | undefined;
      act(() => {
        renderer = create(
          <Provider store={store}>
            <MemoryRouter initialEntries={['/home/!room:example.org/']}>
              <PhoneNavDrawer nav={null} />
            </MemoryRouter>
          </Provider>
        );
      });
      swipeRight();
      expect(store.get(phoneNavDrawerOpenAtom)).toBe(true);
      // The drawer slides in on its own without activating a page slide stage.
      expect(document.querySelector('[data-swipe-thread-stage]')).toBeNull();
      act(() => renderer?.unmount());
    } finally {
      stage.remove();
    }
  });

  it('cancels an in-flight live Back slide without firing its deferred onCommit when opened mid-slide', () => {
    const stage = document.createElement('div');
    stage.setAttribute(PHONE_STAGE, '');
    const under = document.createElement('div');
    const over = document.createElement('div');
    stage.append(under, over);
    document.body.append(stage);
    vi.spyOn(stage, 'getBoundingClientRect').mockReturnValue({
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
    const pendingAnim = () =>
      ({ finished: new Promise<void>(() => undefined), cancel: vi.fn() }) as unknown as Animation;
    Object.defineProperty(over, 'animate', { configurable: true, value: pendingAnim });
    Object.defineProperty(under, 'animate', { configurable: true, value: pendingAnim });
    const onCommit = vi.fn();
    const exit = vi.fn();
    try {
      const store = createStore();
      let renderer: ReturnType<typeof create> | undefined;
      act(() => {
        renderer = create(
          <Provider store={store}>
            <MemoryRouter initialEntries={['/home/!room:example.org/']}>
              <PhoneNavDrawer nav={null} />
            </MemoryRouter>
          </Provider>
        );
      });
      playLiveSlide({ direction: 'back', stage, over, under, exit, onCommit });
      expect(isLiveSlideActive()).toBe(true);

      act(() => store.set(phoneNavDrawerOpenAtom, true));
      expect(isLiveSlideActive()).toBe(false);
      expect(onCommit).not.toHaveBeenCalled();
      expect(exit).toHaveBeenCalledWith(false);
      expect(store.get(phoneNavDrawerOpenAtom)).toBe(true);

      act(() => renderer?.unmount());
      expect(store.get(phoneNavDrawerOpenAtom)).toBe(false);
    } finally {
      skipActiveLiveSlide();
      stage.remove();
    }
  });

  it('opens on a shown section page and goes away when that page gives way on the spot', async () => {
    const store = createStore();
    const router = createMemoryRouter([{ path: '*', element: <PhoneNavDrawer nav={null} /> }], {
      initialEntries: ['/!space:example.org/!room:example.org/'],
    });
    let renderer: ReturnType<typeof create> | undefined;
    act(() => {
      renderer = create(
        <Provider store={store}>
          <RouterProvider router={router} />
        </Provider>
      );
    });
    // The room gives way on the spot to its space's own page.
    await act(async () => {
      await router.navigate('/!space:example.org/', { replace: true });
    });
    expect(router.state.historyAction).toBe('REPLACE');
    act(() => store.set(phoneNavSectionRootAtom, router.state.location.key));
    expect(store.get(phoneNavDrawerOpenAtom)).toBe(true);
    // The space was left: its join page takes the place of its own page, with no navigation.
    act(() => store.set(phoneNavSectionRootAtom, null));
    expect(store.get(phoneNavDrawerOpenAtom)).toBe(false);
    act(() => renderer?.unmount());
  });

  it('closes on Escape though a popover stays in the inert page below', () => {
    const store = createStore();
    const router = createMemoryRouter([{ path: '*', element: <PhoneNavDrawer nav={null} /> }], {
      initialEntries: ['/home/!room:example.org/'],
    });
    const page = document.createElement('div');
    page.setAttribute('inert', '');
    page.innerHTML = '<div role="dialog">Thread statistics</div>';
    document.body.append(page);
    let renderer: ReturnType<typeof create> | undefined;
    act(() => {
      renderer = create(
        <Provider store={store}>
          <RouterProvider router={router} />
        </Provider>
      );
    });
    act(() => store.set(phoneNavDrawerOpenAtom, true));
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    });
    expect(store.get(phoneNavDrawerOpenAtom)).toBe(false);
    act(() => renderer?.unmount());
    page.remove();
  });

  it('stays out through a space alias while the address turns into the space ID', async () => {
    const store = createStore();
    const router = createMemoryRouter([{ path: '*', element: <PhoneNavDrawer nav={null} /> }], {
      initialEntries: ['/!garden:example.org/'],
    });
    let renderer: ReturnType<typeof create> | undefined;
    act(() => {
      renderer = create(
        <Provider store={store}>
          <RouterProvider router={router} />
        </Provider>
      );
    });
    act(() => store.set(phoneNavSectionRootAtom, router.state.location.key));
    expect(store.get(phoneNavDrawerOpenAtom)).toBe(true);
    // A tap on another space in the rail opens its alias, which shows no page until it resolves.
    await act(async () => {
      await router.navigate('/%23fields%3Aexample.org/');
    });
    expect(store.get(phoneNavDrawerOpenAtom)).toBe(true);
    await act(async () => {
      await router.navigate('/!fields:example.org/', { replace: true });
    });
    act(() => store.set(phoneNavSectionRootAtom, router.state.location.key));
    expect(store.get(phoneNavDrawerOpenAtom)).toBe(true);
    act(() => renderer?.unmount());
  });

  it('goes away when a room picked by its alias opens over another room', async () => {
    const store = createStore();
    const router = createMemoryRouter([{ path: '*', element: <PhoneNavDrawer nav={null} /> }], {
      initialEntries: ['/home/!alder:example.org/'],
    });
    let renderer: ReturnType<typeof create> | undefined;
    act(() => {
      renderer = create(
        <Provider store={store}>
          <RouterProvider router={router} />
        </Provider>
      );
    });
    act(() => store.set(phoneNavDrawerOpenAtom, true));
    // Search opens the room by its alias, which then turns into the room ID by a replace.
    await act(async () => {
      await router.navigate('/home/%23birch%3Aexample.org/');
    });
    await act(async () => {
      await router.navigate('/home/!birch:example.org/', { replace: true });
    });
    expect(store.get(phoneNavDrawerOpenAtom)).toBe(false);
    act(() => renderer?.unmount());
  });

  it('closes the drawer at Home without reopening the room', ({ onTestFinished }) => {
    const store = createStore();
    const roomPath = '/home/!harbor:example.org/';
    const userId = '@drawer:example.org';
    const paths = makeNavToActivePathAtom(userId);
    const toggleDrawer = () => store.set(phoneNavDrawerOpenAtom, (open) => !open);
    onTestFinished(() => clearNavToActivePathStore(userId));
    function HomeShell() {
      useNavToActivePathMapper('home', true);
      const { pathname } = useLocation();
      return (
        <>
          <button id={PHONE_NAV_MENU_BUTTON_ID} type="button" onClick={toggleDrawer}>
            Menu
          </button>
          {pathname === '/home/' ? <HomeSectionRoot /> : <main>Harbor Plans</main>}
          <PhoneNavDrawer nav={<HomeTab onSelect={() => false} />} />
        </>
      );
    }
    const router = createMemoryRouter([{ path: '/home/*', element: <HomeShell /> }], {
      initialEntries: [roomPath],
    });
    const view = renderPhoneDrawerRoute(
      store,
      <ClientConfigProvider value={{ sidebar: { showMindRoom: false } }}>
        <NavToActivePathProvider value={paths}>
          <RouterProvider router={router} />
        </NavToActivePathProvider>
      </ClientConfigProvider>
    );
    onTestFinished(view.unmount);

    const menu = screen.getByRole('button', { name: 'Menu' });
    const tapHome = () => fireEvent.click(screen.getByRole('button', { name: 'nav.home' }));
    const panel = view.container.querySelector(`#${PHONE_NAV_DRAWER_ID}`)!;
    expect(panel.hasAttribute('data-open')).toBe(false);
    expect(store.get(paths).get('home')?.pathname).toBe(roomPath);
    fireEvent.click(menu);
    expect(panel.hasAttribute('data-open')).toBe(true);
    expect(router.state.location.pathname).toBe(roomPath);
    tapHome();
    const root = router.state.location;
    expect(root.pathname).toBe('/home/');
    expect(store.get(paths).get('home')?.pathname).toBe(roomPath);
    for (const reopen of [false, true]) {
      if (reopen) fireEvent.click(menu);
      expect(panel.hasAttribute('data-open')).toBe(true);
      tapHome();
      expect(panel.hasAttribute('data-open')).toBe(false);
      expect(router.state.location).toEqual(root);
    }
  });

  it('returns through slashless Threads to the Home drawer on a phone', () => {
    const store = createStore();
    function Shell() {
      useHistoryStackRecorder('sample-session');
      return (
        <>
          <PhoneNavDrawer nav={<Link to="/threads">All threads</Link>} />
          <Outlet />
        </>
      );
    }
    const threadPath = '/threads/!room:example.org/$root?threadId=%24root';
    const router = createMemoryRouter(
      [
        {
          element: <Shell />,
          children: [
            { path: '/home', element: <HomeSectionRoot /> },
            {
              path: '/threads',
              element: (
                <>
                  <AllThreadsHeader scope={ALL_THREADS_SCOPE} />
                  <Link to={threadPath}>Paper lantern draft</Link>
                </>
              ),
            },
            {
              path: '/threads/:roomId/:eventId',
              element: <PhoneBackButton to="/threads/" label="Back from thread" />,
            },
          ],
        },
      ],
      { initialEntries: ['/home'] }
    );
    const view = renderPhoneDrawerRoute(store, <RouterProvider router={router} />);
    try {
      expect(store.get(phoneNavDrawerOpenAtom)).toBe(true);
      fireEvent.click(screen.getByRole('link', { name: 'All threads' }));
      expect(router.state.location.pathname).toBe('/threads');
      expect(store.get(phoneNavDrawerOpenAtom)).toBe(false);
      fireEvent.click(screen.getByRole('link', { name: 'Paper lantern draft' }));
      fireEvent.click(screen.getByRole('button', { name: 'Back from thread' }));
      expect(router.state.location.pathname).toBe('/threads');
      fireEvent.click(
        screen.getByRole('button', { name: 'mindroomUi.threads.mindroomRoomViewHeader.back' })
      );
      expect(router.state.location.pathname).toBe('/home');
      expect(store.get(phoneNavDrawerOpenAtom)).toBe(true);
    } finally {
      view.unmount();
    }
  });

  it('shows the drawer out without sliding it on the section page it opens with', () => {
    // The first frame comes at once, as on a busy phone whose frame beats the drawer's next render.
    const frame = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
      callback(0);
      return 0;
    });
    function SectionPage() {
      useMarkPhoneSectionRoot();
      return null;
    }
    const router = createMemoryRouter(
      [
        {
          path: '*',
          element: (
            <>
              <SectionPage />
              <PhoneNavDrawer nav={null} />
            </>
          ),
        },
      ],
      { initialEntries: ['/home/'] }
    );
    const container = document.createElement('div');
    const root = createRoot(container);
    // The drawer's state in each commit: out, and moving.
    const commits: string[] = [];
    const record = () => {
      const panel = container.querySelector('#phone-nav-drawer');
      commits.push(
        `open=${panel?.hasAttribute('data-open')} animate=${panel?.hasAttribute('data-animate')}`
      );
    };
    act(() =>
      root.render(
        <Profiler id="drawer" onRender={record}>
          <Provider store={createStore()}>
            <RouterProvider router={router} />
          </Provider>
        </Profiler>
      )
    );
    // It comes out still and moves only from a later commit on.
    const firstOut = commits.findIndex((commit) => commit.startsWith('open=true'));
    expect(commits[firstOut]).toBe('open=true animate=false');
    expect(commits.at(-1)).toBe('open=true animate=true');
    act(() => root.unmount());
    frame.mockRestore();
  });

  it('opens from the edge but not the body on Android without a bound phone page', ({
    onTestFinished,
  }) => {
    const native = vi.spyOn(Capacitor, 'isNativePlatform').mockReturnValue(true);
    const platform = vi.spyOn(Capacitor, 'getPlatform').mockReturnValue('android');
    onTestFinished(() => {
      native.mockRestore();
      platform.mockRestore();
    });
    const store = createStore();
    let renderer: ReturnType<typeof create> | undefined;
    act(() => {
      renderer = create(
        <Provider store={store}>
          <MemoryRouter initialEntries={['/home/']}>
            <PhoneNavDrawer nav={null} />
          </MemoryRouter>
        </Provider>
      );
    });
    swipeRight(180);
    expect(store.get(phoneNavDrawerOpenAtom)).toBe(false);
    swipeRight();
    expect(store.get(phoneNavDrawerOpenAtom)).toBe(true);
    act(() => renderer?.unmount());
  });

  it('leaves the swipe from the left edge to a thread, which goes back with it', () => {
    const store = createStore();
    const onBack = vi.fn();
    // The shell's drawer listens before any thread, as in the app.
    const page = (thread: boolean) => (
      <Provider store={store}>
        <MemoryRouter initialEntries={['/home/']}>
          <PhoneNavDrawer nav={null} />
          {thread && <ThreadWithBackSwipe onBack={onBack} />}
        </MemoryRouter>
      </Provider>
    );
    let renderer: ReturnType<typeof create> | undefined;
    act(() => {
      renderer = create(page(true));
    });
    swipeRight();
    expect(onBack).toHaveBeenCalledTimes(1);
    expect(store.get(phoneNavDrawerOpenAtom)).toBe(false);
    // With the thread gone, the swipe brings the drawer out again.
    act(() => renderer?.update(page(false)));
    swipeRight();
    expect(onBack).toHaveBeenCalledTimes(1);
    expect(store.get(phoneNavDrawerOpenAtom)).toBe(true);
    act(() => renderer?.unmount());
  });
});

let lastDispatchedTouches: Array<{ identifier: number; clientX: number; clientY: number }> = [];

const dispatchTouch = (
  target: EventTarget,
  type: string,
  touches: Array<{ clientX: number; clientY: number; identifier?: number }>,
  timeStamp: number
) => {
  const list = touches.map((touch) => ({ identifier: 1, ...touch }));
  if (list.length > 0) lastDispatchedTouches = list;
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'touches', { value: list });
  Object.defineProperty(event, 'changedTouches', {
    value: list.length > 0 ? list : lastDispatchedTouches,
  });
  Object.defineProperty(event, 'timeStamp', { value: timeStamp });
  target.dispatchEvent(event);
};

const flushMicrotasks = async (root: ParentNode = document.body) => {
  await domAct(async () => {
    finishSwipeTransitions(root);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
};

describe('PhoneNavDrawer interactive swipes', () => {
  const mountDomDrawer = ({ withList = true }: { withList?: boolean } = {}) => {
    const store = createStore();
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    domAct(() => {
      root.render(
        <Provider store={store}>
          <MemoryRouter initialEntries={['/home/!room:example.org/']}>
            <ScreenSizeProvider value={ScreenSize.Mobile}>
              <button id={PHONE_NAV_MENU_BUTTON_ID} type="button">
                Menu
              </button>
              <PhoneNavDrawer
                nav={
                  <nav data-testid="drawer-rail">
                    <button type="button" data-testid="drawer-rail-button">
                      Rail
                    </button>
                  </nav>
                }
              />
              {withList && (
                <MobileFriendlyPageNav>
                  <div data-testid="drawer-list">Section List</div>
                </MobileFriendlyPageNav>
              )}
            </ScreenSizeProvider>
          </MemoryRouter>
        </Provider>
      );
    });
    const panel = container.querySelector<HTMLElement>(`#${PHONE_NAV_DRAWER_ID}`)!;
    const scrim = container.querySelector<HTMLElement>('.scrim')!;
    const menuButton = container.querySelector<HTMLButtonElement>(`#${PHONE_NAV_MENU_BUTTON_ID}`)!;
    return {
      store,
      container,
      panel,
      scrim,
      menuButton,
      unmount: () => {
        domAct(() => root.unmount());
        container.remove();
      },
    };
  };

  const mountBodySwipe = (mobile: boolean, dir: 'ltr' | 'rtl' = 'ltr') => {
    const native = vi.spyOn(Capacitor, 'isNativePlatform').mockReturnValue(mobile);
    const platform = vi.spyOn(Capacitor, 'getPlatform').mockReturnValue(mobile ? 'android' : 'web');
    const previousDir = document.documentElement.dir;
    document.documentElement.dir = dir;
    const drawer = mountDomDrawer();
    const page = document.createElement('main');
    page.innerHTML = '<div data-allow-body-swipe><button type="button">Thread</button></div>';
    const list = page.firstElementChild as HTMLElement;
    list.style.touchAction = 'pan-y pinch-zoom';
    const card = list.firstElementChild!;
    drawer.container.append(page);
    domAct(() => drawer.store.set(phonePageElementAtom, page));
    vi.spyOn(drawer.panel, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 300, 600));
    const drag = (target: EventTarget, dx: number) => {
      const x = 180;
      domAct(() => {
        dispatchTouch(target, 'touchstart', [{ clientX: x, clientY: 200 }], 100);
        dispatchTouch(target, 'touchmove', [{ clientX: x + dx, clientY: 200 }], 250);
      });
    };
    const release = async (target: EventTarget) => {
      domAct(() => dispatchTouch(target, 'touchend', [], 500));
      await flushMicrotasks();
    };
    return {
      ...drawer,
      card,
      drag,
      release,
      unmount: () => {
        drawer.unmount();
        document.documentElement.dir = previousDir;
        native.mockRestore();
        platform.mockRestore();
      },
    };
  };

  it.each(['ltr', 'rtl'] as const)(
    'tracks, cancels, and commits a body swipe in %s',
    async (dir) => {
      const { card, drag, release, panel, store, unmount } = mountBodySwipe(true, dir);
      const sign = dir === 'rtl' ? -1 : 1;
      try {
        drag(card, 70 * sign);
        expect(panel.hasAttribute('data-swiping')).toBe(true);
        expect(panel.style.translate).toBe(`${60 * sign}px`);
        expect(store.get(phoneNavDrawerOpenAtom)).toBe(false);
        await release(card);
        expect(panel.hasAttribute('data-swiping')).toBe(false);
        expect(panel.style.translate).toBe('');
        expect(store.get(phoneNavDrawerOpenAtom)).toBe(false);

        drag(card, 150 * sign);
        await release(card);
        expect(store.get(phoneNavDrawerOpenAtom)).toBe(true);
        expect(panel.hasAttribute('data-swiping')).toBe(false);
      } finally {
        unmount();
      }
    }
  );

  it.each(['desktop', 'top bar', 'back swipe', 'parked card'] as const)(
    'does not start a body swipe on %s',
    async (blocked) => {
      const { card, drag, release, menuButton, panel, store, unmount } = mountBodySwipe(
        blocked !== 'desktop'
      );
      try {
        if (blocked === 'parked card') card.setAttribute('data-no-body-swipe', '');
        if (blocked === 'back swipe') domAct(() => store.set(edgeSwipeBackCountAtom, 1));
        const target = blocked === 'top bar' ? menuButton : card;
        drag(target, 150);
        expect(panel.hasAttribute('data-swiping')).toBe(false);
        await release(target);
        expect(store.get(phoneNavDrawerOpenAtom)).toBe(false);
      } finally {
        unmount();
      }
    }
  );

  it('peeks rail and list during drag without flipping atom or moving focus, and cleans up on cancel', async () => {
    const raf = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      cb(0);
      return 1;
    });
    const drawer = mountDomDrawer({ withList: true });
    vi.spyOn(drawer.panel, 'getBoundingClientRect').mockReturnValue({
      width: 300,
      height: 600,
      top: 0,
      left: 0,
      right: 300,
      bottom: 600,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });

    try {
      drawer.menuButton.focus();
      expect(document.activeElement).toBe(drawer.menuButton);
      expect(drawer.container.querySelector('[data-testid="drawer-rail"]')).toBeNull();
      expect(drawer.container.querySelector('[data-testid="drawer-list"]')).toBeNull();

      domAct(() => {
        dispatchTouch(window, 'touchstart', [{ clientX: 8, clientY: 200 }], 100);
        // 10 px lock slop -> lockX = 18; clientX = 108 => offset = 90 (30% of 300, below 35% commit).
        dispatchTouch(window, 'touchmove', [{ clientX: 108, clientY: 200 }], 250);
      });

      // Mid-drag: peeking mounted rail + list, inline styles track finger, global atom & focus untouched.
      expect(drawer.container.querySelector('[data-testid="drawer-rail"]')).not.toBeNull();
      expect(drawer.container.querySelector('[data-testid="drawer-list"]')).not.toBeNull();
      expect(drawer.store.get(phoneNavDrawerOpenAtom)).toBe(false);
      expect(drawer.panel.hasAttribute('data-open')).toBe(false);
      expect(drawer.panel.hasAttribute('data-swiping')).toBe(true);
      expect(drawer.scrim.hasAttribute('data-swiping')).toBe(true);
      expect(drawer.panel.style.translate).toBe('90px');
      expect(drawer.scrim.style.opacity).toBe('0.3');
      expect(document.activeElement).toBe(drawer.menuButton);

      // Slow release at 30% cancels cleanly.
      domAct(() => {
        dispatchTouch(window, 'touchmove', [{ clientX: 108, clientY: 200 }], 500);
        dispatchTouch(window, 'touchend', [], 520);
      });
      await flushMicrotasks();

      expect(drawer.store.get(phoneNavDrawerOpenAtom)).toBe(false);
      expect(drawer.container.querySelector('[data-testid="drawer-rail"]')).toBeNull();
      expect(drawer.container.querySelector('[data-testid="drawer-list"]')).toBeNull();
      expect(drawer.panel.style.translate).toBe('');
      expect(drawer.scrim.style.opacity).toBe('');
      expect(drawer.panel.hasAttribute('data-swiping')).toBe(false);
      expect(drawer.scrim.hasAttribute('data-swiping')).toBe(false);
      expect(document.activeElement).toBe(drawer.menuButton);
    } finally {
      drawer.unmount();
      raf.mockRestore();
    }
  });

  it('commits interactive open seamlessly and measures narrower rail-only width after peeking', async () => {
    const raf = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      cb(0);
      return 1;
    });
    const drawer = mountDomDrawer({ withList: false });
    // Returns 0 while empty, 64 px once the rail mounts during peek (mirroring rail-only pages).
    vi.spyOn(drawer.panel, 'getBoundingClientRect').mockImplementation(() => {
      const hasRail = drawer.panel.querySelector('[data-testid="drawer-rail"]') !== null;
      const width = hasRail ? 64 : 0;
      return {
        width,
        height: 600,
        top: 0,
        left: 0,
        right: width,
        bottom: 600,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      };
    });

    try {
      domAct(() => {
        dispatchTouch(window, 'touchstart', [{ clientX: 8, clientY: 200 }], 100);
        // lockX = 18 -> offset = 26 px, which is 40.6% of 64 px (>= 35% commit threshold).
        dispatchTouch(window, 'touchmove', [{ clientX: 44, clientY: 200 }], 220);
      });

      expect(drawer.panel.style.translate).toBe('26px');
      expect(drawer.scrim.style.opacity).toBe(String(26 / 64));

      domAct(() => {
        dispatchTouch(window, 'touchend', [], 240);
      });
      await flushMicrotasks();

      expect(drawer.store.get(phoneNavDrawerOpenAtom)).toBe(true);
      expect(drawer.panel.hasAttribute('data-open')).toBe(true);
      expect(drawer.scrim.hasAttribute('data-open')).toBe(true);
      expect(drawer.panel.style.translate).toBe('');
      expect(drawer.scrim.style.opacity).toBe('');
      expect(drawer.panel.hasAttribute('data-swiping')).toBe(false);
      expect(drawer.scrim.hasAttribute('data-swiping')).toBe(false);
      expect(drawer.container.querySelector('[data-testid="drawer-rail"]')).not.toBeNull();
    } finally {
      drawer.unmount();
      raf.mockRestore();
    }
  });

  it('tracks interactive close, cancels without closing, and commits immediately without 320 ms delay', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'requestAnimationFrame'] });
    const drawer = mountDomDrawer({ withList: true });
    vi.spyOn(drawer.panel, 'getBoundingClientRect').mockReturnValue({
      width: 300,
      height: 600,
      top: 0,
      left: 0,
      right: 300,
      bottom: 600,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });

    try {
      domAct(() => {
        drawer.store.set(phoneNavDrawerOpenAtom, true);
      });
      expect(drawer.panel.hasAttribute('data-open')).toBe(true);

      // Short drag left (offset = 60 px = 20% of 300) cancels.
      domAct(() => {
        dispatchTouch(drawer.panel, 'touchstart', [{ clientX: 200, clientY: 200 }], 100);
        dispatchTouch(drawer.panel, 'touchmove', [{ clientX: 130, clientY: 200 }], 300);
        vi.advanceTimersToNextFrame();
      });

      expect(drawer.panel.style.translate).toBe('-60px');
      expect(drawer.scrim.style.opacity).toBe('0.8');
      expect(drawer.panel.hasAttribute('data-swiping')).toBe(true);
      expect(drawer.store.get(phoneNavDrawerOpenAtom)).toBe(true);

      domAct(() => {
        dispatchTouch(drawer.panel, 'touchmove', [{ clientX: 130, clientY: 200 }], 500);
        dispatchTouch(drawer.panel, 'touchend', [], 520);
      });
      await flushMicrotasks();

      expect(drawer.store.get(phoneNavDrawerOpenAtom)).toBe(true);
      expect(drawer.panel.style.translate).toBe('');
      expect(drawer.scrim.style.opacity).toBe('');
      expect(drawer.panel.hasAttribute('data-swiping')).toBe(false);

      // Drag past 35% (offset = 140 px) commits and unmounts content immediately (no 320 ms wait).
      domAct(() => {
        dispatchTouch(drawer.panel, 'touchstart', [{ clientX: 250, clientY: 200 }], 600);
        dispatchTouch(drawer.panel, 'touchmove', [{ clientX: 100, clientY: 200 }], 700);
        vi.advanceTimersToNextFrame();
      });
      expect(drawer.panel.style.translate).toBe('-140px');

      domAct(() => {
        dispatchTouch(drawer.panel, 'touchend', [], 720);
      });
      await flushMicrotasks();

      expect(drawer.store.get(phoneNavDrawerOpenAtom)).toBe(false);
      expect(drawer.panel.hasAttribute('data-open')).toBe(false);
      expect(drawer.panel.style.translate).toBe('');
      expect(drawer.scrim.style.opacity).toBe('');
      expect(drawer.panel.hasAttribute('data-swiping')).toBe(false);
      expect(drawer.scrim.hasAttribute('data-swiping')).toBe(false);
      // Unmounted immediately without advancing timers by PHONE_SLIDE_OUT_MS.
      expect(drawer.container.querySelector('[data-testid="drawer-rail"]')).toBeNull();
      expect(drawer.container.querySelector('[data-testid="drawer-list"]')).toBeNull();
    } finally {
      drawer.unmount();
      vi.useRealTimers();
    }
  });

  it('mirrors interactive open and close translation in RTL', async () => {
    const raf = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      cb(0);
      return 1;
    });
    const prevDir = document.documentElement.dir;
    const prevWidth = window.innerWidth;
    document.documentElement.dir = 'rtl';
    Object.defineProperty(window, 'innerWidth', { value: 390, configurable: true });
    const drawer = mountDomDrawer({ withList: true });
    vi.spyOn(drawer.panel, 'getBoundingClientRect').mockReturnValue({
      width: 300,
      height: 600,
      top: 0,
      left: 90,
      right: 390,
      bottom: 600,
      x: 90,
      y: 0,
      toJSON: () => ({}),
    });

    try {
      // RTL open: drag inward (left) from physical right edge (x = 382 -> 220; lockX = 372, offset = 152).
      domAct(() => {
        dispatchTouch(window, 'touchstart', [{ clientX: 382, clientY: 200 }], 100);
        dispatchTouch(window, 'touchmove', [{ clientX: 220, clientY: 200 }], 200);
      });
      expect(drawer.panel.style.translate).toBe('-152px');

      domAct(() => {
        dispatchTouch(window, 'touchend', [], 220);
      });
      await flushMicrotasks();
      expect(drawer.store.get(phoneNavDrawerOpenAtom)).toBe(true);

      // RTL close: drag toward physical right edge (x = 150 -> 300; lockX = 160, offset = 140).
      domAct(() => {
        dispatchTouch(drawer.panel, 'touchstart', [{ clientX: 150, clientY: 200 }], 300);
        dispatchTouch(drawer.panel, 'touchmove', [{ clientX: 300, clientY: 200 }], 400);
      });
      expect(drawer.panel.style.translate).toBe('140px');

      domAct(() => {
        dispatchTouch(drawer.panel, 'touchend', [], 420);
      });
      await flushMicrotasks();
      expect(drawer.store.get(phoneNavDrawerOpenAtom)).toBe(false);
    } finally {
      drawer.unmount();
      document.documentElement.dir = prevDir;
      Object.defineProperty(window, 'innerWidth', { value: prevWidth, configurable: true });
      raf.mockRestore();
    }
  });

  it('does not mount drawer NoticeSlot while peeking and mounts it only once open commits', async () => {
    const raf = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      cb(0);
      return 1;
    });
    const drawer = mountDomDrawer({ withList: true });
    vi.spyOn(drawer.panel, 'getBoundingClientRect').mockReturnValue({
      width: 300,
      height: 600,
      top: 0,
      left: 0,
      right: 300,
      bottom: 600,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });

    try {
      // Peek mid-drag (offset = 90 < 35% of 300): rail mounts, but drawer NoticeSlot stays unmounted.
      domAct(() => {
        dispatchTouch(window, 'touchstart', [{ clientX: 8, clientY: 200 }], 100);
        dispatchTouch(window, 'touchmove', [{ clientX: 108, clientY: 200 }], 250);
      });
      expect(drawer.container.querySelector('[data-testid="drawer-rail"]')).not.toBeNull();
      expect(drawer.store.get(drawerNoticeSlotAtom)).toBeNull();

      // Cancel: drawer NoticeSlot still never mounted.
      domAct(() => {
        dispatchTouch(window, 'touchmove', [{ clientX: 108, clientY: 200 }], 500);
        dispatchTouch(window, 'touchend', [], 520);
      });
      await flushMicrotasks();
      expect(drawer.store.get(drawerNoticeSlotAtom)).toBeNull();

      // Commit open: drawer NoticeSlot mounts once committed.
      domAct(() => {
        dispatchTouch(window, 'touchstart', [{ clientX: 8, clientY: 200 }], 600);
        dispatchTouch(window, 'touchmove', [{ clientX: 180, clientY: 200 }], 700);
        dispatchTouch(window, 'touchend', [], 720);
      });
      await flushMicrotasks();
      expect(drawer.store.get(phoneNavDrawerOpenAtom)).toBe(true);
      expect(drawer.store.get(drawerNoticeSlotAtom)).not.toBeNull();
    } finally {
      drawer.unmount();
      raf.mockRestore();
    }
  });

  it('blocks a concurrent drawer edge swipe while a live phone slide is active', async () => {
    const stage = document.createElement('div');
    stage.setAttribute(PHONE_STAGE, '');
    const under = document.createElement('div');
    const over = document.createElement('div');
    stage.append(under, over);
    document.body.append(stage);
    vi.spyOn(stage, 'getBoundingClientRect').mockReturnValue({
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
    const pendingAnim = () =>
      ({ finished: new Promise<void>(() => undefined), cancel: vi.fn() }) as unknown as Animation;
    Object.defineProperty(over, 'animate', { configurable: true, value: pendingAnim });
    Object.defineProperty(under, 'animate', { configurable: true, value: pendingAnim });
    const drawer = mountDomDrawer({ withList: true });
    vi.spyOn(drawer.panel, 'getBoundingClientRect').mockReturnValue({
      width: 300,
      height: 600,
      top: 0,
      left: 0,
      right: 300,
      bottom: 600,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });

    try {
      playLiveSlide({ direction: 'back', stage, over, under, exit: vi.fn(), onCommit: vi.fn() });
      expect(isLiveSlideActive()).toBe(true);

      domAct(() => {
        dispatchTouch(window, 'touchstart', [{ clientX: 8, clientY: 200 }], 100);
        dispatchTouch(window, 'touchmove', [{ clientX: 130, clientY: 200 }], 200);
        dispatchTouch(window, 'touchend', [], 220);
      });
      await flushMicrotasks();

      expect(drawer.panel.hasAttribute('data-swiping')).toBe(false);
      expect(drawer.store.get(phoneNavDrawerOpenAtom)).toBe(false);
    } finally {
      skipActiveLiveSlide();
      drawer.unmount();
      stage.remove();
    }
  });

  it('returns focus to the menu button when interactively swiped closed from a focused rail button', async () => {
    const raf = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      cb(0);
      return 1;
    });
    const drawer = mountDomDrawer({ withList: true });
    vi.spyOn(drawer.panel, 'getBoundingClientRect').mockReturnValue({
      width: 300,
      height: 600,
      top: 0,
      left: 0,
      right: 300,
      bottom: 600,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });

    try {
      domAct(() => {
        drawer.store.set(phoneNavDrawerOpenAtom, true);
      });
      const railButton = drawer.container.querySelector<HTMLButtonElement>(
        '[data-testid="drawer-rail-button"]'
      )!;
      railButton.focus();
      expect(document.activeElement).toBe(railButton);

      domAct(() => {
        dispatchTouch(drawer.panel, 'touchstart', [{ clientX: 250, clientY: 200 }], 100);
        dispatchTouch(drawer.panel, 'touchmove', [{ clientX: 100, clientY: 200 }], 200);
        dispatchTouch(drawer.panel, 'touchend', [], 220);
      });
      await flushMicrotasks();

      expect(drawer.store.get(phoneNavDrawerOpenAtom)).toBe(false);
      expect(document.activeElement).toBe(drawer.menuButton);
    } finally {
      drawer.unmount();
      raf.mockRestore();
    }
  });

  it('falls back to discrete close without snapping when entry transform transition is running', async () => {
    const raf = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      cb(0);
      return 1;
    });
    const drawer = mountDomDrawer({ withList: true });
    vi.spyOn(drawer.panel, 'getBoundingClientRect').mockReturnValue({
      width: 300,
      height: 600,
      top: 0,
      left: 0,
      right: 300,
      bottom: 600,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });
    Object.defineProperty(drawer.panel, 'getAnimations', {
      configurable: true,
      value: () => [
        { transitionProperty: 'transform', playState: 'running', finished: Promise.resolve() },
      ],
    });

    try {
      domAct(() => {
        drawer.store.set(phoneNavDrawerOpenAtom, true);
      });

      domAct(() => {
        dispatchTouch(drawer.panel, 'touchstart', [{ clientX: 250, clientY: 200 }], 100);
        dispatchTouch(drawer.panel, 'touchmove', [{ clientX: 150, clientY: 200 }], 200);
      });

      // Entry transition is not interrupted by data-swiping or inline translate.
      expect(drawer.panel.hasAttribute('data-swiping')).toBe(false);
      expect(drawer.scrim.hasAttribute('data-swiping')).toBe(false);
      expect(drawer.panel.style.translate).toBe('');
      expect(drawer.scrim.style.opacity).toBe('');

      // Releasing past discrete threshold (>= 56 px) still closes cleanly.
      domAct(() => {
        dispatchTouch(drawer.panel, 'touchend', [], 220);
      });
      await flushMicrotasks();
      expect(drawer.store.get(phoneNavDrawerOpenAtom)).toBe(false);
    } finally {
      drawer.unmount();
      raf.mockRestore();
    }
  });

  it('falls back to discrete open without snapping when close transform transition is running', async () => {
    const raf = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      cb(0);
      return 1;
    });
    const drawer = mountDomDrawer({ withList: true });
    vi.spyOn(drawer.panel, 'getBoundingClientRect').mockReturnValue({
      width: 300,
      height: 600,
      top: 0,
      left: 0,
      right: 300,
      bottom: 600,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });
    Object.defineProperty(drawer.panel, 'getAnimations', {
      configurable: true,
      value: () => [
        { transitionProperty: 'transform', playState: 'running', finished: Promise.resolve() },
      ],
    });

    try {
      domAct(() => {
        dispatchTouch(window, 'touchstart', [{ clientX: 8, clientY: 200 }], 100);
        dispatchTouch(window, 'touchmove', [{ clientX: 130, clientY: 200 }], 200);
      });

      // Running close transition is not interrupted by data-swiping, inline translate, or peeking.
      expect(drawer.panel.hasAttribute('data-swiping')).toBe(false);
      expect(drawer.scrim.hasAttribute('data-swiping')).toBe(false);
      expect(drawer.panel.style.translate).toBe('');
      expect(drawer.scrim.style.opacity).toBe('');
      expect(drawer.container.querySelector('[data-testid="drawer-rail"]')).toBeNull();

      // Releasing past discrete threshold (>= 56 px) still opens cleanly.
      domAct(() => {
        dispatchTouch(window, 'touchend', [], 220);
      });
      await flushMicrotasks();
      expect(drawer.store.get(phoneNavDrawerOpenAtom)).toBe(true);
    } finally {
      drawer.unmount();
      raf.mockRestore();
    }
  });

  it('synchronously skips a mid-settle live slide and commits drawer open with clean swipe styles', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'requestAnimationFrame'] });
    const stage = document.createElement('div');
    stage.setAttribute(PHONE_STAGE, '');
    const under = document.createElement('div');
    const over = document.createElement('div');
    stage.append(under, over);
    document.body.append(stage);
    vi.spyOn(stage, 'getBoundingClientRect').mockReturnValue({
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
    const drawer = mountDomDrawer({ withList: true });
    vi.spyOn(drawer.panel, 'getBoundingClientRect').mockReturnValue({
      width: 300,
      height: 600,
      top: 0,
      left: 0,
      right: 300,
      bottom: 600,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });

    const onCommit = vi.fn();
    const exit = vi.fn();

    try {
      domAct(() => {
        dispatchTouch(window, 'touchstart', [{ clientX: 8, clientY: 200 }], 100);
        dispatchTouch(window, 'touchmove', [{ clientX: 180, clientY: 200 }], 200);
        vi.advanceTimersToNextFrame();
        dispatchTouch(window, 'touchend', [], 220);
      });
      expect(drawer.panel.style.transition).toContain('translate');
      expect(drawer.scrim.style.transition).toContain('opacity');

      playLiveSlide({ direction: 'back', stage, over, under, exit, onCommit });
      expect(isLiveSlideActive()).toBe(true);

      await flushMicrotasks(drawer.container);

      expect(isLiveSlideActive()).toBe(false);
      expect(onCommit).not.toHaveBeenCalled();
      expect(exit).toHaveBeenCalledWith(false);
      expect(drawer.store.get(phoneNavDrawerOpenAtom)).toBe(true);
      expect(drawer.panel.hasAttribute('data-open')).toBe(true);
      expect(drawer.scrim.hasAttribute('data-open')).toBe(true);
      expect(drawer.panel.style.translate).toBe('');
      expect(drawer.scrim.style.opacity).toBe('');
      expect(drawer.panel.hasAttribute('data-swiping')).toBe(false);
      expect(drawer.scrim.hasAttribute('data-swiping')).toBe(false);
    } finally {
      skipActiveLiveSlide();
      drawer.unmount();
      stage.remove();
      vi.useRealTimers();
    }
  });

  it('still opens interactively on rail-only pages when pageNoticeSlotAtom has a page-only notice', async () => {
    const raf = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      cb(0);
      return 1;
    });
    const drawer = mountDomDrawer({ withList: false });
    vi.spyOn(drawer.panel, 'getBoundingClientRect').mockReturnValue({
      width: 64,
      height: 600,
      top: 0,
      left: 0,
      right: 64,
      bottom: 600,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });

    const pageNoticeSlot = document.createElement('div');
    const noticeButton = document.createElement('button');
    noticeButton.type = 'button';
    noticeButton.textContent = 'Connection lost';
    pageNoticeSlot.append(noticeButton);
    document.body.append(pageNoticeSlot);
    drawer.store.set(pageNoticeSlotAtom, pageNoticeSlot);
    noticeButton.focus();

    try {
      // Mid-drag: interactive finger-following works on rail-only pages, while drawer NoticeSlot stays
      // unmounted during peek so focus on the page notice is never stolen.
      domAct(() => {
        dispatchTouch(window, 'touchstart', [{ clientX: 8, clientY: 200 }], 100);
        dispatchTouch(window, 'touchmove', [{ clientX: 44, clientY: 200 }], 200);
      });

      expect(drawer.panel.hasAttribute('data-swiping')).toBe(true);
      expect(drawer.panel.style.translate).toBe('26px');
      expect(drawer.container.querySelector('[data-testid="drawer-rail"]')).not.toBeNull();
      expect(drawer.store.get(drawerNoticeSlotAtom)).toBeNull();
      expect(document.activeElement).toBe(noticeButton);

      // Release past 35% of 64 px: commits cleanly and mounts drawer NoticeSlot once open.
      domAct(() => {
        dispatchTouch(window, 'touchend', [], 220);
      });
      await flushMicrotasks();
      expect(drawer.store.get(phoneNavDrawerOpenAtom)).toBe(true);
      expect(drawer.panel.hasAttribute('data-open')).toBe(true);
      expect(drawer.store.get(drawerNoticeSlotAtom)).not.toBeNull();
      expect(drawer.panel.style.translate).toBe('');
      expect(drawer.panel.hasAttribute('data-swiping')).toBe(false);
    } finally {
      drawer.unmount();
      pageNoticeSlot.remove();
      raf.mockRestore();
    }
  });

  /** The page's notice place with a notice that moves into what covers the page, focused. */
  const showCoverNotice = (drawer: ReturnType<typeof mountDomDrawer>) => {
    const pageNoticeSlot = document.createElement('div');
    const notice = document.createElement('div');
    notice.setAttribute('data-cover-notice', '');
    const discard = document.createElement('button');
    discard.type = 'button';
    discard.textContent = 'Discard recording';
    notice.append(discard);
    pageNoticeSlot.append(notice);
    document.body.append(pageNoticeSlot);
    drawer.store.set(pageNoticeSlotAtom, pageNoticeSlot);
    discard.focus();
    return { pageNoticeSlot, discard };
  };

  it('opens on release, with no peek, on rail-only pages when a notice that moves into the drawer shows on the page', async () => {
    const drawer = mountDomDrawer({ withList: false });
    vi.spyOn(drawer.panel, 'getBoundingClientRect').mockReturnValue({
      width: 64,
      height: 600,
      top: 0,
      left: 0,
      right: 64,
      bottom: 600,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });
    const { pageNoticeSlot, discard } = showCoverNotice(drawer);

    try {
      domAct(() => {
        dispatchTouch(window, 'touchstart', [{ clientX: 8, clientY: 200 }], 100);
        dispatchTouch(window, 'touchmove', [{ clientX: 130, clientY: 200 }], 200);
      });

      // Open, the drawer would widen for the notice: nothing follows the finger, and nothing peeks.
      expect(drawer.panel.hasAttribute('data-swiping')).toBe(false);
      expect(drawer.panel.style.translate).toBe('');
      expect(drawer.scrim.style.opacity).toBe('');
      expect(drawer.container.querySelector('[data-testid="drawer-rail"]')).toBeNull();
      expect(drawer.store.get(phoneNavDrawerOpenAtom)).toBe(false);
      expect(drawer.store.get(drawerNoticeSlotAtom)).toBeNull();
      expect(document.activeElement).toBe(discard);

      // Released past the discrete threshold, it opens as it does without finger-following.
      domAct(() => {
        dispatchTouch(window, 'touchend', [], 220);
      });
      await flushMicrotasks();
      expect(drawer.store.get(phoneNavDrawerOpenAtom)).toBe(true);
      expect(drawer.panel.hasAttribute('data-open')).toBe(true);
      expect(drawer.store.get(drawerNoticeSlotAtom)).not.toBeNull();
      expect(drawer.panel.style.translate).toBe('');
      expect(drawer.panel.hasAttribute('data-swiping')).toBe(false);
    } finally {
      drawer.unmount();
      pageNoticeSlot.remove();
    }
  });

  it('still opens interactively beside a list when a notice that moves into the drawer shows on the page', async () => {
    const raf = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      cb(0);
      return 1;
    });
    const drawer = mountDomDrawer({ withList: true });
    vi.spyOn(drawer.panel, 'getBoundingClientRect').mockReturnValue({
      width: 300,
      height: 600,
      top: 0,
      left: 0,
      right: 300,
      bottom: 600,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });
    const { pageNoticeSlot } = showCoverNotice(drawer);

    try {
      // The list makes the drawer as wide as it gets: the notice widens nothing.
      domAct(() => {
        dispatchTouch(window, 'touchstart', [{ clientX: 8, clientY: 200 }], 100);
        dispatchTouch(window, 'touchmove', [{ clientX: 180, clientY: 200 }], 200);
      });
      expect(drawer.panel.hasAttribute('data-swiping')).toBe(true);
      expect(drawer.panel.style.translate).toBe('162px');
      expect(drawer.container.querySelector('[data-testid="drawer-list"]')).not.toBeNull();

      domAct(() => {
        dispatchTouch(window, 'touchend', [], 220);
      });
      await flushMicrotasks();
      expect(drawer.store.get(phoneNavDrawerOpenAtom)).toBe(true);
      expect(drawer.panel.style.translate).toBe('');
      expect(drawer.panel.hasAttribute('data-swiping')).toBe(false);
    } finally {
      drawer.unmount();
      pageNoticeSlot.remove();
      raf.mockRestore();
    }
  });
});
