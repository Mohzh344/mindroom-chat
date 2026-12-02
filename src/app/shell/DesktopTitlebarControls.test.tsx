// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { BrowserRouter, Link } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DesktopBridge } from '../lib/desktopBridge';
import { DesktopPageNavContext, type DesktopPageNav } from '../sidebar/desktopPageNavState';
import { DesktopTitlebarControls } from './DesktopTitlebarControls';

vi.mock('./DesktopTitlebarControls.css', () => ({ Controls: 'controls', Button: 'button' }));
vi.mock('../plugins/registry', () => ({
  registeredPlugins: [
    {
      id: 'example',
      pages: [{ path: 'window', Component: () => null, fillsWindow: true }],
    },
  ],
}));

const COLLAPSE = 'Collapse navigation panel';
const EXPAND = 'Expand navigation panel';
const CONTROLS = '[data-titlebar-controls]';

const setCustomTitlebar = (customTitlebar: boolean) =>
  vi.stubGlobal('mindroomDesktop', { customTitlebar } satisfies Partial<DesktopBridge>);

const frame = (pageNav: Partial<DesktopPageNav> = {}, next = '/next') => (
  <BrowserRouter>
    <DesktopPageNavContext
      value={{
        canCollapse: true,
        collapsed: false,
        setCollapsed: () => undefined,
        opening: false,
        opened: () => undefined,
        ...pageNav,
      }}
    >
      <DesktopTitlebarControls />
      <Link to={next}>Next page</Link>
    </DesktopPageNavContext>
  </BrowserRouter>
);

describe('DesktopTitlebarControls', () => {
  beforeEach(() => {
    setCustomTitlebar(true);
    vi.stubGlobal('navigation', undefined);
    window.history.replaceState({ idx: 0 }, '', '/');
  });

  afterEach(() => {
    cleanup();
    window.history.replaceState(null, '', '/');
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('renders nothing without a custom titlebar', () => {
    setCustomTitlebar(false);
    const { container } = render(<DesktopTitlebarControls />);
    expect(container.childElementCount).toBe(0);
  });

  it('marks the mounted strip for the fullscreen inset and renders three directional icons', () => {
    const { container, unmount } = render(frame());
    expect(container.querySelector(CONTROLS)?.querySelectorAll('button')).toHaveLength(3);
    for (const name of [COLLAPSE, 'Back', 'Forward']) {
      const icon = screen.getByRole('button', { name }).querySelector('svg[data-directional]');
      expect(icon).not.toBeNull();
    }
    unmount();
    expect(container.querySelector(CONTROLS)).toBeNull();
  });

  it('toggles the sidebar, labels each state, and hides the toggle on narrow windows', () => {
    const setCollapsed = vi.fn();
    const { rerender } = render(frame({ setCollapsed }));
    const collapse = screen.getByRole('button', { name: COLLAPSE });
    expect(collapse.getAttribute('aria-expanded')).toBe('true');
    expect(collapse.hasAttribute('aria-keyshortcuts')).toBe(true);
    fireEvent.click(collapse);
    expect(setCollapsed).toHaveBeenLastCalledWith(true);

    rerender(frame({ collapsed: true, setCollapsed }));
    const expand = screen.getByRole('button', { name: EXPAND });
    expect(expand.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(expand);
    expect(setCollapsed).toHaveBeenLastCalledWith(false);

    rerender(frame({ canCollapse: false }));
    expect(screen.queryByRole('button', { name: /navigation panel/i })).toBeNull();
    expect(screen.getAllByRole('button')).toHaveLength(2);
  });

  it('keeps only Back and Forward on full-window plugin pages', () => {
    render(frame({}, '/p/example/window'));
    expect(screen.getByRole('button', { name: COLLAPSE })).toBeTruthy();

    fireEvent.click(screen.getByRole('link', { name: 'Next page' }));
    expect(screen.queryByRole('button', { name: /navigation panel/i })).toBeNull();
    expect(screen.getByRole('button', { name: 'Back' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Forward' })).toBeTruthy();
  });

  it('tracks Navigation API entry changes and calls history only for enabled buttons', () => {
    const nav = Object.assign(new EventTarget(), { canGoBack: false, canGoForward: true });
    vi.stubGlobal('navigation', nav);
    const listen = vi.spyOn(nav, 'addEventListener');
    const back = vi.spyOn(window.history, 'back').mockImplementation(() => undefined);
    const forward = vi.spyOn(window.history, 'forward').mockImplementation(() => undefined);
    render(frame());
    const backButton = screen.getByRole<HTMLButtonElement>('button', { name: 'Back' });
    const forwardButton = screen.getByRole<HTMLButtonElement>('button', { name: 'Forward' });

    expect(backButton.disabled).toBe(true);
    expect(forwardButton.disabled).toBe(false);
    fireEvent.click(backButton);
    fireEvent.click(forwardButton);
    expect(back).not.toHaveBeenCalled();
    expect(forward).toHaveBeenCalledOnce();

    nav.canGoBack = true;
    nav.canGoForward = false;
    act(() => {
      nav.dispatchEvent(new Event('currententrychange'));
    });
    expect(backButton.disabled).toBe(false);
    expect(forwardButton.disabled).toBe(true);
    fireEvent.click(backButton);
    fireEvent.click(forwardButton);
    expect(back).toHaveBeenCalledOnce();
    expect(forward).toHaveBeenCalledOnce();

    fireEvent.click(screen.getByRole('link', { name: 'Next page' }));
    expect(listen).toHaveBeenCalledOnce();
  });

  it('uses the router index without the Navigation API and re-syncs on pushes and popstate', () => {
    render(frame());
    const backButton = screen.getByRole<HTMLButtonElement>('button', { name: 'Back' });
    const forwardButton = screen.getByRole<HTMLButtonElement>('button', { name: 'Forward' });
    expect(backButton.disabled).toBe(true);
    fireEvent.click(screen.getByRole('link', { name: 'Next page' }));
    expect(backButton.disabled).toBe(false);
    expect(forwardButton.disabled).toBe(true);

    // Keep the same location key so that only the popstate listener can update availability.
    window.history.replaceState({ ...window.history.state, idx: 'not a number' }, '');
    fireEvent.popState(window);
    expect(backButton.disabled).toBe(true);
    expect(forwardButton.disabled).toBe(true);
  });
});
