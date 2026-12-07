import { afterEach, expect, it, vi } from 'vitest';
import type { DesktopBridge, DesktopShellEvent } from '../src/app/lib/desktopBridge';

const { exposeInMainWorld, on, invoke } = vi.hoisted(() => ({
  exposeInMainWorld: vi.fn<(name: string, bridge: DesktopBridge) => void>(),
  on: vi.fn<
    (channel: string, listener: (_event: unknown, payload: DesktopShellEvent) => void) => void
  >(),
  invoke: vi.fn(async () => ({ ok: true })),
}));
vi.mock('electron', () => ({ contextBridge: { exposeInMainWorld }, ipcRenderer: { on, invoke } }));

afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

it.each([
  ['--mindroom-desktop-access=1', true, false],
  ['--mindroom-shell-approval=1', false, true],
  ['--mindroom-quick-capture=1', false, false],
] as const)('keeps the status surface opt-in for %s', async (arg, main, shell) => {
  vi.resetModules();
  vi.stubGlobal('window', { addEventListener: vi.fn() });
  const argv = process.argv;
  try {
    process.argv = [...argv, arg];
    await import('./preload');
  } finally {
    process.argv = argv;
  }
  const bridge = exposeInMainWorld.mock.lastCall![1];
  expect(Boolean(bridge.desktopAccess)).toBe(main);
  expect(Boolean(bridge.shellApproval)).toBe(shell);
  if (main) {
    await bridge.desktopAccess!.status();
    await bridge.desktopAccess!.status('reconnect');
    expect(invoke.mock.calls).toEqual([
      ['desktop:access-status'],
      ['desktop:access-status', 'reconnect'],
    ]);
  }
  if (shell) {
    expect(Object.keys(bridge.shellApproval!)).toEqual(['status', 'decideShell']);
    await bridge.shellApproval!.status();
    expect(invoke).toHaveBeenCalledExactlyOnceWith('desktop:shell-approval-status');
  }

  const listener = vi.fn();
  bridge.onShellEvent(listener);
  const [, deliver] = on.mock.lastCall!;
  const desktopStatus = { type: 'desktop-access-status', snapshot: {} } as DesktopShellEvent;
  const approvalStatus = {
    type: 'shell-approval-status',
    pending: null,
  } satisfies DesktopShellEvent;
  deliver(undefined, desktopStatus);
  deliver(undefined, approvalStatus);
  expect(listener.mock.calls).toEqual(main ? [[desktopStatus]] : shell ? [[approvalStatus]] : []);
});
