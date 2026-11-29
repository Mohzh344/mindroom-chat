// @vitest-environment jsdom
import React from 'react';
import { Provider, createStore } from 'jotai';
import { act as domAct, render } from '@testing-library/react';
import { act, create } from 'react-test-renderer';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ClientLayout } from './ClientLayout';
import { resolveRootRouteRedirect } from '../navigation/routeSessionGuards';
import { getActiveSession, putSession, updateSessionLastPath } from '../matrix/session/sessions';
import { ScreenSize, ScreenSizeProvider } from '../lib/hooks/useScreenSize';
import { phoneNavDrawerOpenAtom, phonePageElementAtom } from '../navigation/phoneNavDrawer';
import { clientStartupMarks } from '../lib/startupTimeline';

const client = {};

vi.mock('folds', async (importOriginal) => ({
  ...(await importOriginal<typeof import('folds')>()),
  Box: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
}));
vi.mock('../matrix/hooks/useMatrixClient', () => ({ useMatrixClient: () => client }));
// The notice places are tested in ui/noticeSlots.test.tsx; here, where the layout puts them.
vi.mock('../ui/noticeSlots', () => ({
  NoticeSlot: ({
    place,
    phone,
    covered,
  }: {
    place: string;
    phone?: boolean;
    covered?: boolean;
  }) => <i data-notice-slot={place} data-phone={phone} data-covered={covered} />,
}));
vi.mock('../matrix/session/useSessionStore', async () => {
  const sessions = await import('../matrix/session/sessions');
  return { useActiveSession: () => sessions.getActiveSession() };
});

const ROOM_PATH = '/home/!room%3Aexample.org';

const visit = async (path: string) => {
  await act(async () => {
    create(
      <MemoryRouter initialEntries={[path]}>
        <ClientLayout nav={null}>{null}</ClientLayout>
      </MemoryRouter>
    );
  });
};

afterEach(() => localStorage.clear());

describe('ClientLayout', () => {
  it('marks the signed-in shell commit, then the next frame, with the active client', async () => {
    const markStartup = vi.fn((phase: string) => phase === 'shell.committed');
    let frame: FrameRequestCallback | undefined;
    const raf = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
      frame = callback;
      return 1;
    });
    clientStartupMarks.set(client, markStartup);
    try {
      await visit(ROOM_PATH);
      expect(markStartup.mock.calls).toEqual([['shell.committed']]);
      frame?.(0);
      expect(markStartup.mock.calls).toEqual([['shell.committed'], ['shell.frame']]);
    } finally {
      clientStartupMarks.delete(client);
      raf.mockRestore();
    }
  });

  it('remembers the route a session last showed', async () => {
    putSession({
      baseUrl: 'https://matrix.example.org',
      userId: '@alice:example.org',
      deviceId: 'DEVICE',
      accessToken: 'fake',
    });
    await visit(ROOM_PATH);
    expect(getActiveSession()?.lastKnownPath).toBe(ROOM_PATH);
  });

  it('keeps the route of a session that became active without a navigation', async () => {
    putSession({
      baseUrl: 'https://matrix.example.org',
      userId: '@alice:example.org',
      deviceId: 'DEVICE',
      accessToken: 'fake',
    });
    // A new element each time, so the layout renders again; the router keeps its location.
    const page = () => (
      <MemoryRouter initialEntries={[ROOM_PATH]}>
        <ClientLayout nav={null}>{null}</ClientLayout>
      </MemoryRouter>
    );
    let renderer: ReturnType<typeof create> | undefined;
    await act(async () => {
      renderer = create(page());
    });
    // Alice logs out elsewhere in the page and Bob, already signed in, becomes active on her route.
    const bob = putSession({
      baseUrl: 'https://matrix.example.org',
      userId: '@bob:example.org',
      deviceId: 'DEVICE',
      accessToken: 'fake',
      lastKnownPath: '/home/!bobs-room%3Aexample.org',
    });
    await act(async () => {
      renderer?.update(page());
    });
    expect(getActiveSession()?.sessionId).toBe(bob.sessionId);
    expect(getActiveSession()?.lastKnownPath).toBe('/home/!bobs-room%3Aexample.org');
  });

  it('opens the last route of a session that became active without a navigation', async () => {
    putSession({
      baseUrl: 'https://matrix.example.org',
      userId: '@alice:example.org',
      deviceId: 'DEVICE',
      accessToken: 'fake',
    });
    let shown: string | undefined;
    function Shown() {
      shown = useLocation().pathname;
      return null;
    }
    const page = () => (
      <MemoryRouter initialEntries={[ROOM_PATH]}>
        <ClientLayout nav={null}>
          <Shown />
        </ClientLayout>
      </MemoryRouter>
    );
    let renderer: ReturnType<typeof create> | undefined;
    await act(async () => {
      renderer = create(page());
    });
    expect(shown).toBe(ROOM_PATH);
    // Another tab switches to Bob: this tab leaves Alice's room for Bob's last route.
    putSession({
      baseUrl: 'https://matrix.example.org',
      userId: '@bob:example.org',
      deviceId: 'DEVICE',
      accessToken: 'fake',
      lastKnownPath: '/home/!bobs-room%3Aexample.org',
    });
    await act(async () => {
      renderer?.update(page());
    });
    expect(shown).toBe('/home/!bobs-room%3Aexample.org');
  });

  it.each(['/connections', '/connections/'])(
    'keeps the earlier route through %s, which hands the tab to the portal',
    async (path) => {
      putSession({
        baseUrl: 'https://matrix.example.org',
        userId: '@alice:example.org',
        deviceId: 'DEVICE',
        accessToken: 'fake',
      });
      updateSessionLastPath(getActiveSession()!.sessionId, ROOM_PATH);
      await visit(path);
      expect(getActiveSession()?.lastKnownPath).toBe(ROOM_PATH);
      // Opening Chat's root, as Back from the portal does, returns to the room instead of the hand-off.
      expect(resolveRootRouteRedirect('https://chat.example.org/').redirectTo).toBe(ROOM_PATH);
    }
  );

  it.each(['/invite/', '/%69nvite/', '/INVITE'])(
    'never stores the bearer code of an invite link at %s',
    async (path) => {
      putSession({
        baseUrl: 'https://matrix.example.org',
        userId: '@alice:example.org',
        deviceId: 'DEVICE',
        accessToken: 'fake',
      });
      await visit(`${path}#r=%40router%3Aexample.org&c=secret-code`);
      expect(getActiveSession()?.lastKnownPath).not.toContain('secret-code');
      expect(JSON.stringify({ ...localStorage })).not.toContain('secret-code');
    }
  );

  it('binds the routed phone page below the top bar and notice, and clears it when gone', () => {
    const store = createStore();
    const layout = (size: ScreenSize) => (
      <Provider store={store}>
        <ScreenSizeProvider value={size}>
          <MemoryRouter initialEntries={[ROOM_PATH]}>
            <ClientLayout nav={<nav />} phoneTopBar={<header />}>
              <main />
            </ClientLayout>
          </MemoryRouter>
        </ScreenSizeProvider>
      </Provider>
    );
    const { container, rerender, unmount } = render(layout(ScreenSize.Mobile));
    const parts = () => [...container.firstElementChild!.children].map((el) => el.localName);
    const page = () => container.querySelector<HTMLElement>('[data-phone-page]');
    const notice = container.querySelector('[data-notice-slot="page"]');
    expect(parts()).toEqual(['header', 'i', 'div']);
    expect(page()?.contains(container.querySelector('main'))).toBe(true);
    expect(store.get(phonePageElementAtom)).toBe(page());
    expect(notice?.getAttribute('data-phone')).toBe('true');
    expect(notice?.getAttribute('data-covered')).toBe('false');

    domAct(() => store.set(phoneNavDrawerOpenAtom, true));
    expect(notice?.getAttribute('data-covered')).toBe('true');
    expect(page()?.inert).toBe(true);

    rerender(layout(ScreenSize.Desktop));
    expect(parts()).toEqual(['i', 'nav', 'div']);
    expect(store.get(phonePageElementAtom)).toBeNull();
    rerender(layout(ScreenSize.Mobile));
    expect(store.get(phonePageElementAtom)).toBe(page());
    unmount();
    expect(store.get(phonePageElementAtom)).toBeNull();
  });
});
