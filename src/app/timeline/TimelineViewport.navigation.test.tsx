// @vitest-environment jsdom
import { createClient, Room } from 'matrix-js-sdk';
import { act, useLayoutEffect } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import {
  type TimelineEnvironment,
  useTimelineNavReceipts,
  useTimelineScrollSetup,
} from './TimelineViewport';
import { clearVirtualizerHoldOffset } from './timelineScrollLedgerController';

it('clears a core hold on Jump to Latest without relying on a bottom-pin effect', () => {
  const mx = createClient({ baseUrl: 'https://example.org', userId: '@reader:example.org' });
  const room = new Room('!harbor:example.org', mx, '@reader:example.org');
  const env = {
    mx,
    filters: {},
    settings: { hideActivity: false },
    navigateRoomThread: vi.fn(),
  } as unknown as TimelineEnvironment;
  const viewport = document.createElement('div');
  viewport.scrollTop = 3400;
  const scrollRef = { current: viewport };
  const scrollToBottomRef = { current: { count: 0, smooth: false } };
  const core = {
    _holdOffset: 3200,
    scrollOffset: 6600,
    scrollElement: viewport,
    cancelScroll: vi.fn(),
  };
  const reset = vi.fn();
  const setFocusItem = vi.fn();
  const opts = {
    atBottom: false,
    atBottomRef: { current: false },
    atLiveEndRef: { current: true },
    clearHoldOffset: () => clearVirtualizerHoldOffset(core),
    handleOpenEvent: vi.fn(),
    setAtBottom: vi.fn(),
    timelineAtLiveEnd: true,
  };

  function Probe() {
    const scroll = useTimelineScrollSetup({ scrollRef, scrollToBottomRef });
    useLayoutEffect(() => {
      scroll.widthReflowRef.current.reset = reset;
    }, [scroll.widthReflowRef]);
    const { handleJumpToLatestTap } = useTimelineNavReceipts(env, room, scroll, setFocusItem, opts);
    return (
      <button type="button" onClick={handleJumpToLatestTap}>
        Jump to Latest
      </button>
    );
  }

  // No bottom-pin effect is mounted: it can skip an already-held list end in production.
  const host = document.createElement('div');
  const root = createRoot(host);
  try {
    act(() => root.render(<Probe />));
    act(() => host.querySelector('button')!.click());
    expect(reset).toHaveBeenCalledOnce();
    expect(core._holdOffset).toBe(0);
    expect(core.scrollOffset).toBe(viewport.scrollTop);
    expect(setFocusItem).toHaveBeenCalledWith(undefined);
    expect(scrollToBottomRef.current).toEqual({ count: 1, smooth: false });
  } finally {
    act(() => root.unmount());
  }
});
