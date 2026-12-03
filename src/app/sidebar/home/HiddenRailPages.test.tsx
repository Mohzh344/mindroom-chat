import React from 'react';
import { createStore, Provider } from 'jotai';
import { act, create } from 'react-test-renderer';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RailButtons } from '../../settings/railButtons';
import { accountSettingsAtom } from '../../matrix/hooks/useAccountSettings';
import { HiddenRailPages } from './HiddenRailPages';

const ALL: RailButtons = {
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

const state = vi.hoisted(() => ({
  offered: {} as RailButtons,
  shown: {} as RailButtons,
  hasCanvases: true,
  hasUsage: true,
  pluginTabVisible: true,
  usePluginTabState: vi.fn(),
  navigate: vi.fn(),
  openExplore: vi.fn(),
  openCreateSpace: vi.fn(),
}));

vi.mock('../../settings/railButtons', async (original) => ({
  ...(await original<typeof import('../../settings/railButtons')>()),
  useOfferedRailButtons: () => state.offered,
  useRailButtons: () => state.shown,
}));
vi.mock('../../plugins/pluginEntries', () => ({
  pluginEntries: [
    {
      id: 'example',
      version: '1.0.0',
      defaultEnabled: false,
      plugin: {
        railTabs: [
          {
            id: 'reviews',
            label: 'Reviews',
            path: 'reviews',
            icon: ({ active }: { active: boolean }) => <span data-icon-active={active} />,
            useState: () => {
              state.usePluginTabState();
              return { visible: state.pluginTabVisible };
            },
          },
        ],
      },
    },
  ],
}));
vi.mock('../rail/useOpenExplore', () => ({ useOpenExplore: () => state.openExplore }));
vi.mock('../rail/CanvasesTab', () => ({ useHasCanvases: () => state.hasCanvases }));
vi.mock('../rail/UsageTab', () => ({ useHasProviderUsage: () => state.hasUsage }));
vi.mock('../../navigation/useCreateSpaceModal', () => ({
  useOpenCreateSpaceModal: () => state.openCreateSpace,
}));
vi.mock('react-router-dom', async (original) => ({
  ...(await original<typeof import('react-router-dom')>()),
  useNavigate: () => state.navigate,
}));
vi.mock('react-i18next', async (original) => {
  const { translateFromEn } = await import('../../../test/utils/i18n');
  return {
    ...(await original<typeof import('react-i18next')>()),
    useTranslation: () => ({ t: translateFromEn, i18n: { exists: () => false } }),
  };
});
vi.mock('../../ui/MenuEntry', () => ({
  MenuEntry: ({
    label,
    onSelect,
    after,
  }: {
    label: string;
    onSelect: () => void;
    after?: React.ReactNode;
  }) => React.createElement('button', { onClick: onSelect }, label, after),
}));

const entries = (onClose = vi.fn()) => {
  let renderer!: ReturnType<typeof create>;
  act(() => {
    renderer = create(<HiddenRailPages onClose={onClose} />);
  });
  return renderer.root.findAllByType('button');
};

describe('HiddenRailPages', () => {
  afterEach(() => {
    vi.clearAllMocks();
    state.hasCanvases = true;
    state.hasUsage = true;
  });

  it('adds nothing while the rail shows every button', () => {
    state.offered = ALL;
    state.shown = ALL;
    expect(entries()).toHaveLength(0);
  });

  it('opens a hidden plugin tab after closing the menu, and drops the entry after opt-in', () => {
    state.offered = ALL;
    state.shown = ALL;
    const store = createStore();
    const onClose = vi.fn();
    const enabled = { enabledPlugins: ['example'] };
    store.set(accountSettingsAtom, enabled);
    let renderer!: ReturnType<typeof create>;
    act(() => {
      renderer = create(
        <Provider store={store}>
          <HiddenRailPages onClose={onClose} />
        </Provider>
      );
    });
    const entry = renderer.root.findByType('button');
    expect(entry.children[0]).toBe('Reviews');
    expect(entry.findByType('span').props['data-icon-active']).toBe(false);
    act(() => {
      entry.props.onClick();
    });
    expect(state.navigate).toHaveBeenCalledExactlyOnceWith('/p/example/reviews');
    expect(onClose).toHaveBeenCalledBefore(state.navigate);

    state.usePluginTabState.mockClear();
    act(() =>
      store.set(accountSettingsAtom, { ...enabled, shownPluginRailTabs: ['example/reviews'] })
    );
    expect(renderer.toJSON()).toBeNull();
    expect(state.usePluginTabState).not.toHaveBeenCalled();

    state.pluginTabVisible = false;
    act(() => store.set(accountSettingsAtom, enabled));
    expect(state.usePluginTabState).toHaveBeenCalled();
    expect(renderer.toJSON()).toBeNull();
    act(() => renderer.unmount());
    state.pluginTabVisible = true;
  });

  it('lists every hidden button in rail order, and each one opens its page', () => {
    state.offered = ALL;
    state.shown = {
      ...ALL,
      direct: false,
      threads: false,
      canvases: false,
      usage: false,
      explore: false,
      createSpace: false,
      search: false,
    };
    const onClose = vi.fn();
    const buttons = entries(onClose);
    expect(buttons.map((entry) => entry.children)).toEqual([
      ['Direct Messages'],
      ['Threads'],
      ['Canvases'],
      ['Usage'],
      ['Explore Community'],
      ['Create Space'],
    ]);
    const [direct, threads, canvases, usage, explore, createSpace] = buttons;

    act(() => {
      direct?.props.onClick();
    });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(state.navigate).toHaveBeenCalledWith('/direct/');
    act(() => {
      threads?.props.onClick();
    });
    expect(state.navigate).toHaveBeenLastCalledWith('/threads/');
    act(() => {
      canvases?.props.onClick();
    });
    expect(state.navigate).toHaveBeenLastCalledWith('/canvases/');
    act(() => {
      usage?.props.onClick();
    });
    expect(state.navigate).toHaveBeenLastCalledWith('/usage/');
    act(() => {
      explore?.props.onClick();
    });
    expect(state.openExplore).toHaveBeenCalledTimes(1);
    act(() => {
      createSpace?.props.onClick();
    });
    expect(state.openCreateSpace).toHaveBeenCalledExactlyOnceWith(undefined, {
      navigateOnCreate: false,
    });
    expect(onClose).toHaveBeenCalledTimes(6);
  });

  it('lists only the hidden buttons', () => {
    state.offered = ALL;
    state.shown = { ...ALL, canvases: false };
    expect(entries().map((entry) => entry.children)).toEqual([['Canvases']]);
    // The search field stands in for a hidden search button.
    state.shown = { ...ALL, search: false };
    expect(entries()).toHaveLength(0);
  });

  it('lists Canvases only once the account has a canvas, as the rail button does', () => {
    state.offered = ALL;
    state.shown = { ...ALL, canvases: false };
    state.hasCanvases = false;
    expect(entries()).toHaveLength(0);
    state.hasCanvases = true;
    expect(entries().map((entry) => entry.children)).toEqual([['Canvases']]);
  });

  it('lists Usage only once a runtime reports provider usage', () => {
    state.offered = ALL;
    state.shown = { ...ALL, usage: false };
    state.hasUsage = false;
    expect(entries()).toHaveLength(0);
    state.hasUsage = true;
    expect(entries().map((entry) => entry.children)).toEqual([['Usage']]);
  });

  it('offers nothing the deployment leaves out', () => {
    state.offered = {
      ...ALL,
      threads: false,
      canvases: false,
      usage: false,
      explore: false,
      createSpace: false,
    };
    state.shown = { ...state.offered, search: true };
    expect(entries()).toHaveLength(0);
  });
});
