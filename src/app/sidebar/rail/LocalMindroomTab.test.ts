import React from 'react';
import { describe, expect, it, vi } from 'vitest';
import { act, create } from 'react-test-renderer';
import { Icons } from 'folds';
import { LocalMindroomTab } from './LocalMindroomTab';

vi.mock('./LocalMindroomTab.css', () => ({
  LinkIndicator: 'link-indicator',
}));

vi.mock('../../ui/sidebar/SidebarItem', () => ({
  SidebarItem: ({ children }: { children: React.ReactNode }) =>
    React.createElement('div', null, children),
  SidebarItemBadge: ({ children }: { children: React.ReactNode }) =>
    React.createElement('div', { 'data-testid': 'mindroom-link-badge' }, children),
  SidebarItemTooltip: ({ children }: { children: (triggerRef: () => void) => React.ReactNode }) =>
    React.createElement(
      React.Fragment,
      null,
      children(() => undefined)
    ),
  SidebarAvatar: ({
    as: As = 'div',
    children,
    ref,
    ...props
  }: React.ComponentPropsWithRef<'button'> & { as?: 'button' | 'div' }) =>
    React.createElement(As, { ...props, ref }, children),
}));

describe('LocalMindroomTab', () => {
  it('renders a link badge on the local MindRoom shortcut', () => {
    let renderer!: ReturnType<typeof create>;
    act(() => {
      renderer = create(React.createElement(LocalMindroomTab));
    });

    const linkIcons = renderer.root.findAll((node) => node.props?.src === Icons.Link);
    expect(linkIcons.length).toBeGreaterThan(0);

    const logos = renderer.root.findAll((node) => node.props?.alt === 'MindRoom');
    expect(logos).toHaveLength(1);
  });
});
