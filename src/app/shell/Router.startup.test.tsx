// @vitest-environment jsdom
import { act, cleanup, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { RouterProvider } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { ClientConfigProvider } from '../config/useClientConfig';
import { putSession } from '../matrix/session/sessions';
import { PersistentParticleBackgroundProvider } from '../ui/particle-background/PersistentParticleBackground';
import { ConfigConfigLoading } from './ConfigConfig';
import { createRouter } from './Router';

// Keep the unrelated pages and startup I/O out of these navigation tests.
vi.mock('../local-mindroom/ConnectPage', () => ({
  ConnectPage: () => <p>pairing page</p>,
}));
vi.mock('../account/auth/AuthLayout', () => ({ AuthLayout: () => <p>sign-in pages</p> }));
vi.mock('../account/auth/login/Login', () => ({ Login: () => null }));
vi.mock('../account/auth/register/Register', () => ({ Register: () => null }));
vi.mock('../account/auth/reset-password/ResetPassword', () => ({ ResetPassword: () => null }));
vi.mock('./clientPages', () => ({ SignedInChrome: () => null }));
vi.mock('../room/Room', () => ({ Room: () => null }));
vi.mock('matrix-js-sdk/lib/http-api/interface', () => ({
  HttpApiEvent: { SessionLoggedOut: 'Session.logged_out' },
}));
vi.mock('../account/lifecycle/initMatrix', () => ({
  initClient: () => new Promise<never>(() => undefined),
}));
vi.mock('./SpecVersions', () => ({
  SpecVersions: ({ children }: { children: ReactNode }) => children,
}));
vi.mock('../ui/particle-background/ParticleBackground', () => ({
  MindRoomParticleBackground: () => <canvas data-testid="startup-particles" />,
}));

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  window.localStorage.clear();
  window.history.replaceState(null, '', '/');
});

it('keeps the canvas and line from config loading through the root replace into client startup', async () => {
  vi.useFakeTimers();
  const config = { splash: { loadingMessages: ['First line', 'Second line'] } };
  localStorage.setItem('io.mindroom.client-config:/config.json', JSON.stringify(config));
  putSession({
    baseUrl: 'https://example.org',
    userId: '@user:example.org',
    deviceId: 'DEVICE',
    accessToken: 'token',
  });
  const random = vi.spyOn(Math, 'random').mockReturnValue(0.1);
  const router = createRouter(config);
  const navigate = router.navigate.bind(router);
  vi.spyOn(router, 'navigate').mockImplementation(async (to, options) => {
    await new Promise<void>((resolve) => setTimeout(resolve, 1));
    if (typeof to === 'number') await navigate(to);
    else await navigate(to, options);
  });
  const startup = (children: ReactNode) => (
    <PersistentParticleBackgroundProvider>{children}</PersistentParticleBackgroundProvider>
  );
  const { rerender } = render(startup(<ConfigConfigLoading />));
  const canvas = screen.getByTestId('startup-particles');
  expect(screen.getByText('First line')).toBeTruthy();
  random.mockReturnValue(0.9);

  // Let a commit with no loading surface span a macrotask.
  rerender(startup(null));
  await act(async () => vi.advanceTimersByTimeAsync(1));
  expect(screen.getByTestId('startup-particles')).toBe(canvas);

  rerender(
    startup(
      <ClientConfigProvider value={config}>
        <RouterProvider router={router} useTransitions={false} />
      </ClientConfigProvider>
    )
  );
  expect(router.state.location.pathname).toBe('/');
  expect(screen.getByText('First line')).toBeTruthy();
  await act(async () => vi.advanceTimersByTimeAsync(1));
  expect(router.state.historyAction).toBe('REPLACE');
  expect(screen.getByRole('button', { name: 'Startup recovery options' })).toHaveProperty(
    'disabled',
    false
  );
  expect(screen.getByText('First line')).toBeTruthy();
  await act(async () => vi.advanceTimersByTimeAsync(100));
  expect(screen.getByTestId('startup-particles')).toBe(canvas);

  rerender(startup(null));
  router.dispose();
  await act(async () => vi.advanceTimersByTimeAsync(100));
  expect(screen.queryByTestId('startup-particles')).toBeNull();
  rerender(startup(<ConfigConfigLoading />));
  expect(screen.getByTestId('startup-particles')).not.toBe(canvas);
  expect(screen.getByText('Second line')).toBeTruthy();
});
