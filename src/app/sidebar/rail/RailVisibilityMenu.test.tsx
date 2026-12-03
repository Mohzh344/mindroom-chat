// @vitest-environment jsdom
import React from 'react';
import { createPortal } from 'react-dom';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import type { FocusTrap } from 'focus-trap-react';
import { color, type RectCords } from 'folds';
import { createStore, Provider } from 'jotai';
import type { MatrixClient } from 'matrix-js-sdk';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SearchTab } from '../../command-palette/CommandPaletteSidebarTab';
import { ScreenSize, ScreenSizeProvider } from '../../lib/hooks/useScreenSize';
import { LONG_PRESS_MS } from '../../lib/hooks/useLongPress';
import { accountSettingsAtom } from '../../matrix/hooks/useAccountSettings';
import { MatrixClientProvider } from '../../matrix/hooks/useMatrixClient';
import { settingsModalAtom } from '../../navigation/settingsModal';
import { SettingsPages } from '../../navigation/settingsPages';
import { MINDROOM_ACCOUNT_SETTINGS_EVENT_TYPE } from '../../preferences/accountSettings';
import { makeNavToActivePathAtom } from '../../routes/navToActivePath';
import { NavToActivePathProvider } from '../../routes/useNavToActivePath';
import { RAIL_BUTTON_SETTING, type RailButtons, useRailButtons } from '../../settings/railButtons';
import { SidebarItem } from '../../ui/sidebar/SidebarItem';
import { DirectTab } from './DirectTab';
import { HelpTab } from './HelpTab';
import { PluginRailTabs } from './PluginRailTabs';
import { RailVisibilityMenuProvider } from './RailVisibilityMenu';
import { useRailEmptyContextMenu, useRailVisibilityMenuTrigger } from './railVisibilityMenuContext';

const ALL_OFFERED: RailButtons = {
  direct: true,
  threads: true,
  canvases: true,
  usage: true,
  explore: true,
  createSpace: true,
  search: true,
  localMindroom: true,
  help: true,
};

const navToActivePathAtom = makeNavToActivePathAtom('@alice:example.org');

const state = vi.hoisted(() => ({
  offered: {} as RailButtons,
  directRoomIds: ['!dm-1:example.org'],
  lastAnchor: undefined as RectCords | undefined,
  markRead: vi.fn(() => Promise.resolve()),
}));

vi.unmock('../../ui/glass/GlassPrimitives');

vi.mock('react-i18next', async (original) => {
  const { translateFromEn } = await import('../../../test/utils/i18n');
  return {
    ...(await original<typeof import('react-i18next')>()),
    useTranslation: () => ({ t: translateFromEn, i18n: { exists: () => false } }),
  };
});
vi.mock('../../plugins/pluginEntries', () => ({
  pluginEntries: [
    {
      id: 'example',
      version: '1.0.0',
      plugin: {
        railTabs: [
          { id: 'reviews', label: 'Reviews', icon: () => null },
          { id: 'builds', label: 'Builds', icon: () => null },
        ],
      },
    },
    {
      id: 'off',
      version: '1.0.0',
      defaultEnabled: false,
      plugin: { railTabs: [{ id: 'tab', label: 'Disabled tab', icon: () => null }] },
    },
  ],
}));
vi.mock('folds', async (original) => ({
  ...(await original<typeof import('folds')>()),
  PopOut: ({ content, anchor }: { content: React.ReactNode; anchor?: RectCords }) => {
    state.lastAnchor = anchor;
    return anchor ? <div data-popout="open">{content}</div> : null;
  },
}));
vi.mock('focus-trap-react', async (original) => {
  const { FocusTrap: RealTrap } = await original<{ FocusTrap: typeof FocusTrap }>();
  return {
    FocusTrap: ({ focusTrapOptions, ...props }: React.ComponentProps<typeof FocusTrap>) => (
      <RealTrap
        {...props}
        focusTrapOptions={{ ...focusTrapOptions, tabbableOptions: { displayCheck: 'none' } }}
      />
    ),
  };
});
vi.mock('../../config/useClientConfig', () => ({
  useOptionalClientConfig: () => undefined,
  useClientConfig: () => ({
    sidebar: {
      showThreads: state.offered.threads,
      showExploreCommunity: state.offered.explore,
    },
    mindroom: { canvas: { enabled: state.offered.canvases } },
  }),
}));
vi.mock('../../local-mindroom/useShowLocalMindroom', () => ({
  useShowLocalMindroom: () => state.offered.localMindroom,
}));
vi.mock('../direct/useDirectRooms', () => ({
  useDirectRoomIds: () => state.directRoomIds,
}));
vi.mock('../../notifications/useMarkRoomsRead', () => ({
  useMarkRoomsRead: () => state.markRead,
}));
vi.mock('../../tour/useContextualTip', () => ({
  useContextualTip: () => ({ tip: undefined, dismissTip: vi.fn(), openTipTour: vi.fn() }),
}));
vi.mock('../../tour/HelpMenu', () => ({
  HelpMenu: ({ onClose }: { onClose: () => void }) => (
    <div data-testid="help-menu">
      <button type="button" onClick={onClose}>
        Close help
      </button>
    </div>
  ),
}));

function RailInner({ withPortal = false }: { withPortal?: boolean }) {
  const shown = useRailButtons();
  const railProps = useRailEmptyContextMenu();
  const threadsProps = useRailVisibilityMenuTrigger('threads');
  const searchProps = useRailVisibilityMenuTrigger('search');
  return (
    <nav aria-label="Main" {...railProps}>
      <SidebarItem>
        <button type="button" aria-label="Home">
          Home
        </button>
        <span data-testid="home-badge">3</span>
      </SidebarItem>
      <DirectTab />
      {shown.threads && (
        <button type="button" aria-label="Threads" {...threadsProps}>
          Threads
        </button>
      )}
      <PluginRailTabs />
      <SearchTab contextMenuProps={searchProps} />
      <HelpTab />
      <HelpTab inTopBar />
      <div data-testid="empty-rail" />
      {withPortal && createPortal(<input aria-label="Portal input" />, document.body)}
    </nav>
  );
}

const wrap = (
  store: ReturnType<typeof createStore>,
  screenSize: ScreenSize,
  children: React.ReactNode,
  client?: MatrixClient
) => (
  <Provider store={store}>
    <MatrixClientProvider value={client}>
      <MemoryRouter initialEntries={['/home/']}>
        <NavToActivePathProvider value={navToActivePathAtom}>
          <ScreenSizeProvider value={screenSize}>{children}</ScreenSizeProvider>
        </NavToActivePathProvider>
      </MemoryRouter>
    </MatrixClientProvider>
  </Provider>
);

const renderRail = ({
  screenSize = ScreenSize.Desktop,
  withPortal = false,
}: { screenSize?: ScreenSize; withPortal?: boolean } = {}) => {
  const store = createStore();
  store.set(accountSettingsAtom, {
    showThreadsInSidebar: true,
    showSearchInSidebar: true,
  });
  state.offered = { ...ALL_OFFERED };
  state.directRoomIds = ['!dm-1:example.org'];
  state.lastAnchor = undefined;
  state.markRead.mockReset().mockResolvedValue(undefined);
  // The real writer queues writes; the fake server updates account data only on success.
  const setAccountData = vi.fn(async (_type: string, content: Record<string, unknown>) => {
    store.set(accountSettingsAtom, content);
  });
  const client = {
    getAccountData: () => ({ getContent: () => store.get(accountSettingsAtom) }),
    setAccountData,
  } as unknown as MatrixClient;
  const view = render(
    wrap(
      store,
      screenSize,
      <RailVisibilityMenuProvider>
        <RailInner withPortal={withPortal} />
      </RailVisibilityMenuProvider>,
      client
    )
  );
  return { store, client, setAccountData, ...view };
};

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.clearAllMocks();
});

describe('RailVisibilityMenu', () => {
  it('lists offered buttons in rail order, omits unoffered/mobile-search items, and toggles on repeat right-click', () => {
    const { store, client, rerender } = renderRail();
    const threads = screen.getByRole('button', { name: 'Threads' });
    fireEvent.contextMenu(threads);

    const menu = screen.getByRole('menu');
    expect(threads.getAttribute('data-menu-open')).toBe('true');
    expect(within(menu).queryByRole('menuitem', { name: 'Mark as Read' })).toBeNull();
    const group = within(menu).getByRole('group', { name: 'Show in sidebar' });
    expect(
      within(group)
        .getAllByRole('menuitemcheckbox')
        .map((row) => row.textContent)
    ).toEqual([
      'Direct Messages',
      'Threads',
      'Canvases',
      'Usage',
      'Reviews',
      'Builds',
      'Explore Community',
      'Create Space',
      'Search',
      'Local MindRoom',
      'Help & guides',
    ]);
    expect(within(menu).getByRole('menuitem', { name: 'Sidebar settings…' })).toBeTruthy();

    fireEvent.contextMenu(threads);
    expect(screen.queryByRole('menu')).toBeNull();
    expect(threads.getAttribute('data-menu-open')).toBeNull();

    state.offered = {
      ...ALL_OFFERED,
      canvases: false,
      explore: false,
      createSpace: false,
      localMindroom: false,
    };
    rerender(
      wrap(
        store,
        ScreenSize.Mobile,
        <RailVisibilityMenuProvider>
          <RailInner />
        </RailVisibilityMenuProvider>,
        client
      )
    );
    fireEvent.contextMenu(screen.getByRole('button', { name: 'Threads' }));
    expect(
      within(screen.getByRole('menu'))
        .getAllByRole('menuitemcheckbox')
        .map((row) => row.textContent)
    ).toEqual(['Direct Messages', 'Threads', 'Usage', 'Reviews', 'Builds', 'Help & guides']);
  });

  it.each([
    { first: 'succeeds', saved: ['example/reviews', 'example/builds'] },
    { first: 'fails', saved: ['example/builds'] },
  ])(
    'preserves only successful rapid toggles when the first write $first',
    async ({ first, saved }) => {
      const { store, setAccountData } = renderRail();
      let finishFirst!: () => void;
      const firstWrite = new Promise<void>((resolve) => {
        finishFirst = resolve;
      });
      setAccountData.mockImplementationOnce(async (_type, content) => {
        await firstWrite;
        if (first === 'fails') throw new Error('offline');
        store.set(accountSettingsAtom, content);
      });

      fireEvent.contextMenu(screen.getByTestId('empty-rail'));
      const reviewsSwitch = screen.getByRole('menuitemcheckbox', {
        name: 'Reviews',
        checked: false,
      });
      const buildsSwitch = screen.getByRole('menuitemcheckbox', { name: 'Builds', checked: false });
      act(() => {
        reviewsSwitch.click();
        buildsSwitch.click();
      });
      expect(screen.getByRole('button', { name: 'Reviews' })).toBeTruthy();
      expect(screen.getByRole('button', { name: 'Builds' })).toBeTruthy();

      await act(async () => finishFirst());
      expect(setAccountData).toHaveBeenCalledTimes(2);
      expect(store.get(accountSettingsAtom)?.shownPluginRailTabs).toEqual(saved);
      expect(buildsSwitch.getAttribute('aria-checked')).toBe('true');
      expect(reviewsSwitch.getAttribute('aria-checked')).toBe(String(first === 'succeeds'));
      if (first === 'fails') {
        expect(screen.queryByRole('button', { name: 'Reviews' })).toBeNull();
        expect(screen.getByRole('alert').textContent).toContain('Could not save the change');
      } else {
        expect(screen.queryByRole('alert')).toBeNull();
      }
    }
  );

  it('opens the visibility menu from a shown plugin tab and restores the tab on a failed hide', async () => {
    const { store, setAccountData } = renderRail();
    act(() => store.set(accountSettingsAtom, { shownPluginRailTabs: ['example/reviews'] }));
    const reviews = screen.getByRole('button', { name: 'Reviews' });
    fireEvent.contextMenu(reviews);
    expect(reviews.getAttribute('data-menu-open')).toBe('true');

    const pendingOff = screen.getByRole('menuitemcheckbox', { name: 'Reviews', checked: true });
    setAccountData.mockRejectedValueOnce(new Error('offline'));
    fireEvent.click(pendingOff);
    expect(screen.queryByRole('button', { name: 'Reviews' })).toBeNull();
    expect(pendingOff.getAttribute('aria-checked')).toBe('false');

    const alert = await screen.findByRole('alert');
    expect(screen.getByRole('button', { name: 'Reviews' })).toBeTruthy();
    expect(pendingOff.getAttribute('aria-checked')).toBe('true');
    expect(alert.textContent).toContain('Could not save the change');
  });

  it('shows Mark as Read only for Direct Messages inside the rail and preserves standalone fallback', () => {
    const { store, unmount } = renderRail();
    fireEvent.contextMenu(screen.getByRole('button', { name: 'Direct Messages' }));
    expect(screen.getAllByRole('menu')).toHaveLength(1);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Mark as Read' }));
    expect(state.markRead).toHaveBeenCalledWith(['!dm-1:example.org']);
    expect(screen.queryByRole('menu')).toBeNull();

    // Outside RailVisibilityMenuProvider, DirectTab falls back to SectionTab's local menu.
    unmount();
    render(wrap(store, ScreenSize.Desktop, <DirectTab />));
    fireEvent.contextMenu(screen.getByRole('button', { name: 'Direct Messages' }));
    expect(screen.getByRole('menuitem', { name: 'Mark as Read' })).toBeTruthy();
    expect(screen.queryByRole('group', { name: 'Show in sidebar' })).toBeNull();
  });

  it('hides the right-clicked button optimistically while staying open and snaps both back on save failure', async () => {
    const { store, setAccountData } = renderRail();
    let resolveWrite!: () => void;
    const write = new Promise<void>((resolve) => {
      resolveWrite = resolve;
    });
    setAccountData.mockImplementationOnce(async (_type, content) => {
      await write;
      store.set(accountSettingsAtom, content);
    });

    fireEvent.contextMenu(screen.getByRole('button', { name: 'Threads' }));
    const threadsSwitch = within(screen.getByRole('menu')).getByRole('menuitemcheckbox', {
      name: 'Threads',
    });
    expect(threadsSwitch.getAttribute('aria-checked')).toBe('true');

    // Optimistic flip hides the rail button immediately before the server write resolves, while keeping the menu open.
    fireEvent.click(threadsSwitch);
    expect(threadsSwitch.getAttribute('aria-checked')).toBe('false');
    expect(screen.queryByRole('button', { name: 'Threads' })).toBeNull();
    expect(screen.getByRole('menu')).toBeTruthy();
    await act(async () => resolveWrite());
    expect(setAccountData).toHaveBeenCalledWith(
      MINDROOM_ACCOUNT_SETTINGS_EVENT_TYPE,
      expect.objectContaining({ [RAIL_BUTTON_SETTING.threads]: false })
    );
    expect(screen.queryByRole('button', { name: 'Threads' })).toBeNull();
    expect(screen.getByRole('menu')).toBeTruthy();

    // Turning back on optimistically reveals the rail button, then a rejected write snaps both switch and rail back.
    setAccountData.mockRejectedValueOnce(new Error('offline'));
    fireEvent.click(threadsSwitch);
    expect(threadsSwitch.getAttribute('aria-checked')).toBe('true');
    expect(screen.getByRole('button', { name: 'Threads' })).toBeTruthy();

    const alert = await screen.findByRole('alert');
    expect(threadsSwitch.getAttribute('aria-checked')).toBe('false');
    expect(screen.queryByRole('button', { name: 'Threads' })).toBeNull();
    expect(alert.textContent).toBe(
      'Could not save the change. Check your connection and try again.'
    );
    expect(alert.style.color).toBe(color.Critical.Main);
  });

  it('opens Settings on SidebarPage with a fresh requestId and closes the menu', () => {
    const { store } = renderRail();
    fireEvent.contextMenu(screen.getByRole('button', { name: 'Threads' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Sidebar settings…' }));
    expect(screen.queryByRole('menu')).toBeNull();
    const first = store.get(settingsModalAtom);
    expect(first?.initialPage).toBe(SettingsPages.SidebarPage);
    expect(first?.requestId).toBeTruthy();

    fireEvent.contextMenu(screen.getByRole('button', { name: 'Threads' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Sidebar settings…' }));
    const second = store.get(settingsModalAtom);
    expect(second?.initialPage).toBe(SettingsPages.SidebarPage);
    expect(second?.requestId).not.toBe(first?.requestId);
  });

  it('opens from empty rail space at click height while ignoring rail items, buttons, and portaled children', () => {
    vi.useFakeTimers();
    renderRail({ withPortal: true });
    const nav = screen.getByRole('navigation', { name: 'Main' });
    nav.getBoundingClientRect = () =>
      ({ left: 0, top: 0, right: 66, bottom: 800, width: 66, height: 800 }) as DOMRect;

    // Right-clicking Home or an unread badge inside its SidebarItem does not open the empty-rail menu.
    for (const target of [
      screen.getByRole('button', { name: 'Home' }),
      screen.getByTestId('home-badge'),
    ]) {
      const event = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
      target.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(false);
      expect(screen.queryByRole('menu')).toBeNull();
    }

    // Events bubbling through React from a portal in document.body never trigger the empty-rail menu.
    const portalInput = screen.getByRole('textbox', { name: 'Portal input' });
    const portalEvent = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
    portalInput.dispatchEvent(portalEvent);
    expect(portalEvent.defaultPrevented).toBe(false);
    expect(screen.queryByRole('menu')).toBeNull();

    fireEvent.touchStart(portalInput, { touches: [{ clientX: 200, clientY: 200 }] });
    act(() => {
      vi.advanceTimersByTime(LONG_PRESS_MS);
    });
    expect(screen.queryByRole('menu')).toBeNull();
    expect(document.documentElement.style.userSelect).toBe('');

    // Right-clicking empty space inside the rail opens the menu at click height.
    fireEvent.contextMenu(screen.getByTestId('empty-rail'), { clientX: 20, clientY: 312 });
    expect(screen.getByRole('menu')).toBeTruthy();
    expect(state.lastAnchor).toEqual({ x: 0, y: 312, width: 66, height: 0 });
    expect(screen.queryByRole('menuitem', { name: 'Mark as Read' })).toBeNull();
  });

  it('supports touch long-press, SearchTab contextMenuProps, and HelpTab rail vs top bar rules', async () => {
    vi.useFakeTimers();
    renderRail();

    const threads = screen.getByRole('button', { name: 'Threads' });
    fireEvent.touchStart(threads, { touches: [{ clientX: 30, clientY: 120 }] });
    act(() => {
      vi.advanceTimersByTime(LONG_PRESS_MS);
    });
    expect(screen.getByRole('menu')).toBeTruthy();
    const touchContext = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
    Object.defineProperty(touchContext, 'pointerType', { value: 'touch' });
    act(() => {
      threads.dispatchEvent(touchContext);
    });
    expect(screen.getByRole('menu')).toBeTruthy();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('menu')).toBeNull();

    const search = screen.getByRole('button', { name: 'Open command palette' });
    fireEvent.contextMenu(search);
    expect(search.getAttribute('data-menu-open')).toBe('true');
    expect(screen.getByRole('menu')).toBeTruthy();
    fireEvent.keyDown(document, { key: 'Escape' });

    vi.useRealTimers();
    const [railHelp, topBarHelp] = screen.getAllByRole('button', { name: 'Help & guides' });
    await act(async () => {
      fireEvent.click(railHelp!);
      await import('../../tour/HelpMenu');
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(screen.getByTestId('help-menu')).toBeTruthy();
    expect(railHelp!.getAttribute('data-menu-open')).toBe('true');

    fireEvent.contextMenu(railHelp!);
    expect(screen.queryByTestId('help-menu')).toBeNull();
    expect(screen.getByRole('menu')).toBeTruthy();
    expect(railHelp!.getAttribute('data-menu-open')).toBe('true');
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(railHelp!.getAttribute('data-menu-open')).toBeNull();

    const topBarEvent = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
    topBarHelp!.dispatchEvent(topBarEvent);
    expect(topBarEvent.defaultPrevented).toBe(false);
    expect(screen.queryByRole('menu')).toBeNull();
  });
});
