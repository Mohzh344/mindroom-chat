// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { createStore, Provider } from 'jotai';
import { MemoryRouter, useLocation } from 'react-router-dom';
import type { Room, MatrixClient } from 'matrix-js-sdk';
import type { ReactNode } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { ScreenSize, ScreenSizeProvider } from '../../lib/hooks/useScreenSize';
import { MatrixClientProvider } from '../../matrix/hooks/useMatrixClient';
import { allRoomsAtom } from '../../matrix/state/roomList';
import { RoomType } from '../../matrix/types/room';
import { ALL_THREADS_SCOPE, type AllThreadsScope } from './roomCatalog';
import { SpaceSwitcher } from './SpaceSwitcher';

vi.mock('focus-trap-react', () => ({
  FocusTrap: ({ children }: { children: ReactNode }) => children,
}));
afterEach(cleanup);

const space = {
  roomId: '!space:example.org',
  name: 'Engineering',
  getMxcAvatarUrl: () => undefined,
  getLiveTimeline: () => ({
    getState: () => ({
      getStateEvents: () => ({ getContent: () => ({ type: RoomType.Space }), getTs: () => 0 }),
    }),
  }),
} as unknown as Room;

function Pathname() {
  const { pathname } = useLocation();
  return <output>{pathname}</output>;
}

function showSwitcher(size: ScreenSize, path: string, scope: AllThreadsScope, joined = true) {
  const store = createStore();
  store.set(allRoomsAtom, { type: 'INITIALIZE', rooms: joined ? [space.roomId] : [] });
  const mx = {
    getRoom: (id: string) => (id === space.roomId ? space : null),
    getAccountData: () => undefined,
    on: vi.fn(),
    off: vi.fn(),
    removeListener: vi.fn(),
  } as unknown as MatrixClient;
  return render(
    <Provider store={store}>
      <MatrixClientProvider value={mx}>
        <ScreenSizeProvider value={size}>
          <MemoryRouter initialEntries={[path]}>
            <SpaceSwitcher
              scope={scope}
              title={scope.kind === 'space' ? 'Engineering' : 'All threads'}
            />
            <Pathname />
          </MemoryRouter>
        </ScreenSizeProvider>
      </MatrixClientProvider>
    </Provider>
  );
}

it('puts Everything first and routes there from a Space on phones', () => {
  showSwitcher(ScreenSize.Mobile, '/%21space%3Aexample.org/threads', { kind: 'space', space });
  fireEvent.click(screen.getByRole('button', { name: /Switch space/ }));
  const first = screen.getAllByRole('menuitemradio')[0]!;
  expect(first.textContent).toBe('Everything (All threads)');
  fireEvent.click(first);
  expect(screen.getByRole('status').textContent).toBe('/threads/');
});

it('routes from mobile Home to /threads/ even though Everything is checked', () => {
  showSwitcher(ScreenSize.Mobile, '/home/', ALL_THREADS_SCOPE);
  fireEvent.click(screen.getByRole('button', { name: /Switch space/ }));
  const everything = screen.getByRole('menuitemradio', { name: 'Everything (All threads)' });
  expect(everything.getAttribute('aria-checked')).toBe('true');
  fireEvent.click(everything);
  expect(screen.getByRole('status').textContent).toBe('/threads/');
});

it('keeps Everything checked and stays on /threads/ when already there on desktop', () => {
  showSwitcher(ScreenSize.Desktop, '/threads/', ALL_THREADS_SCOPE);
  fireEvent.click(screen.getByRole('button', { name: /Switch space/ }));
  const first = screen.getAllByRole('menuitemradio')[0]!;
  expect(first.getAttribute('aria-checked')).toBe('true');
  fireEvent.click(first);
  expect(screen.getByRole('status').textContent).toBe('/threads/');
});

it('shows only the heading when no Spaces are joined', () => {
  showSwitcher(ScreenSize.Desktop, '/home/', ALL_THREADS_SCOPE, false);
  expect(screen.getByText('All threads')).toBeTruthy();
  expect(screen.queryByRole('button')).toBeNull();
});
