import React, { useEffect, useState, type ReactNode } from 'react';
import { Provider, createStore } from 'jotai';
import { act, create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';
import { describe, expect, it, vi } from 'vitest';
import { settingsModalAtom } from '../../navigation/settingsModal';
import type { SettingsPageId } from '../../preferences/settingsRegistry';
import { SettingsModalRenderer } from '../../settings/SettingsModalRenderer';
import { LocalMindroomTab } from './LocalMindroomTab';

vi.mock('./LocalMindroomTab.css', () => ({ LinkIndicator: 'link-indicator' }));

// Stand-ins that show what the tab hands the rail components: the tooltip text, and the
// button's element and outline.
vi.mock('../../ui/sidebar/SidebarItem', () => ({
  SidebarItem: ({ children }: { children: ReactNode }) =>
    React.createElement('div', { 'data-rail-entry': true }, children),
  SidebarItemBadge: ({ children }: { children: ReactNode }) =>
    React.createElement('div', { 'data-badge': true }, children),
  SidebarItemTooltip: ({
    tooltip,
    children,
  }: {
    tooltip?: ReactNode;
    children: (triggerRef: () => void) => ReactNode;
  }) =>
    React.createElement(
      'div',
      { 'data-tooltip': tooltip },
      children(() => undefined)
    ),
  SidebarAvatar: ({
    as = 'div',
    outlined,
    children,
    ref,
    ...props
  }: { as?: 'button' | 'div'; outlined?: boolean; children?: ReactNode } & {
    ref?: React.Ref<HTMLElement>;
  }) => React.createElement(as, { ...props, ref, 'data-outlined': outlined }, children),
}));

vi.mock('../../ui/Modal500', () => ({
  Modal500: ({ children }: { children: ReactNode }) => children,
}));

vi.mock('../../settings/Settings', () => ({
  Settings: ({
    initialPage,
    recoveredPage,
    onActivePageChange,
    requestClose,
  }: {
    initialPage?: SettingsPageId;
    recoveredPage?: SettingsPageId;
    onActivePageChange?: (page: SettingsPageId | undefined) => void;
    requestClose: () => void;
  }) => {
    const [page, setPage] = useState(initialPage ?? recoveredPage);
    useEffect(() => {
      onActivePageChange?.(page);
    }, [page, onActivePageChange]);
    return React.createElement('button', {
      'data-settings': page,
      onClick: requestClose,
      selectChats: () => setPage('chats'),
    });
  },
}));

const render = (store = createStore()) => {
  let renderer: ReactTestRenderer | undefined;
  act(() => {
    renderer = create(
      <Provider store={store}>
        <LocalMindroomTab />
        <SettingsModalRenderer />
      </Provider>
    );
  });
  if (!renderer) throw new Error('LocalMindroomTab did not render');
  return renderer;
};

const tabButton = (renderer: ReactTestRenderer) =>
  renderer.root.find((node) => node.type === 'button' && node.props['data-outlined'] === true);

const press = (node: ReactTestInstance) => {
  act(() => {
    (node.props.onClick as () => void)();
  });
};

const settings = (renderer: ReactTestRenderer) =>
  renderer.root.find((node) => node.type === 'button' && 'data-settings' in node.props);

const selectChats = (renderer: ReactTestRenderer) => {
  act(() => {
    (settings(renderer).props.selectChats as () => void)();
  });
};

describe('LocalMindroomTab', () => {
  it('requests the Local MindRoom page with a new id on each press', () => {
    const store = createStore();
    const renderer = render(store);
    expect(store.get(settingsModalAtom)).toBeUndefined();

    press(tabButton(renderer));
    const first = store.get(settingsModalAtom);
    expect(first).toMatchObject({
      initialPage: 'mindroom.local-mindroom',
      requestId: expect.any(String),
    });
    selectChats(renderer);
    expect(settings(renderer).props['data-settings']).toBe('chats');

    press(tabButton(renderer));
    const second = store.get(settingsModalAtom);
    expect(second?.requestId).toEqual(expect.any(String));
    expect(second?.requestId).not.toBe(first?.requestId);
    expect(settings(renderer).props['data-settings']).toBe('mindroom.local-mindroom');
  });

  it('recovers the page last opened from the rail on a subsequent untargeted open', () => {
    const store = createStore();
    const renderer = render(store);
    press(tabButton(renderer));
    selectChats(renderer);
    press(settings(renderer));
    expect(store.get(settingsModalAtom)).toBeUndefined();

    act(() => {
      store.set(settingsModalAtom, {});
    });
    expect(settings(renderer).props['data-settings']).toBe('chats');
  });

  it('names the button Local MindRoom in its tooltip', () => {
    const renderer = render();

    const tooltip = renderer.root.find(
      (node) => node.type === 'div' && node.props['data-tooltip'] !== undefined
    );

    expect(tooltip.props['data-tooltip']).toBe('Local MindRoom');
  });

  it('is an outlined rail button named by the logo, without a label of its own', () => {
    const renderer = render();

    const button = tabButton(renderer);
    const logo = button.find((node) => node.type === 'img');

    expect(button.props['aria-label']).toBeUndefined();
    expect(logo.props.alt).toBe('MindRoom');
  });
});
