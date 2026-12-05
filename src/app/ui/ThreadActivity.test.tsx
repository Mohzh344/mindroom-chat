// @vitest-environment jsdom
import { createRef, type Ref } from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { collectPaneFindRanges } from '../timeline/find/timelineFindHighlights';
import { ThreadActivity, ThreadActivityFilterBarHeightContext } from './ThreadActivity';
import { Line } from './ThreadActivity.css';
import { ManualExpansionStateContext } from './manualExpansionState';
import { glassFloating } from './styles/Glass.css';

const title = 'Example activity';
const details = 'Example details';
const key = 'example-activity';
const activity = (rootRef?: Ref<HTMLDivElement>) => (
  <ThreadActivity rootRef={rootRef} icon={null} title={title} disclosureKey={key}>
    {details}
  </ThreadActivity>
);
const getToggle = () => screen.getByRole('button', { name: title });

describe('ThreadActivity', () => {
  afterEach(cleanup);

  it('applies the floating class only while the toggle controls an open panel', () => {
    render(activity());
    const toggle = getToggle();
    const panelId = toggle.getAttribute('aria-controls')!;
    expect(toggle.className).toBe(Line);
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(document.getElementById(panelId)).toBeNull();

    fireEvent.click(toggle);
    expect(toggle.classList.contains(glassFloating)).toBe(true);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(document.getElementById(panelId)).toBe(screen.getByText(details));

    fireEvent.click(toggle);
    expect(toggle.className).toBe(Line);
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(document.getElementById(panelId)).toBeNull();
  });

  it('keeps the active Find match on the answer after expanded tool details', () => {
    const { container } = render(
      <div data-message-id="$reply">
        <div data-find-searchable="body">
          <ThreadActivity icon={null} title={title}>
            <div>Arguments to read_file</div>
          </ThreadActivity>
          <p>Use read_file to inspect the log.</p>
        </div>
      </div>
    );
    fireEvent.click(getToggle());
    expect(screen.getByText('Arguments to read_file')).toBeDefined();
    const { all, activeRange } = collectPaneFindRanges(container, 'read_file', {
      eventId: '$reply',
      field: 'body',
      occurrenceInEvent: 0,
      occurrenceInField: 0,
    });
    expect(all).toHaveLength(1);
    expect(activeRange?.startContainer.parentElement).toBe(
      screen.getByText('Use read_file to inspect the log.')
    );
  });

  it('uses the measured filter-bar height only on the expanded toggle', () => {
    const room = (height: number | null) => (
      <ThreadActivityFilterBarHeightContext value={height}>
        {activity()}
      </ThreadActivityFilterBarHeightContext>
    );
    const { rerender } = render(room(52));
    const toggle = getToggle();
    const clearance = () => toggle.style.getPropertyValue('--thread-activity-filter-bar-height');
    expect(clearance()).toBe('');

    fireEvent.click(toggle);
    expect(clearance()).toBe('52px');
    rerender(room(68));
    expect(clearance()).toBe('68px');
    rerender(room(null));
    expect(clearance()).toBe('');

    rerender(room(68));
    fireEvent.click(toggle);
    expect(clearance()).toBe('');
  });

  it('forwards the root and honors cleanup when callback and object refs change', () => {
    const detach = vi.fn<() => void>();
    const callbackRef = vi.fn(() => detach);
    const objectRef = createRef<HTMLDivElement>();
    const legacyRef = vi.fn<(node: HTMLDivElement | null) => void>();
    const { container, rerender, unmount } = render(activity(callbackRef));
    const node = container.firstElementChild;
    expect(callbackRef).toHaveBeenCalledExactlyOnceWith(node);
    rerender(activity(objectRef));
    expect(detach).toHaveBeenCalledOnce();
    expect(callbackRef).toHaveBeenCalledExactlyOnceWith(node);
    expect(objectRef.current).toBe(node);
    rerender(activity(legacyRef));
    expect(objectRef.current).toBeNull();
    expect(legacyRef).toHaveBeenCalledExactlyOnceWith(node);
    unmount();
    expect(legacyRef.mock.lastCall?.[0]).toBeNull();
  });

  it.each([
    ['mid-scroll', 20, 240, 240, 180],
    ['at the bottom', 20, 600, 560, 540],
    ['near the start', 20, 40, 40, 0],
    ['unstuck', 79, 240, 240, undefined],
  ] as const)(
    'anchors the toggle on collapse only if stuck (%s)',
    (_, top, before, settled, next) => {
      const { container } = render(
        <div style={{ overflowY: 'auto' }}>
          <ManualExpansionStateContext.Provider value={new Map([[key, true]])}>
            {activity()}
          </ManualExpansionStateContext.Provider>
        </div>
      );
      const scroller = container.firstElementChild!;
      const toggle = getToggle();
      let scrollTop: number = before;
      const write = vi.fn((value: number) => {
        scrollTop = value;
      });
      Object.defineProperty(scroller, 'scrollTop', { get: () => scrollTop, set: write });
      vi.spyOn(toggle.parentElement!, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, top));
      vi.spyOn(toggle, 'getBoundingClientRect').mockImplementation(() => {
        if (toggle.getAttribute('aria-expanded') === 'true') return new DOMRect(0, 80);
        // Measuring the collapsed layout lets the browser clamp scrollTop to the new maximum.
        scrollTop = settled;
        return new DOMRect(0, top + before - settled);
      });

      fireEvent.click(toggle);
      expect(toggle.getAttribute('aria-expanded')).toBe('false');
      expect(write.mock.calls).toEqual(next === undefined ? [] : [[next]]);
      expect(scroller.scrollTop).toBe(next ?? before);
    }
  );
});
