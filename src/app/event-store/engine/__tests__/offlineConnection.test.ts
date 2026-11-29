import { afterEach, expect, it, vi } from 'vitest';

const native = vi.hoisted(() => ({ enabled: false, getStatus: vi.fn(), addListener: vi.fn() }));
vi.mock('@capacitor/core', () => ({ Capacitor: { isNativePlatform: () => native.enabled } }));
vi.mock('@capacitor/network', () => ({ Network: native }));
afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
  native.enabled = false;
  native.getStatus.mockReset();
  native.addListener.mockReset();
});
it('unknown web links remain bounded and saveData overrides wifi', async () => {
  vi.stubGlobal('navigator', {
    onLine: true,
    connection: {
      type: 'wifi',
      saveData: true,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    },
  });
  const { createOfflineConnection } = await import('../offlineConnection');
  const connection = createOfflineConnection();
  expect(connection.getSnapshot()).toEqual({ connected: true, unmetered: false });
  vi.stubGlobal('navigator', { onLine: true });
  expect(createOfflineConnection().getSnapshot()).toEqual({ connected: true, unmetered: false });
});

it('assumes an unknown link is unmetered in Electron unless data saving is enabled', async () => {
  vi.stubGlobal('window', { mindroomDesktop: {} });
  vi.stubGlobal('navigator', { onLine: true });
  const { createOfflineConnection } = await import('../offlineConnection');
  const connection = createOfflineConnection();
  expect(connection.getSnapshot()).toEqual({ connected: true, unmetered: true });
  vi.stubGlobal('navigator', { onLine: true, connection: { saveData: true } });
  expect(connection.getSnapshot()).toEqual({ connected: true, unmetered: false });
});

it.each([
  { type: undefined, userAgent: 'Macintosh', unmetered: true },
  { type: 'unknown', userAgent: 'Macintosh', unmetered: true },
  { type: undefined, userAgent: 'iPhone', unmetered: false },
  { type: undefined, userAgent: 'Macintosh', mobile: true, unmetered: false },
  { type: 'cellular', userAgent: 'Macintosh', unmetered: false },
  { type: 'ethernet', userAgent: 'iPhone', unmetered: true },
])('classifies a fine-pointer browser with $userAgent on $type', async (testCase) => {
  const { type, userAgent, mobile, unmetered } = testCase;
  vi.stubGlobal('window', {
    matchMedia: (query: string) => ({ matches: query === '(pointer: fine)' }),
  });
  vi.stubGlobal('navigator', {
    onLine: true,
    userAgent,
    userAgentData: { mobile },
    connection: { type },
  });
  const { createOfflineConnection } = await import('../offlineConnection');
  expect(createOfflineConnection().getSnapshot()).toEqual({ connected: true, unmetered });
});

it('accepts a native Ethernet link', async () => {
  native.enabled = true;
  native.getStatus.mockResolvedValue({ connected: true, connectionType: 'ethernet' });
  native.addListener.mockResolvedValue({ remove: vi.fn().mockResolvedValue(undefined) });
  const { createOfflineConnection } = await import('../offlineConnection');
  const connection = createOfflineConnection();
  let updated!: () => void;
  const ready = new Promise<void>((resolve) => {
    updated = resolve;
  });
  const stop = connection.subscribe(updated);
  await ready;
  expect(connection.getSnapshot()).toEqual({ connected: true, unmetered: true });
  stop();
});

it('removes a native listener that finishes registering after unsubscribe', async () => {
  native.enabled = true;
  native.getStatus.mockResolvedValue({ connected: true, connectionType: 'wifi' });
  let resolve!: (handle: { remove: () => Promise<void> }) => void;
  native.addListener.mockReturnValue(
    new Promise((done) => {
      resolve = done;
    })
  );
  const { createOfflineConnection } = await import('../offlineConnection');
  const connection = createOfflineConnection();
  const listener = vi.fn();
  const stop = connection.subscribe(listener);
  stop();
  const remove = vi.fn().mockResolvedValue(undefined);
  resolve({ remove });
  await vi.waitFor(() => expect(remove).toHaveBeenCalledOnce());
  expect(listener).not.toHaveBeenCalled();
});
