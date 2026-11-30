import React from 'react';
import { Provider, createStore } from 'jotai';
import { act, create } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  SETTINGS_PAGE_RECOVERY_COOLDOWN_MS,
  settingsModalAtom,
  type SettingsModalState,
} from '../navigation/settingsModal';
import { SettingsPages } from '../navigation/settingsPages';
import type { SettingsPageId } from '../preferences/settingsRegistry';
import { SettingsModalRenderer } from './SettingsModalRenderer';

vi.mock('../ui/Modal500', () => ({
  Modal500: ({ children, requestClose }: { children: React.ReactNode; requestClose: () => void }) =>
    React.createElement('div', { 'data-testid': 'settings-modal', requestClose }, children),
}));

vi.mock('./Settings', () => ({
  Settings: ({
    initialPage,
    initialSetting,
    recoveredPage,
    onActivePageChange,
    requestClose,
  }: {
    initialPage?: import('../navigation/settingsPages').SettingsPage;
    initialSetting?: string;
    recoveredPage?: SettingsPageId;
    onActivePageChange: (page: SettingsPageId | undefined) => void;
    requestClose: () => void;
  }) => {
    // Settings only uses the recovered page when it mounts.
    const [mountedRecovery] = React.useState(recoveredPage);
    return React.createElement('div', {
      'data-testid': 'settings-view',
      'data-initial-page': initialPage,
      'data-initial-setting': initialSetting,
      'data-recovered-page': mountedRecovery,
      onActivePageChange,
      requestClose,
    });
  },
}));

const renderModal = async (store: ReturnType<typeof createStore>) => {
  // Inside act, the first render's effects (the store subscription among them) run before the
  // test goes on. After a bare create() React's scheduler ran them in a later task, and on a busy
  // machine that came after a close the test sends.
  let renderer!: ReturnType<typeof create>;
  await act(async () => {
    renderer = create(
      React.createElement(
        React.StrictMode,
        null,
        React.createElement(Provider, { store }, React.createElement(SettingsModalRenderer))
      )
    );
  });
  return renderer;
};

const settingsView = (renderer: Awaited<ReturnType<typeof renderModal>>) =>
  renderer.root.findByProps({ 'data-testid': 'settings-view' }).props;

const writeModal = (store: ReturnType<typeof createStore>, state: SettingsModalState | undefined) =>
  act(async () => {
    store.set(settingsModalAtom, state);
  });

const renderOnAppearance = async () => {
  const store = createStore();
  store.set(settingsModalAtom, {});
  const renderer = await renderModal(store);
  settingsView(renderer).onActivePageChange('appearance');
  return { renderer, store };
};

describe('SettingsModalRenderer', () => {
  beforeEach(() => vi.useFakeTimers({ toFake: ['Date'] }));
  afterEach(() => vi.useRealTimers());

  it('renders the shared settings modal state and closes by clearing it', async () => {
    const store = createStore();
    store.set(settingsModalAtom, {
      initialPage: SettingsPages.PrivacyPage,
    });

    const renderer = await renderModal(store);

    const view = settingsView(renderer);
    expect(view['data-initial-page']).toBe(SettingsPages.PrivacyPage);

    await act(async () => {
      view.requestClose();
    });

    expect(store.get(settingsModalAtom)).toBeUndefined();
    expect(renderer.root.findAllByProps({ 'data-testid': 'settings-modal' })).toHaveLength(0);
  });

  it('opens Settings at the setting the state names', async () => {
    const store = createStore();
    store.set(settingsModalAtom, {
      initialPage: SettingsPages.AppearancePage,
      initialSetting: 'pageZoom',
    });

    const renderer = await renderModal(store);

    const view = settingsView(renderer);
    expect(view['data-initial-page']).toBe(SettingsPages.AppearancePage);
    expect(view['data-initial-setting']).toBe('pageZoom');
  });

  it.each([
    [20_000, 'appearance'],
    [SETTINGS_PAGE_RECOVERY_COOLDOWN_MS, 'appearance'],
    [SETTINGS_PAGE_RECOVERY_COOLDOWN_MS + 1, undefined],
    [-1, undefined],
  ])('handles reopening %i ms after closing', async (elapsed, recovered) => {
    const { renderer, store } = await renderOnAppearance();
    // The selection is already older than a minute by the time Settings closes.
    vi.setSystemTime(Date.now() + SETTINGS_PAGE_RECOVERY_COOLDOWN_MS + 1);
    await act(async () => settingsView(renderer).requestClose());

    vi.setSystemTime(Date.now() + elapsed);
    await writeModal(store, {});
    expect(settingsView(renderer)['data-recovered-page']).toBe(recovered);
  });

  it('honors an explicit target and remembers it on the next close', async () => {
    const { renderer, store } = await renderOnAppearance();
    await writeModal(store, undefined);

    await writeModal(store, { initialPage: 'privacy' });
    expect(settingsView(renderer)['data-initial-page']).toBe('privacy');
    expect(settingsView(renderer)['data-recovered-page']).toBeUndefined();
    settingsView(renderer).onActivePageChange('privacy');
    await writeModal(store, undefined);
    await writeModal(store, {});
    expect(settingsView(renderer)['data-recovered-page']).toBe('privacy');
  });

  it('forgets a subpage when the next close is from the mobile menu', async () => {
    const { renderer, store } = await renderOnAppearance();
    await writeModal(store, undefined);
    await writeModal(store, {});
    expect(settingsView(renderer)['data-recovered-page']).toBe('appearance');

    settingsView(renderer).onActivePageChange(undefined);
    await writeModal(store, undefined);
    await writeModal(store, {});
    expect(settingsView(renderer)['data-recovered-page']).toBeUndefined();
  });

  it('recovers after an external close, but not on a remount within the open dialog', async () => {
    const { renderer, store } = await renderOnAppearance();
    await writeModal(store, undefined);
    await writeModal(store, {});
    expect(settingsView(renderer)['data-recovered-page']).toBe('appearance');

    await writeModal(store, { requestId: 'another-request' });
    expect(settingsView(renderer)['data-recovered-page']).toBeUndefined();
  });

  it('forgets the closed page when the renderer unmounts', async () => {
    const { renderer, store } = await renderOnAppearance();
    await writeModal(store, undefined);
    await act(async () => renderer.unmount());

    store.set(settingsModalAtom, {});
    const remounted = await renderModal(store);
    expect(settingsView(remounted)['data-recovered-page']).toBeUndefined();
  });
});
