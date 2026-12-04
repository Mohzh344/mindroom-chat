// @vitest-environment jsdom
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import {
  focusReplyAboveTarget,
  JumpToLatestAction,
  ReplyAboveAction,
} from './RoomTimelineOverlays';

vi.mock('./RoomTimeline.css', () => ({
  ExpandAllToggle: 'ExpandAllToggle',
  FloatingAction: 'FloatingAction',
  JumpToLatestButton: 'JumpToLatestButton',
  JumpToLatestFloat: 'JumpToLatestFloat',
  JumpToLatestLabel: 'JumpToLatestLabel',
  ReplyAboveActions: 'ReplyAboveActions',
  TimelineFloat: () => 'TimelineFloat',
}));

describe('JumpToLatestAction', () => {
  let renderer: ReactTestRenderer | undefined;

  afterEach(() => {
    act(() => renderer?.unmount());
    renderer = undefined;
  });

  it('renders the dock-sharing classes, data attribute, title, and no inline bottom style', () => {
    act(() => {
      renderer = create(<JumpToLatestAction onSelect={vi.fn()} />);
    });
    const container = renderer!.root.findByProps({ 'data-jump-to-latest': '' });
    expect(container.props.className).toBe('TimelineFloat JumpToLatestFloat');
    expect(container.props.style).toBeUndefined();

    const button = renderer!.root.findByType('button');
    expect(button.props.className).toContain('FloatingAction');
    expect(button.props.className).toContain('JumpToLatestButton');
    expect(button.props.title).toBe('Jump to Latest');

    const label = renderer!.root.findByType('span');
    expect(label.props.className).toContain('JumpToLatestLabel');
    expect(label.props.children).toBe('Jump to Latest');
  });
});

describe('ReplyAboveAction', () => {
  it.each([0, undefined])(
    'View focuses the landed row and preserves its tab order (%s)',
    (tabIndex) => {
      const scroll = document.body.appendChild(document.createElement('div'));
      scroll.tabIndex = -1;
      const reply = scroll.appendChild(document.createElement('div'));
      reply.dataset.messageId = '$reply';
      if (tabIndex !== undefined) reply.tabIndex = tabIndex;
      const { unmount } = render(
        <ReplyAboveAction
          kind="finished"
          agent="Scout"
          focusFallback={scroll}
          onView={() => focusReplyAboveTarget(scroll, '$reply')}
          onDismiss={vi.fn()}
        />
      );
      try {
        const view = screen.getByRole('button', { name: 'Scout finished · View' });
        view.focus();
        fireEvent.click(view);
        expect(document.activeElement).toBe(reply);
        expect(reply.getAttribute('tabindex')).toBe(tabIndex === 0 ? '0' : '-1');
      } finally {
        unmount();
        scroll.remove();
      }
    }
  );

  it.each(['Scout finished · View', 'Dismiss reply notice'])(
    'moves focus before %s leaves the DOM',
    (label) => {
      const scroll = document.body.appendChild(document.createElement('div'));
      scroll.tabIndex = -1;
      const selected = vi.fn(() => expect(document.activeElement).toBe(scroll));
      const { unmount } = render(
        <ReplyAboveAction
          kind="finished"
          agent="Scout"
          focusFallback={scroll}
          onView={selected}
          onDismiss={selected}
        />
      );
      try {
        const button = screen.getByRole('button', { name: label });
        button.focus();
        fireEvent.click(button);
        expect(selected).toHaveBeenCalledOnce();
        expect(document.activeElement).toBe(scroll);
      } finally {
        unmount();
        scroll.remove();
      }
    }
  );
});
