// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { createStore, Provider } from 'jotai';
import { useState } from 'react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { accountSettingsAtom } from '../../matrix/hooks/useAccountSettings';
import type { PluginRailTabState } from '../../plugins/railTabs';
import { PluginRailTabs } from './PluginRailTabs';

const { control, reportBoundaryError } = vi.hoisted(() => ({
  control: {
    setState: undefined as ((state: PluginRailTabState) => void) | undefined,
    stateRead: vi.fn(),
  },
  reportBoundaryError: vi.fn(),
}));

vi.mock('../../plugins/pluginConfig', () => ({ usePluginClientConfig: () => undefined }));
vi.mock('../../bug-reports/error-reporting/errorReporting', () => ({ reportBoundaryError }));
vi.mock('../../plugins/pluginEntries', () => {
  const icon = ({ active }: { active: boolean }) => <span data-icon-active={active} />;
  return {
    pluginEntries: [
      {
        id: 'example',
        version: '1.0.0',
        plugin: {
          railTabs: [
            { id: 'root', label: 'Example', icon, useState: useRootTabState },
            { id: 'items', path: 'items', label: 'Items', icon },
          ],
        },
      },
      {
        id: 'broken',
        version: '2.0.0',
        plugin: {
          railTabs: [
            {
              id: 'state',
              label: 'Broken state',
              icon,
              useState: () => {
                throw new Error('bad state');
              },
            },
            {
              id: 'icon',
              label: 'Broken icon',
              icon: () => {
                throw new Error('bad icon');
              },
            },
          ],
        },
      },
    ],
  };
});

function useRootTabState() {
  control.stateRead();
  const [state, setState] = useState<PluginRailTabState>({ visible: false });
  control.setState = setState;
  return state;
}

function Address() {
  return <output>{useLocation().pathname}</output>;
}

function renderTabs(
  path: string,
  shownPluginRailTabs: string[] = ['example/root', 'example/items']
) {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const store = createStore();
  store.set(accountSettingsAtom, { shownPluginRailTabs });
  render(
    <Provider store={store}>
      <MemoryRouter initialEntries={[path]}>
        <PluginRailTabs />
        <Address />
      </MemoryRouter>
    </Provider>
  );
  return store;
}

const button = (name: string) => screen.getByRole('button', { name });

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  reportBoundaryError.mockClear();
  control.stateRead.mockClear();
});

describe('PluginRailTabs', () => {
  it('defaults to hidden, without calling a plugin state hook even on the active page', () => {
    const store = renderTabs('/p/example', []);
    expect(screen.queryByRole('button', { name: 'Example' })).toBeNull();
    expect(control.stateRead).not.toHaveBeenCalled();

    act(() => store.set(accountSettingsAtom, { shownPluginRailTabs: ['example/root'] }));
    expect(button('Example').getAttribute('aria-current')).toBe('page');
    expect(control.stateRead).toHaveBeenCalled();
  });

  it('reveals on plugin state, shows a dot, and stays visible after opening the page', () => {
    renderTabs('/home');
    expect(screen.queryByRole('button', { name: 'Example' })).toBeNull();
    act(() => control.setState?.({ dot: true }));
    const tab = button('Example');
    expect(
      tab
        .closest('[data-sidebar-item]')
        ?.querySelector('[data-plugin-rail-dot]')
        ?.getAttribute('aria-hidden')
    ).toBe('true');
    fireEvent.click(tab);
    expect(screen.getByRole('status').textContent).toBe('/p/example');
    act(() => control.setState?.({ visible: false }));
    expect(button('Example').getAttribute('aria-current')).toBe('page');
    expect(document.querySelector('[data-plugin-rail-dot]')).toBeNull();
  });

  it.each([
    ['/p/example/items/42', 'page'],
    ['/p/example/items-archive', null],
  ])(
    'keeps the root tab active on %s and matches the nested tab on a path boundary',
    (path, active) => {
      renderTabs(path);
      expect(
        button('Example').querySelector('[data-icon-active]')?.getAttribute('data-icon-active')
      ).toBe('true');
      expect(button('Items').getAttribute('aria-current')).toBe(active);
    }
  );

  it('reports broken tabs separately and still opens another tab', () => {
    renderTabs('/home', ['broken/state', 'broken/icon', 'example/items']);
    expect(screen.queryAllByRole('button', { name: /broken/i })).toEqual([]);
    expect(reportBoundaryError).toHaveBeenCalledTimes(2);
    for (const problem of ['state', 'icon']) {
      expect(reportBoundaryError).toHaveBeenCalledWith(
        expect.objectContaining({ message: `[plugin broken@2.0.0] bad ${problem}` }),
        expect.any(String)
      );
    }
    fireEvent.click(button('Items'));
    expect(screen.getByRole('status').textContent).toBe('/p/example/items');
  });
});
