// @vitest-environment jsdom
import { act, cleanup, render, screen } from '@testing-library/react';
import { createStore, Provider } from 'jotai';
import { afterEach, expect, it, vi } from 'vitest';
import { SyncEngineProvider } from '../../event-store/engine/engineContext';
import { prefetchSettingsAtom } from '../../event-store/engine/prefetchSettings';
import {
  CACHE_BYTE_BUDGET_PRESETS,
  type PrefetchSettings,
} from '../../event-store/engine/prefetchSettingsStorage';
import type { AccountStorageStatus } from '../../event-store/engine/roomOfflineState';
import type { SyncEngine } from '../../event-store/engine/types';
import { StorageStatusCard } from './StorageStatusCard';

vi.mock('react-i18next', async () => {
  const { translateFromEn } = await import('../../../test/utils/i18n');
  return { useTranslation: () => ({ t: translateFromEn, i18n: { language: 'en' } }) };
});
vi.mock('folds', async (importOriginal) => ({
  ...(await importOriginal<typeof import('folds')>()),
  Spinner: () => <span data-testid="spinner" />,
}));

const GIB = 1024 ** 3;
const sample: AccountStorageStatus = {
  available: true,
  writable: true,
  textBytes: 1024,
  mediaBytes: 140 * 1024 ** 2,
  configuredBudgetBytes: GIB,
  effectiveBudgetBytes: GIB,
  quotaCapped: false,
  scope: 'all-rooms',
  live: true,
  connected: true,
  unmetered: true,
  storagePaused: false,
  foregroundActive: false,
  phase: 'idle',
  cachedRooms: 2,
  eligibleRooms: 3,
};
const mount = (readStorageStatus: () => Promise<AccountStorageStatus>) => {
  const store = createStore();
  const engine = { offline: { readStorageStatus } } as SyncEngine;
  return {
    store,
    ...render(
      <Provider store={store}>
        <SyncEngineProvider engine={engine}>
          <StorageStatusCard />
        </SyncEngineProvider>
      </Provider>
    ),
  };
};

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it('loads totals, a breakdown, and coverage for rooms in scope', async () => {
  mount(async () => sample);
  expect(screen.getByText('Checking local cache…')).toBeTruthy();
  expect(screen.getByTestId('spinner')).toBeTruthy();
  expect(await screen.findByText('140 MB of 1 GB')).toBeTruthy();
  expect(screen.getByText('Message records 1 KB · Attachments 140 MB')).toBeTruthy();
  expect(screen.getByText('2 of 3 rooms cached')).toBeTruthy();
  expect(screen.getByRole('status').textContent).toBe('Idle');
  expect(screen.queryByText(/Browser storage limits/)).toBeNull();
  expect(screen.queryByTestId('spinner')).toBeNull();
});

it('clamps the meter, not the usage text, and explains the lower background budget', async () => {
  mount(async () => ({
    ...sample,
    textBytes: 0,
    mediaBytes: 1.5 * GIB,
    effectiveBudgetBytes: GIB / 2,
    quotaCapped: true,
  }));
  const bar = await screen.findByRole('progressbar', { name: 'Local cache' });
  expect(bar.getAttribute('aria-valuenow')).toBe(String(GIB));
  expect(bar.getAttribute('aria-valuemax')).toBe(String(GIB));
  expect(screen.getByText('1.5 GB of 1 GB')).toBeTruthy();
  expect(screen.getByText('Message records 0 B · Attachments 1.5 GB')).toBeTruthy();
  expect(screen.getByText('Browser storage limits history prefetch to 512 MB.')).toBeTruthy();
});

it('rounds to the next unit instead of displaying 1,024 KB', async () => {
  mount(async () => ({ ...sample, textBytes: 1024 ** 2 - 41, mediaBytes: 0 }));
  expect(await screen.findByText('1 MB of 1 GB')).toBeTruthy();
  expect(screen.getByText('Message records 1 MB · Attachments 0 B')).toBeTruthy();
});

it('shows unavailability instead of publishing misleading byte or room totals', async () => {
  mount(async () => ({ ...sample, available: false, phase: 'history' }));
  expect(await screen.findByText('Local cache is unavailable on this device.')).toBeTruthy();
  expect(screen.queryByText('History prefetch')).toBeNull();
  expect(screen.queryByRole('progressbar')).toBeNull();
  expect(screen.queryByText(/\b(?:B|KB|MB|GB) of\b/)).toBeNull();
  expect(screen.queryByText(/rooms cached/)).toBeNull();
  expect(screen.queryByTestId('spinner')).toBeNull();
});

it.each([
  [
    { writable: false, scope: 'current-room-only' },
    'Local cache is read-only — reopen the app to resume saving.',
  ],
  [{ scope: 'current-room-only', live: false }, 'Current room only'],
  [{ live: false, connected: false }, 'Waiting for sync…'],
  [{ connected: false, unmetered: false }, 'Paused while offline'],
  [{ unmetered: false, storagePaused: true }, 'Waiting for an unmetered connection'],
  [{ storagePaused: true, foregroundActive: true }, 'Paused near cache limit'],
  [{ foregroundActive: true }, 'Paused while saving a room'],
] as const)(
  'keeps the cache meter and suppresses the sync spinner for %s',
  async (patch, description) => {
    mount(async () => ({ ...sample, phase: 'recent', ...patch }));
    expect(await screen.findByText(description)).toBeTruthy();
    expect(screen.getByRole('progressbar')).toBeTruthy();
    expect(screen.queryByTestId('spinner')).toBeNull();
    if ('scope' in patch) expect(screen.queryByText(/rooms cached/)).toBeNull();
  }
);

it.each([
  ['recent', 'Saving recent messages…'],
  ['history', 'Saving older history…'],
  ['attachments', 'Saving attachments…'],
] as const)('shows an active spinner during %s', async (phase, description) => {
  mount(async () => ({ ...sample, phase }));
  expect(await screen.findByText(description)).toBeTruthy();
  expect(screen.getByTestId('spinner')).toBeTruthy();
});

it('refreshes on scope, budget and visibility changes; polls after settlement and stops on unmount', async () => {
  vi.useFakeTimers();
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
  let resolveOld!: (status: AccountStorageStatus) => void;
  const oldRead = new Promise<AccountStorageStatus>((resolve) => {
    resolveOld = resolve;
  });
  const read = vi
    .fn<() => Promise<AccountStorageStatus>>()
    .mockResolvedValue(sample)
    .mockReturnValueOnce(oldRead);
  const { store, unmount } = mount(read);
  await act(() => vi.advanceTimersByTimeAsync(9000));
  expect(read).toHaveBeenCalledOnce();

  const change = (patch: Partial<PrefetchSettings>) =>
    store.set(prefetchSettingsAtom, { ...store.get(prefetchSettingsAtom), ...patch });
  const [budget] = CACHE_BYTE_BUDGET_PRESETS;
  read.mockResolvedValueOnce({ ...sample, configuredBudgetBytes: budget });
  await act(async () => change({ cacheBudgetBytes: budget }));
  expect(read).toHaveBeenCalledTimes(2);
  expect(screen.getByText('140 MB of 512 MB')).toBeTruthy();
  read.mockResolvedValue({ ...sample, configuredBudgetBytes: budget, scope: 'current-room-only' });
  await act(async () => change({ prefetchScope: 'current-room-only' }));
  expect(read).toHaveBeenCalledTimes(3);
  await act(async () => resolveOld(sample));
  expect(screen.getByRole('status').textContent).toBe('Current room only');

  await act(() => vi.advanceTimersByTimeAsync(2999));
  expect(read).toHaveBeenCalledTimes(3);
  await act(() => vi.advanceTimersByTimeAsync(1));
  expect(read).toHaveBeenCalledTimes(4);
  hidden.mockReturnValue(true);
  act(() => {
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await act(() => vi.advanceTimersByTimeAsync(9000));
  expect(read).toHaveBeenCalledTimes(4);
  hidden.mockReturnValue(false);
  await act(async () => {
    document.dispatchEvent(new Event('visibilitychange'));
  });
  expect(read).toHaveBeenCalledTimes(5);
  unmount();
  await act(() => vi.advanceTimersByTimeAsync(9000));
  expect(read).toHaveBeenCalledTimes(5);
});

it.each(['hidden', 'visible'])(
  'ignores an interrupted read that settles while the tab is %s and refreshes on return',
  async (whenStaleSettles) => {
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
    const changeVisibility = (value: boolean) => {
      hidden.mockReturnValue(value);
      document.dispatchEvent(new Event('visibilitychange'));
    };
    let resolveStale!: (status: AccountStorageStatus) => void;
    const stale = new Promise<AccountStorageStatus>((resolve) => {
      resolveStale = resolve;
    });
    const read = vi
      .fn<() => Promise<AccountStorageStatus>>()
      .mockReturnValueOnce(stale)
      .mockResolvedValue({ ...sample, phase: 'attachments' });
    mount(read);
    act(() => changeVisibility(true));
    if (whenStaleSettles === 'hidden') await act(async () => resolveStale(sample));
    expect(read).toHaveBeenCalledOnce();
    expect(screen.getByText('Checking local cache…')).toBeTruthy();

    await act(async () => changeVisibility(false));
    expect(read).toHaveBeenCalledTimes(2);
    if (whenStaleSettles === 'visible') await act(async () => resolveStale(sample));
    expect(screen.getByText('Saving attachments…')).toBeTruthy();
  }
);
