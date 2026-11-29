// @vitest-environment jsdom
import { useRef } from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { recordDeepTraceEvent } from '../diagnostics/deepTrace';
import {
  abortActiveInteractiveSwipe,
  animateSwipeElements,
  type InteractiveSwipeBegin,
  type InteractiveSwipeScene,
  isReducedMotion,
  resolveLogicalDirectionSign,
  SWIPE_PRIORITY,
  useInteractiveSwipe,
} from './interactiveSwipe';
import { isNavigationMotionActive } from './motionState';
import { completeLiveSlideHandoff, createLiveBackSwipeScene, PHONE_STAGE } from './phonePageSlide';
import { useSwipeAway } from './useSwipeAway';
import { dispatchTransitionCancel, dispatchTransitionEnd } from './__tests__/swipeTransitions';

vi.mock('../diagnostics/deepTrace', () => ({
  isDeepTraceRecording: () => true,
  recordDeepTraceEvent: vi.fn(),
}));
const trace = vi.mocked(recordDeepTraceEvent);

type Point = { clientX: number; clientY: number; identifier?: number };

const createTouchEvent = (
  type: string,
  points: Point[],
  timeStamp?: number,
  changedTouches?: Point[]
) => {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'touches', { value: points });
  if (changedTouches !== undefined) {
    Object.defineProperty(event, 'changedTouches', { value: changedTouches });
  }
  if (timeStamp !== undefined) {
    // Keep timestamps strictly positive so getEventTimeMs does not fall back to performance.now().
    Object.defineProperty(event, 'timeStamp', { value: timeStamp + 1000 });
  }
  return event;
};

const touchAt = (target: EventTarget, type: string, x: number | null, time: number, y = 200) =>
  target.dispatchEvent(
    createTouchEvent(type, x === null ? [] : [{ clientX: x, clientY: y }], time)
  );

const swipeAcrossBody = (target: Element) => {
  let allowed = true;
  act(() => {
    touchAt(target, 'touchstart', 180, 0);
    allowed = touchAt(target, 'touchmove', 320, 100);
    touchAt(target, 'touchend', null, 200);
  });
  return !allowed;
};

const flushMicrotasks = async () => {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
};

const createMockScene = (extent = 400) => {
  let resolveSettle: (() => void) | null = null;
  let deferred = false;
  const update = vi.fn();
  const commit = vi.fn();
  const cleanupSpy = vi.fn();
  const settle = vi.fn((_commit: boolean, _durationMs: number, _offset: number) => {
    if (!deferred) return Promise.resolve();
    return new Promise<void>((resolve) => {
      resolveSettle = resolve;
    });
  });

  const scene: InteractiveSwipeScene = {
    extent,
    update,
    settle,
    commit,
    cleanup: cleanupSpy,
  };

  return {
    scene,
    update,
    settle,
    commit,
    cleanup: cleanupSpy,
    deferSettle: () => {
      deferred = true;
    },
    finishSettle: async () => {
      resolveSettle?.();
      resolveSettle = null;
      await flushMicrotasks();
    },
  };
};

describe('interactiveSwipe', () => {
  const originalMatchMedia = window.matchMedia;
  const originalInnerWidth = window.innerWidth;

  beforeEach(() => {
    trace.mockClear();
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 400 });
    document.documentElement.removeAttribute('dir');
    document.documentElement.style.direction = '';
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      value: vi.fn().mockReturnValue({ matches: false }),
    });
  });

  afterEach(() => {
    cleanup();
    document.body.replaceChildren();
    document.documentElement.removeAttribute('dir');
    document.documentElement.style.direction = '';
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      value: originalMatchMedia,
    });
    Object.defineProperty(window, 'innerWidth', {
      configurable: true,
      value: originalInnerWidth,
    });
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  describe('priority arbitration and blocking', () => {
    function EdgeLayer({
      priority,
      onCommit,
      enabled = true,
      edge = 'start',
      allowBodyStart,
    }: {
      priority: number;
      onCommit: () => void;
      enabled?: boolean;
      edge?: 'start' | 'end';
      allowBodyStart?: boolean;
    }) {
      useInteractiveSwipe({
        zone: 'edge',
        edge,
        direction: 'inward',
        priority,
        enabled,
        allowBodyStart,
        onCommit,
      });
      return null;
    }

    it.each([10, 180])('gives the innermost panel priority from x=%i', (x) => {
      const drawer = vi.fn();
      const page = vi.fn();
      const panel = vi.fn();
      const panelInner = vi.fn();

      const { rerender } = render(
        <>
          <EdgeLayer priority={SWIPE_PRIORITY.DRAWER_OPEN} onCommit={drawer} />
          <EdgeLayer priority={SWIPE_PRIORITY.PAGE} onCommit={page} allowBodyStart />
          <EdgeLayer priority={SWIPE_PRIORITY.PANEL} onCommit={panel} allowBodyStart />
          <EdgeLayer priority={SWIPE_PRIORITY.PANEL_INNER} onCommit={panelInner} allowBodyStart />
        </>
      );

      const swipeRight = () => {
        act(() => {
          touchAt(document.body, 'touchstart', x, 10);
          touchAt(document.body, 'touchmove', x + 110, 40);
          touchAt(document.body, 'touchend', null, 60);
        });
      };

      swipeRight();
      expect(panelInner).toHaveBeenCalledOnce();
      expect(panel).not.toHaveBeenCalled();
      expect(page).not.toHaveBeenCalled();
      expect(drawer).not.toHaveBeenCalled();

      // Disable PANEL_INNER -> PANEL takes over
      rerender(
        <>
          <EdgeLayer priority={SWIPE_PRIORITY.DRAWER_OPEN} onCommit={drawer} />
          <EdgeLayer priority={SWIPE_PRIORITY.PAGE} onCommit={page} allowBodyStart />
          <EdgeLayer priority={SWIPE_PRIORITY.PANEL} onCommit={panel} allowBodyStart />
          <EdgeLayer
            priority={SWIPE_PRIORITY.PANEL_INNER}
            onCommit={panelInner}
            allowBodyStart
            enabled={false}
          />
        </>
      );
      swipeRight();
      expect(panel).toHaveBeenCalledOnce();
      expect(page).not.toHaveBeenCalled();
      expect(drawer).not.toHaveBeenCalled();
    });

    it('prefers later-mounted registration within the same priority tier even after enabled toggles', () => {
      const first = vi.fn();
      const second = vi.fn();

      const { rerender } = render(
        <>
          <EdgeLayer priority={SWIPE_PRIORITY.PAGE} onCommit={first} />
          <EdgeLayer priority={SWIPE_PRIORITY.PAGE} onCommit={second} />
        </>
      );

      // Toggle first off then back on: stable registration id preserves original mount order
      rerender(
        <>
          <EdgeLayer priority={SWIPE_PRIORITY.PAGE} onCommit={first} enabled={false} />
          <EdgeLayer priority={SWIPE_PRIORITY.PAGE} onCommit={second} />
        </>
      );
      rerender(
        <>
          <EdgeLayer priority={SWIPE_PRIORITY.PAGE} onCommit={first} enabled />
          <EdgeLayer priority={SWIPE_PRIORITY.PAGE} onCommit={second} />
        </>
      );

      act(() => {
        window.dispatchEvent(createTouchEvent('touchstart', [{ clientX: 10, clientY: 200 }], 10));
        window.dispatchEvent(createTouchEvent('touchmove', [{ clientX: 120, clientY: 200 }], 40));
        window.dispatchEvent(createTouchEvent('touchend', [], 60));
      });

      expect(second).toHaveBeenCalledOnce();
      expect(first).not.toHaveBeenCalled();
    });

    it('never leaks a blocked OVERLAY touch to lower-priority layers', () => {
      const overlayCommit = vi.fn();
      const pageCommit = vi.fn();
      const pageForwardCommit = vi.fn();

      function OverlayAndPage() {
        const viewerRef = useRef<HTMLDivElement>(null);
        useInteractiveSwipe({
          zone: 'edge',
          edge: 'start',
          direction: 'inward',
          priority: SWIPE_PRIORITY.OVERLAY,
          enabled: true,
          within: viewerRef,
          onCommit: overlayCommit,
        });
        useInteractiveSwipe({
          zone: 'edge',
          edge: 'start',
          direction: 'inward',
          priority: SWIPE_PRIORITY.PAGE,
          enabled: true,
          allowBodyStart: true,
          onCommit: pageCommit,
        });
        useInteractiveSwipe({
          zone: 'edge',
          edge: 'end',
          direction: 'inward',
          priority: SWIPE_PRIORITY.PAGE,
          enabled: true,
          onCommit: pageForwardCommit,
        });
        return (
          <>
            <div ref={viewerRef} data-testid="viewer" />
            <div data-testid="outside" />
          </>
        );
      }

      render(<OverlayAndPage />);

      // Touch outside viewer at start edge: blocked for OVERLAY and must NOT leak to PAGE
      const outside = screen.getByTestId('outside');
      act(() => {
        outside.dispatchEvent(createTouchEvent('touchstart', [{ clientX: 10, clientY: 200 }], 10));
        outside.dispatchEvent(createTouchEvent('touchmove', [{ clientX: 120, clientY: 200 }], 40));
        outside.dispatchEvent(createTouchEvent('touchend', [], 60));
      });
      expect(overlayCommit).not.toHaveBeenCalled();
      expect(pageCommit).not.toHaveBeenCalled();

      // Touch inside viewer at end edge: must NOT leak to PAGE forward
      const viewer = screen.getByTestId('viewer');
      expect(swipeAcrossBody(viewer)).toBe(false);
      expect(swipeAcrossBody(outside)).toBe(false);
      act(() => {
        viewer.dispatchEvent(createTouchEvent('touchstart', [{ clientX: 392, clientY: 200 }], 100));
        viewer.dispatchEvent(createTouchEvent('touchmove', [{ clientX: 280, clientY: 200 }], 140));
        viewer.dispatchEvent(createTouchEvent('touchend', [], 160));
      });
      expect(pageForwardCommit).not.toHaveBeenCalled();

      // Touch inside viewer at start edge: OVERLAY handles it
      act(() => {
        viewer.dispatchEvent(createTouchEvent('touchstart', [{ clientX: 10, clientY: 200 }], 200));
        viewer.dispatchEvent(createTouchEvent('touchmove', [{ clientX: 120, clientY: 200 }], 240));
        viewer.dispatchEvent(createTouchEvent('touchend', [], 260));
      });
      expect(overlayCommit).toHaveBeenCalledOnce();
      expect(pageCommit).not.toHaveBeenCalled();
    });

    it('lets useSwipeAway own its sheet instead of the underlying page edge or body swipe', () => {
      const sheetCommit = vi.fn();
      const pageCommit = vi.fn();

      function SheetOverPage() {
        const panelRef = useRef<HTMLDivElement>(null);
        useSwipeAway(panelRef, 'start', sheetCommit);
        useInteractiveSwipe({
          zone: 'edge',
          edge: 'start',
          direction: 'inward',
          priority: SWIPE_PRIORITY.PAGE,
          enabled: true,
          allowBodyStart: true,
          onCommit: pageCommit,
        });
        return (
          <div ref={panelRef} data-testid="sheet">
            <span data-testid="item">item</span>
          </div>
        );
      }

      render(<SheetOverPage />);
      const item = screen.getByTestId('item');

      // Swipe rightward from x=10 inside the sheet (wrong direction for closing start-edge sheet):
      // SHEET claims the touchstart so PAGE never triggers!
      act(() => {
        item.dispatchEvent(createTouchEvent('touchstart', [{ clientX: 10, clientY: 200 }], 10));
        item.dispatchEvent(createTouchEvent('touchmove', [{ clientX: 140, clientY: 200 }], 40));
        item.dispatchEvent(createTouchEvent('touchend', [], 60));
      });

      expect(swipeAcrossBody(item)).toBe(false);
      expect(sheetCommit).not.toHaveBeenCalled();
      act(() => {
        touchAt(item, 'touchstart', 180, 200);
        touchAt(item, 'touchmove', 60, 300);
        touchAt(item, 'touchend', null, 400);
      });
      expect(sheetCommit).toHaveBeenCalledOnce();
      expect(pageCommit).not.toHaveBeenCalled();
    });
  });

  describe('interactive scene lifecycle', () => {
    function InteractiveEdge({
      begin,
      allowBodyStart,
      onCommit,
      edge = 'start',
    }: {
      begin?: InteractiveSwipeBegin;
      allowBodyStart?: boolean;
      onCommit: () => void;
      edge?: 'start' | 'end';
    }) {
      useInteractiveSwipe({
        zone: 'edge',
        edge,
        direction: 'inward',
        priority: SWIPE_PRIORITY.PAGE,
        enabled: true,
        onCommit,
        begin,
        allowBodyStart,
      });
      return (
        <button data-testid="card" type="button">
          Card
        </button>
      );
    }

    it.each([10, 180])('yields a vertical scroll at x=%i without tracing a swipe', (x) => {
      const begin = vi.fn();
      const onCommit = vi.fn();
      render(<InteractiveEdge begin={begin} onCommit={onCommit} allowBodyStart />);
      const card = screen.getByTestId('card');

      act(() => {
        touchAt(card, 'touchstart', x, 10);
        touchAt(card, 'touchmove', x + 4, 30, 230);
        touchAt(card, 'touchmove', x + 180, 60, 230);
        touchAt(card, 'touchend', null, 80);
      });

      expect(begin).not.toHaveBeenCalled();
      expect(onCommit).not.toHaveBeenCalled();
      expect(trace).not.toHaveBeenCalled();
    });

    it('traces lock before begin, even if scene creation aborts the swipe', () => {
      const mock = createMockScene();
      const begin = vi.fn(() => {
        abortActiveInteractiveSwipe();
        return mock.scene;
      });
      render(<InteractiveEdge begin={begin} onCommit={vi.fn()} />);
      const card = screen.getByTestId('card');

      act(() => {
        touchAt(card, 'touchstart', 10, 10);
        touchAt(card, 'touchmove', 120, 30);
      });
      expect(mock.cleanup).toHaveBeenCalledWith(false);
      expect(mock.update).not.toHaveBeenCalled();
      expect(trace).toHaveBeenNthCalledWith(
        1,
        'navigation.interactive_swipe.lock',
        { body_start: false, has_begin: true, priority: SWIPE_PRIORITY.PAGE },
        { flush: true }
      );
      expect(trace.mock.invocationCallOrder[0]).toBeLessThan(begin.mock.invocationCallOrder[0]!);
      expect(trace).toHaveBeenCalledTimes(2);
      expect(trace).toHaveBeenLastCalledWith(
        'navigation.interactive_swipe.abort',
        { body_start: false, during_settle: false, had_scene: false },
        { flush: true }
      );
    });

    it.each([10, 180])('yields a non-cancelable move only from the body (start x=%i)', (x) => {
      const begin = vi.fn(() => null);
      const onCommit = vi.fn();
      render(<InteractiveEdge begin={begin} onCommit={onCommit} allowBodyStart />);
      const card = screen.getByTestId('card');

      act(() => {
        touchAt(card, 'touchstart', x, 0);
        fireEvent.touchMove(card, {
          cancelable: false,
          touches: [{ clientX: x + 80, clientY: 200 }],
        });
        touchAt(card, 'touchmove', x + 140, 100);
        touchAt(card, 'touchend', null, 200);
      });
      expect(begin).toHaveBeenCalledTimes(x === 10 ? 1 : 0);
      expect(onCommit).toHaveBeenCalledTimes(x === 10 ? 1 : 0);
    });

    it.each([10, 180])('yields a diagonal drag only from the body (start x=%i)', (x) => {
      const onCommit = vi.fn();
      render(<InteractiveEdge onCommit={onCommit} allowBodyStart />);
      const card = screen.getByTestId('card');
      const bodyStart = x === 180;

      act(() => {
        touchAt(card, 'touchstart', x, 0);
        expect(touchAt(card, 'touchmove', x + 12, 50, 210)).toBe(bodyStart);
        // Once yielded, even a later horizontal move by the same finger cannot claim it.
        expect(touchAt(card, 'touchmove', x + 140, 100, 210)).toBe(bodyStart);
        touchAt(card, 'touchend', null, 150);
      });
      expect(onCommit).toHaveBeenCalledTimes(bodyStart ? 0 : 1);
      if (bodyStart) expect(swipeAcrossBody(card)).toBe(true);
    });

    it.each([
      ['edge', 10, 1],
      ['body', 180, 1],
      ['RTL body', 240, -1],
    ] as const)('tracks a swipe from the %s 1:1 and commits after settling', async (_, x, sign) => {
      document.documentElement.dir = sign === 1 ? 'ltr' : 'rtl';
      const mock = createMockScene();
      mock.deferSettle();
      const begin = vi.fn(() => mock.scene);
      const onCommit = vi.fn();
      render(<InteractiveEdge begin={begin} onCommit={onCommit} allowBodyStart={x !== 10} />);
      const target = screen.getByTestId('card');
      const move = (dx: number, time: number) => touchAt(target, 'touchmove', x + dx * sign, time);

      act(() => {
        touchAt(target, 'touchstart', x, 0);
        move(10, 10);
        move(90, 20);
        move(190, 30);
      });
      expect(begin).toHaveBeenCalledExactlyOnceWith({ axisSign: sign, dirSign: sign });
      expect(mock.update.mock.calls).toEqual([
        [0, 0],
        [80, 0.2],
        [180, 0.45],
      ]);

      act(() => {
        move(210, 50);
        touchAt(target, 'touchend', null, 60);
      });
      expect(mock.update).toHaveBeenLastCalledWith(200, 0.5);
      expect(mock.settle).toHaveBeenCalledExactlyOnceWith(true, expect.any(Number), 200);
      expect(mock.commit).not.toHaveBeenCalled();
      expect(mock.cleanup).not.toHaveBeenCalled();

      expect(trace.mock.calls).toEqual([
        [
          'navigation.interactive_swipe.lock',
          { body_start: x !== 10, has_begin: true, priority: SWIPE_PRIORITY.PAGE },
          { flush: true },
        ],
        [
          'navigation.interactive_swipe.settle',
          {
            body_start: x !== 10,
            commit: true,
            duration_ms: Math.round(mock.settle.mock.calls[0]![1]),
            progress: 0.5,
          },
          { flush: true },
        ],
      ]);

      // A fresh touch while still settling must be ignored.
      act(() => {
        touchAt(target, 'touchstart', x, 70);
        move(140, 80);
      });
      expect(begin).toHaveBeenCalledOnce();

      await mock.finishSettle();
      expect(mock.commit).toHaveBeenCalledOnce();
      expect(mock.cleanup).toHaveBeenCalledWith(true);
      expect(onCommit).not.toHaveBeenCalled();
      expect(trace).toHaveBeenCalledTimes(3);
      expect(trace).toHaveBeenLastCalledWith(
        'navigation.interactive_swipe.commit',
        { body_start: x !== 10, has_scene: true },
        { flush: true }
      );
    });

    it.each([10, 180])(
      'cancels below commit threshold from x=%i without calling commit()',
      async (x) => {
        const mock = createMockScene();
        render(<InteractiveEdge begin={() => mock.scene} onCommit={vi.fn()} allowBodyStart />);
        const target = screen.getByTestId('card');

        act(() => {
          touchAt(target, 'touchstart', x, 0);
          touchAt(target, 'touchmove', x + 90, 500);
          touchAt(target, 'touchend', null, 520);
        });

        await flushMicrotasks();
        expect(mock.settle).toHaveBeenCalledWith(false, expect.any(Number), 80);
        expect(mock.commit).not.toHaveBeenCalled();
        expect(mock.cleanup).toHaveBeenCalledWith(false);
      }
    );

    it.each([
      ['<input id="target">'],
      ['<textarea id="target"></textarea>'],
      ['<select id="target"></select>'],
      ['<div contenteditable="true"><span id="target"></span></div>'],
      ['<div contenteditable=""><span id="target"></span></div>'],
      ['<div role="slider"><span id="target"></span></div>'],
      ['<canvas id="target"></canvas>'],
      ['<iframe id="target"></iframe>'],
      ['<div data-keeps-typing><span id="target"></span></div>'],
      ['<div data-no-body-swipe><span id="target"></span></div>'],
      ['<pre style="overflow-x: auto"><code id="target"></code></pre>'],
      [
        '<div style="overflow-x: scroll"><table><tbody><tr><td id="target"></td></tr></tbody></table></div>',
      ],
    ])('leaves a body swipe to %s', (html) => {
      const onCommit = vi.fn();
      const { container } = render(<InteractiveEdge onCommit={onCommit} allowBodyStart />);
      container.insertAdjacentHTML('beforeend', html);
      const scrollable = container.querySelector('[style]');
      if (scrollable)
        Object.defineProperties(scrollable, {
          clientWidth: { value: 100 },
          scrollWidth: { value: 200 },
        });
      expect(swipeAcrossBody(container.querySelector('#target')!)).toBe(false);
      expect(onCommit).not.toHaveBeenCalled();
    });

    it.each([
      ['none', false],
      ['pan-x pan-y', false],
      ['pan-y', false],
      ['pan-y pinch-zoom', false],
      ['auto', true],
      ['manipulation', true],
    ] as const)('honors an ancestor with touch-action: %s', (touchAction, allowed) => {
      const onCommit = vi.fn();
      const { container } = render(<InteractiveEdge onCommit={onCommit} allowBodyStart />);
      container.style.touchAction = touchAction;
      expect(swipeAcrossBody(screen.getByTestId('card'))).toBe(allowed);
    });

    it('lets a swipe list opt in without overriding exclusions on the rest of the path', () => {
      render(<InteractiveEdge onCommit={vi.fn()} allowBodyStart />);
      const board = document.createElement('div');
      board.innerHTML = '<div data-allow-body-swipe><div><button>Thread</button></div></div>';
      document.body.append(board);
      const list = board.firstElementChild as HTMLElement;
      const card = list.firstElementChild as HTMLElement;
      const target = card.firstElementChild!;
      list.style.touchAction = 'pan-y pinch-zoom';
      try {
        expect(swipeAcrossBody(target)).toBe(true);

        card.setAttribute('data-no-body-swipe', '');
        expect(swipeAcrossBody(target)).toBe(false);
        card.removeAttribute('data-no-body-swipe');

        card.style.touchAction = 'none';
        expect(swipeAcrossBody(target)).toBe(false);
        card.style.touchAction = 'auto';

        board.style.overflowX = 'auto';
        Object.defineProperties(board, {
          clientWidth: { value: 100 },
          scrollWidth: { value: 200 },
        });
        expect(swipeAcrossBody(target)).toBe(false);
      } finally {
        board.remove();
      }
    });

    it.each(['before', 'after'])('preserves text selected %s body touchstart', (timing) => {
      const begin = vi.fn();
      const onCommit = vi.fn();
      render(<InteractiveEdge begin={begin} onCommit={onCommit} allowBodyStart />);
      const card = screen.getByTestId('card');
      const selection = window.getSelection()!;
      if (timing === 'before') selection.selectAllChildren(card);

      act(() => {
        touchAt(card, 'touchstart', 180, 0);
        if (timing === 'after') selection.selectAllChildren(card);
        expect(touchAt(card, 'touchmove', 320, 600)).toBe(true);
        touchAt(card, 'touchend', null, 700);
      });
      expect(selection.toString()).toBe('Card');
      expect(begin).not.toHaveBeenCalled();
      expect(onCommit).not.toHaveBeenCalled();
    });

    it('cancels a fast sub-threshold flick after holding still for 250ms before touchend', async () => {
      const mock = createMockScene(400);
      render(<InteractiveEdge begin={() => mock.scene} onCommit={vi.fn()} />);

      act(() => {
        // Fast 60px move in 50ms on a 400px screen (lock at x=20, offset 60 < 35%).
        window.dispatchEvent(createTouchEvent('touchstart', [{ clientX: 10, clientY: 200 }], 100));
        window.dispatchEvent(createTouchEvent('touchmove', [{ clientX: 20, clientY: 200 }], 110));
        window.dispatchEvent(createTouchEvent('touchmove', [{ clientX: 80, clientY: 200 }], 150));
        // Hold still for 250ms before lifting -> stale flick velocity decays to 0.
        window.dispatchEvent(createTouchEvent('touchend', [], 400));
      });

      await flushMicrotasks();
      expect(mock.settle).toHaveBeenCalledWith(false, expect.any(Number), 60);
      expect(mock.commit).not.toHaveBeenCalled();
      expect(mock.cleanup).toHaveBeenCalledWith(false);
    });

    it('commits a short flick when touchend repeats the last x 16ms later', async () => {
      const mock = createMockScene(390);
      render(<InteractiveEdge begin={() => mock.scene} onCommit={vi.fn()} />);

      act(() => {
        window.dispatchEvent(
          createTouchEvent('touchstart', [{ identifier: 1, clientX: 8, clientY: 200 }], 0)
        );
        window.dispatchEvent(
          createTouchEvent('touchmove', [{ identifier: 1, clientX: 20, clientY: 200 }], 20)
        );
        window.dispatchEvent(
          createTouchEvent('touchmove', [{ identifier: 1, clientX: 72, clientY: 200 }], 110)
        );
        window.dispatchEvent(
          createTouchEvent('touchend', [], 126, [{ identifier: 1, clientX: 72, clientY: 200 }])
        );
      });

      await flushMicrotasks();
      expect(mock.settle).toHaveBeenCalledWith(true, expect.any(Number), 54);
      expect(mock.commit).toHaveBeenCalledOnce();
      expect(mock.cleanup).toHaveBeenCalledWith(true);
    });

    it('suppresses one stray click immediately after a locked drag and restores clicks next tick', () => {
      vi.useFakeTimers();
      const onClick = vi.fn();
      const mock = createMockScene(400);

      render(
        <div>
          <InteractiveEdge begin={() => mock.scene} onCommit={vi.fn()} />
          <button data-testid="btn" type="button" onClick={onClick}>
            Click
          </button>
        </div>
      );

      act(() => {
        window.dispatchEvent(createTouchEvent('touchstart', [{ clientX: 10, clientY: 200 }], 0));
        window.dispatchEvent(createTouchEvent('touchmove', [{ clientX: 90, clientY: 200 }], 200));
        window.dispatchEvent(createTouchEvent('touchend', [], 220));
      });

      const btn = screen.getByTestId('btn');
      act(() => {
        btn.click();
      });
      expect(onClick).not.toHaveBeenCalled();

      // Next click works (suppressor was one-shot)
      act(() => {
        vi.advanceTimersByTime(10);
        btn.click();
      });
      expect(onClick).toHaveBeenCalledOnce();
    });
  });

  describe('RTL and reduced motion', () => {
    it('mirrors logical start/end edges in RTL', () => {
      document.documentElement.dir = 'rtl';
      expect(resolveLogicalDirectionSign()).toBe(-1);

      const startBegin = vi.fn(() => null);
      const startCommit = vi.fn();
      const endCommit = vi.fn();

      function RtlHarness() {
        useInteractiveSwipe({
          zone: 'edge',
          edge: 'start',
          direction: 'inward',
          priority: SWIPE_PRIORITY.PAGE,
          enabled: true,
          onCommit: startCommit,
          begin: startBegin,
        });
        useInteractiveSwipe({
          zone: 'edge',
          edge: 'end',
          direction: 'inward',
          priority: SWIPE_PRIORITY.PAGE,
          enabled: true,
          onCommit: endCommit,
        });
        return null;
      }

      render(<RtlHarness />);

      // Start edge in RTL is physical RIGHT, swiping LEFT
      act(() => {
        window.dispatchEvent(createTouchEvent('touchstart', [{ clientX: 390, clientY: 200 }], 0));
        window.dispatchEvent(createTouchEvent('touchmove', [{ clientX: 290, clientY: 200 }], 50));
        window.dispatchEvent(createTouchEvent('touchend', [], 70));
      });
      expect(startBegin).toHaveBeenCalledWith({ axisSign: -1, dirSign: -1 });
      expect(startCommit).toHaveBeenCalledOnce();
      expect(endCommit).not.toHaveBeenCalled();

      // End edge in RTL is physical LEFT, swiping RIGHT
      act(() => {
        window.dispatchEvent(createTouchEvent('touchstart', [{ clientX: 10, clientY: 200 }], 100));
        window.dispatchEvent(createTouchEvent('touchmove', [{ clientX: 110, clientY: 200 }], 150));
        window.dispatchEvent(createTouchEvent('touchend', [], 170));
      });
      expect(endCommit).toHaveBeenCalledOnce();
    });

    it('skips interactive begin() and uses discrete threshold under prefers-reduced-motion', () => {
      Object.defineProperty(window, 'matchMedia', {
        configurable: true,
        value: vi.fn().mockReturnValue({ matches: true }),
      });
      expect(isReducedMotion()).toBe(true);

      const begin = vi.fn();
      const onCommit = vi.fn();

      function ReducedHarness() {
        useInteractiveSwipe({
          zone: 'edge',
          edge: 'start',
          direction: 'inward',
          priority: SWIPE_PRIORITY.PAGE,
          enabled: true,
          onCommit,
          begin,
        });
        return null;
      }

      render(<ReducedHarness />);

      act(() => {
        window.dispatchEvent(createTouchEvent('touchstart', [{ clientX: 10, clientY: 200 }], 0));
        window.dispatchEvent(createTouchEvent('touchmove', [{ clientX: 100, clientY: 200 }], 50));
        window.dispatchEvent(createTouchEvent('touchend', [], 70));
      });

      expect(begin).not.toHaveBeenCalled();
      expect(onCommit).toHaveBeenCalledOnce();
      expect(trace).toHaveBeenLastCalledWith(
        'navigation.interactive_swipe.commit',
        { body_start: false, has_scene: false },
        { flush: true }
      );
    });
  });

  describe('interruptions and abort safety', () => {
    function AbortHarness({
      scene,
      zone = 'edge',
      cancelCommits = false,
    }: {
      scene: InteractiveSwipeScene;
      zone?: 'edge' | 'element';
      cancelCommits?: boolean;
    }) {
      const ref = useRef<HTMLDivElement>(null);
      useInteractiveSwipe({
        zone,
        edge: 'start',
        direction: zone === 'edge' ? 'inward' : 'toward-edge',
        priority: zone === 'edge' ? SWIPE_PRIORITY.PAGE : SWIPE_PRIORITY.SHEET,
        enabled: true,
        elementRef: zone === 'element' ? ref : undefined,
        cancelCommits,
        onCommit: vi.fn(),
        begin: () => scene,
      });
      return <div ref={ref} data-testid="panel" />;
    }

    it('aborts immediately and cleans up when a dialog opens mid-drag', () => {
      const mock = createMockScene(400);
      render(<AbortHarness scene={mock.scene} />);

      act(() => {
        window.dispatchEvent(createTouchEvent('touchstart', [{ clientX: 10, clientY: 200 }], 0));
        window.dispatchEvent(createTouchEvent('touchmove', [{ clientX: 120, clientY: 200 }], 20));
      });

      const dialog = document.createElement('div');
      dialog.setAttribute('role', 'dialog');
      document.body.append(dialog);

      act(() => {
        window.dispatchEvent(createTouchEvent('touchmove', [{ clientX: 200, clientY: 200 }], 40));
        window.dispatchEvent(createTouchEvent('touchend', [], 60));
      });

      expect(mock.cleanup).toHaveBeenCalledWith(false);
      expect(mock.commit).not.toHaveBeenCalled();
    });

    it('aborts immediately when a second finger touches down mid-drag', () => {
      const mock = createMockScene(400);
      render(<AbortHarness scene={mock.scene} />);

      act(() => {
        window.dispatchEvent(createTouchEvent('touchstart', [{ clientX: 10, clientY: 200 }], 0));
        window.dispatchEvent(createTouchEvent('touchmove', [{ clientX: 120, clientY: 200 }], 20));
        window.dispatchEvent(
          createTouchEvent(
            'touchstart',
            [
              { clientX: 120, clientY: 200 },
              { clientX: 250, clientY: 300 },
            ],
            30
          )
        );
      });

      expect(mock.cleanup).toHaveBeenCalledWith(false);
      expect(mock.commit).not.toHaveBeenCalled();
      expect(trace).toHaveBeenCalledTimes(2);
      expect(trace).toHaveBeenLastCalledWith(
        'navigation.interactive_swipe.abort',
        { body_start: false, during_settle: false, had_scene: true },
        { flush: true }
      );
    });

    it('aborts mid-drag and mid-settle on resize and unmount without committing', async () => {
      const mock1 = createMockScene(400);
      mock1.deferSettle();
      const view = render(<AbortHarness scene={mock1.scene} />);

      act(() => {
        window.dispatchEvent(createTouchEvent('touchstart', [{ clientX: 10, clientY: 200 }], 0));
        window.dispatchEvent(createTouchEvent('touchmove', [{ clientX: 260, clientY: 200 }], 40));
        window.dispatchEvent(createTouchEvent('touchend', [], 60));
      });

      expect(isNavigationMotionActive()).toBe(true);

      // Resize mid-settle must clean up and suppress commit when settle later resolves
      act(() => {
        window.dispatchEvent(new Event('resize'));
      });
      expect(isNavigationMotionActive()).toBe(false);
      expect(mock1.cleanup).toHaveBeenCalledWith(false);
      await mock1.finishSettle();
      expect(mock1.commit).not.toHaveBeenCalled();

      // Unmount mid-drag must clean up
      const mock2 = createMockScene(400);
      view.rerender(<AbortHarness scene={mock2.scene} />);
      act(() => {
        window.dispatchEvent(createTouchEvent('touchstart', [{ clientX: 10, clientY: 200 }], 100));
        window.dispatchEvent(createTouchEvent('touchmove', [{ clientX: 120, clientY: 200 }], 120));
      });
      expect(isNavigationMotionActive()).toBe(true);
      view.unmount();
      expect(isNavigationMotionActive()).toBe(false);
      expect(mock2.cleanup).toHaveBeenCalledWith(false);
    });

    it('cancels commit and runs cleanup(false) if a higher dialog opens while settle(true) is pending', async () => {
      const mock = createMockScene(400);
      mock.deferSettle();

      function OverlayHarness() {
        const dialogRef = useRef<HTMLDivElement>(null);
        useInteractiveSwipe({
          zone: 'edge',
          edge: 'start',
          direction: 'inward',
          priority: SWIPE_PRIORITY.OVERLAY,
          enabled: true,
          within: dialogRef,
          onCommit: vi.fn(),
          begin: () => mock.scene,
        });
        return <div ref={dialogRef} role="dialog" data-testid="viewer-dialog" />;
      }

      render(<OverlayHarness />);
      const viewer = screen.getByTestId('viewer-dialog');

      act(() => {
        viewer.dispatchEvent(createTouchEvent('touchstart', [{ clientX: 10, clientY: 200 }], 100));
        viewer.dispatchEvent(createTouchEvent('touchmove', [{ clientX: 240, clientY: 200 }], 150));
        viewer.dispatchEvent(createTouchEvent('touchend', [], 170));
      });

      expect(mock.settle).toHaveBeenCalledWith(true, expect.any(Number), 220);
      expect(mock.commit).not.toHaveBeenCalled();

      // A higher dialog opens over the viewer while settle(true) is still animating.
      const higherDialog = document.createElement('div');
      higherDialog.setAttribute('role', 'dialog');
      document.body.append(higherDialog);

      await mock.finishSettle();
      expect(mock.commit).not.toHaveBeenCalled();
      expect(mock.cleanup).toHaveBeenCalledWith(false);
      higherDialog.remove();
    });

    it('aborts a pending settle(true) when two fingers touch down before it ends', async () => {
      const mock = createMockScene(400);
      mock.deferSettle();
      render(<AbortHarness scene={mock.scene} />);

      act(() => {
        window.dispatchEvent(createTouchEvent('touchstart', [{ clientX: 10, clientY: 200 }], 0));
        window.dispatchEvent(createTouchEvent('touchmove', [{ clientX: 260, clientY: 200 }], 40));
        window.dispatchEvent(createTouchEvent('touchend', [], 60));
      });
      expect(mock.settle).toHaveBeenCalledWith(true, expect.any(Number), expect.any(Number));

      // One finger alone leaves the settle be.
      act(() => {
        window.dispatchEvent(createTouchEvent('touchstart', [{ clientX: 200, clientY: 300 }], 70));
      });
      expect(mock.cleanup).not.toHaveBeenCalled();

      act(() => {
        window.dispatchEvent(
          createTouchEvent(
            'touchstart',
            [
              { clientX: 200, clientY: 300 },
              { clientX: 250, clientY: 320 },
            ],
            80
          )
        );
      });
      expect(mock.cleanup).toHaveBeenCalledTimes(1);
      expect(mock.cleanup).toHaveBeenCalledWith(false);

      await mock.finishSettle();
      expect(mock.commit).not.toHaveBeenCalled();
      expect(mock.cleanup).toHaveBeenCalledTimes(1);
      expect(trace).toHaveBeenCalledTimes(3);
      expect(trace).toHaveBeenLastCalledWith(
        'navigation.interactive_swipe.abort',
        { body_start: false, during_settle: true, had_scene: true },
        { flush: true }
      );
    });

    it('aborts a pending settle(true) at once when a dialog opens, though it closes again before the settle ends', async () => {
      const mock = createMockScene(400);
      mock.deferSettle();
      render(<AbortHarness scene={mock.scene} />);

      act(() => {
        window.dispatchEvent(createTouchEvent('touchstart', [{ clientX: 10, clientY: 200 }], 0));
        window.dispatchEvent(createTouchEvent('touchmove', [{ clientX: 260, clientY: 200 }], 40));
        window.dispatchEvent(createTouchEvent('touchend', [], 60));
      });
      expect(mock.settle).toHaveBeenCalledWith(true, expect.any(Number), expect.any(Number));
      expect(mock.cleanup).not.toHaveBeenCalled();

      const dialog = document.createElement('div');
      dialog.setAttribute('role', 'dialog');
      document.body.append(dialog);
      await flushMicrotasks();
      expect(mock.cleanup).toHaveBeenCalledTimes(1);
      expect(mock.cleanup).toHaveBeenCalledWith(false);

      // Gone again by the time the settle ends: nothing blocks then, and still nothing commits.
      dialog.remove();
      await mock.finishSettle();
      expect(mock.commit).not.toHaveBeenCalled();
      expect(mock.cleanup).toHaveBeenCalledTimes(1);
    });

    it('aborts a drag at once when the touched node leaves the document, with no further touch', async () => {
      const mock = createMockScene(400);
      render(<AbortHarness scene={mock.scene} />);
      // A row of the page, as a timeline's: not React's, so the test can take it away.
      const row = document.createElement('div');
      screen.getByTestId('panel').append(row);

      act(() => {
        row.dispatchEvent(createTouchEvent('touchstart', [{ clientX: 10, clientY: 200 }], 0));
        row.dispatchEvent(createTouchEvent('touchmove', [{ clientX: 120, clientY: 200 }], 20));
      });
      expect(mock.cleanup).not.toHaveBeenCalled();

      // Its touchmove and touchend would no longer reach the window.
      row.remove();
      await flushMicrotasks();

      expect(mock.cleanup).toHaveBeenCalledTimes(1);
      expect(mock.cleanup).toHaveBeenCalledWith(false);
      expect(mock.settle).not.toHaveBeenCalled();
      expect(mock.commit).not.toHaveBeenCalled();
    });

    it('resets edge swipe on touchcancel, but evaluates commit on element swipe with cancelCommits', async () => {
      const edgeMock = createMockScene(400);
      const { unmount } = render(<AbortHarness scene={edgeMock.scene} zone="edge" />);

      act(() => {
        window.dispatchEvent(createTouchEvent('touchstart', [{ clientX: 10, clientY: 200 }], 0));
        window.dispatchEvent(createTouchEvent('touchmove', [{ clientX: 260, clientY: 200 }], 40));
        window.dispatchEvent(createTouchEvent('touchcancel', [], 60));
      });
      await flushMicrotasks();
      expect(edgeMock.commit).not.toHaveBeenCalled();
      expect(edgeMock.cleanup).toHaveBeenCalledWith(false);
      unmount();

      const elMock = createMockScene(300);
      render(<AbortHarness scene={elMock.scene} zone="element" cancelCommits />);
      const panel = screen.getByTestId('panel');
      act(() => {
        panel.dispatchEvent(createTouchEvent('touchstart', [{ clientX: 260, clientY: 200 }], 0));
        panel.dispatchEvent(createTouchEvent('touchmove', [{ clientX: 80, clientY: 200 }], 40));
        panel.dispatchEvent(createTouchEvent('touchcancel', [], 60));
      });
      await flushMicrotasks();
      expect(elMock.commit).toHaveBeenCalledOnce();
      expect(elMock.cleanup).toHaveBeenCalledWith(true);
    });

    it('recovers from a dropped drag without touchend when a new 1-finger touchstart arrives', async () => {
      const staleMock = createMockScene(400);
      const freshMock = createMockScene(400);
      let callIndex = 0;

      function RecoverHarness() {
        useInteractiveSwipe({
          zone: 'edge',
          edge: 'start',
          direction: 'inward',
          priority: SWIPE_PRIORITY.PAGE,
          enabled: true,
          onCommit: vi.fn(),
          begin: () => {
            callIndex += 1;
            return callIndex === 1 ? staleMock.scene : freshMock.scene;
          },
        });
        return null;
      }

      render(<RecoverHarness />);

      // Start first drag and drop it with no touchend/touchcancel (simulates target removed mid-drag)
      act(() => {
        window.dispatchEvent(
          createTouchEvent('touchstart', [{ clientX: 10, clientY: 200, identifier: 1 }], 0)
        );
        window.dispatchEvent(
          createTouchEvent('touchmove', [{ clientX: 140, clientY: 200, identifier: 1 }], 30)
        );
      });
      expect(staleMock.cleanup).not.toHaveBeenCalled();

      // New 1-finger drag must clean up the stale gesture and arbitrate + commit cleanly
      act(() => {
        window.dispatchEvent(
          createTouchEvent('touchstart', [{ clientX: 10, clientY: 200, identifier: 2 }], 100)
        );
        window.dispatchEvent(
          createTouchEvent('touchmove', [{ clientX: 260, clientY: 200, identifier: 2 }], 140)
        );
        window.dispatchEvent(
          createTouchEvent('touchend', [], 160, [{ clientX: 260, clientY: 200, identifier: 2 }])
        );
      });

      await flushMicrotasks();
      expect(staleMock.cleanup).toHaveBeenCalledWith(false);
      expect(staleMock.commit).not.toHaveBeenCalled();
      expect(freshMock.commit).toHaveBeenCalledOnce();
      expect(freshMock.cleanup).toHaveBeenCalledWith(true);
    });

    it('ignores touchend for a different touch identifier', async () => {
      const mock = createMockScene(400);
      render(<AbortHarness scene={mock.scene} />);

      act(() => {
        window.dispatchEvent(
          createTouchEvent('touchstart', [{ clientX: 10, clientY: 200, identifier: 7 }], 0)
        );
        window.dispatchEvent(
          createTouchEvent('touchmove', [{ clientX: 240, clientY: 200, identifier: 7 }], 30)
        );
        // Unrelated finger identifier lifts -> must NOT settle yet
        window.dispatchEvent(
          createTouchEvent('touchend', [{ clientX: 240, clientY: 200, identifier: 7 }], 40, [
            { clientX: 300, clientY: 300, identifier: 99 },
          ])
        );
      });

      expect(mock.settle).not.toHaveBeenCalled();

      act(() => {
        window.dispatchEvent(
          createTouchEvent('touchend', [], 60, [{ clientX: 240, clientY: 200, identifier: 7 }])
        );
      });
      await flushMicrotasks();
      expect(mock.commit).toHaveBeenCalledOnce();
    });

    it('cancels CSS transitions on mid-settle resize abort and never re-applies finalFrame', async () => {
      const target = document.createElement('div');
      document.body.append(target);
      const animateSpy = vi.fn();
      target.animate = animateSpy;

      const commit = vi.fn();
      const cleanupScene = vi.fn(() => {
        target.style.translate = '';
      });
      const scene: InteractiveSwipeScene = {
        extent: 400,
        update: (offsetPx) => {
          target.style.translate = `${offsetPx}px 0`;
        },
        settle: (shouldCommit, durationMs, currentOffsetPx) =>
          animateSwipeElements(
            [
              {
                element: target,
                keyframes: [
                  { translate: `${currentOffsetPx}px 0` },
                  { translate: shouldCommit ? '400px 0' : '0px 0' },
                ],
              },
            ],
            durationMs
          ),
        commit,
        cleanup: cleanupScene,
      };

      render(<AbortHarness scene={scene} />);

      act(() => {
        window.dispatchEvent(createTouchEvent('touchstart', [{ clientX: 10, clientY: 200 }], 0));
        window.dispatchEvent(createTouchEvent('touchmove', [{ clientX: 260, clientY: 200 }], 40));
        window.dispatchEvent(createTouchEvent('touchend', [], 60));
      });

      expect(animateSpy).not.toHaveBeenCalled();
      expect(target.style.transition).toContain('translate');
      expect(target.style.transition).toContain('cubic-bezier(0.2, 0, 0, 1)');

      // Abort mid-settle via resize: must restore transition immediately and clear inline styles
      act(() => {
        window.dispatchEvent(new Event('resize'));
      });
      expect(target.style.transition).toBe('');
      expect(cleanupScene).toHaveBeenCalledWith(false);
      expect(target.style.translate).toBe('');

      // Even if a late transitionend fires, finalFrame must NOT be written and commit must not run
      dispatchTransitionEnd(target, 'translate');
      await flushMicrotasks();
      expect(target.style.translate).toBe('');
      expect(commit).not.toHaveBeenCalled();
    });

    it('aborts a hung settle via watchdog timeout and catches settle rejections cleanly', async () => {
      vi.useFakeTimers();
      const hungCleanup = vi.fn();
      const hungCommit = vi.fn();
      const hungScene: InteractiveSwipeScene = {
        extent: 400,
        update: vi.fn(),
        settle: () => new Promise<void>(() => undefined),
        commit: hungCommit,
        cleanup: hungCleanup,
      };

      const view = render(<AbortHarness scene={hungScene} />);

      act(() => {
        window.dispatchEvent(createTouchEvent('touchstart', [{ clientX: 10, clientY: 200 }], 0));
        window.dispatchEvent(createTouchEvent('touchmove', [{ clientX: 260, clientY: 200 }], 40));
        window.dispatchEvent(createTouchEvent('touchend', [], 60));
      });

      expect(hungCleanup).not.toHaveBeenCalled();
      act(() => {
        vi.advanceTimersByTime(1000);
      });
      expect(hungCleanup).toHaveBeenCalledWith(false);
      expect(hungCommit).not.toHaveBeenCalled();

      // Subsequent drag works after watchdog recovery, and rejected settle cleans up cleanly
      const rejectCleanup = vi.fn();
      const rejectCommit = vi.fn();
      const rejectScene: InteractiveSwipeScene = {
        extent: 400,
        update: vi.fn(),
        settle: () => Promise.reject(new Error('settle failed')),
        commit: rejectCommit,
        cleanup: rejectCleanup,
      };
      view.rerender(<AbortHarness scene={rejectScene} />);

      act(() => {
        window.dispatchEvent(createTouchEvent('touchstart', [{ clientX: 10, clientY: 200 }], 200));
        window.dispatchEvent(createTouchEvent('touchmove', [{ clientX: 260, clientY: 200 }], 240));
        window.dispatchEvent(createTouchEvent('touchend', [], 260));
      });
      await flushMicrotasks();
      expect(rejectCommit).not.toHaveBeenCalled();
      expect(rejectCleanup).toHaveBeenCalledWith(false);
    });
  });

  describe('animateSwipeElements', () => {
    it('runs CSS transitions with !important priority, restores prior inline transition, and never calls element.animate', async () => {
      const el = document.createElement('div');
      const child = document.createElement('span');
      el.append(child);
      document.body.append(el);
      el.style.transition = 'color 120ms linear';
      const animateSpy = vi.fn();
      el.animate = animateSpy;
      let flushedState: { translate: string; transition: string } | undefined;
      const originalGetComputedStyle = window.getComputedStyle.bind(window);
      vi.spyOn(window, 'getComputedStyle').mockImplementation((target, pseudo) => {
        if (target === el) {
          flushedState = {
            translate: el.style.translate,
            transition: el.style.getPropertyValue('transition'),
          };
        }
        return originalGetComputedStyle(target, pseudo);
      });

      let settled = false;
      const done = animateSwipeElements(
        [
          {
            element: el,
            keyframes: [
              { translate: '100px 0', backgroundColor: 'rgb(0, 0, 0)' },
              { translate: '390px 0', backgroundColor: 'rgb(255, 255, 255)' },
            ],
          },
        ],
        180
      ).then(() => {
        settled = true;
      });

      expect(animateSpy).not.toHaveBeenCalled();
      expect(flushedState).toEqual({ translate: '100px', transition: 'none' });
      expect(el.style.getPropertyValue('transition')).toBe(
        'translate 180ms cubic-bezier(0.2, 0, 0, 1), background-color 180ms cubic-bezier(0.2, 0, 0, 1)'
      );
      expect(el.style.getPropertyPriority('transition')).toBe('important');
      expect(el.style.translate).toBe('390px');

      // Bubbling child events and unrelated propertyName events must be ignored
      child.dispatchEvent(
        new TransitionEvent('transitionend', { propertyName: 'translate', bubbles: true })
      );
      dispatchTransitionEnd(el, 'opacity');
      await flushMicrotasks();
      expect(settled).toBe(false);

      // Completing one of two properties keeps waiting until the second completes
      dispatchTransitionEnd(el, 'translate');
      await flushMicrotasks();
      expect(settled).toBe(false);

      dispatchTransitionEnd(el, 'background-color');
      await done;

      expect(settled).toBe(true);
      expect(el.style.translate).toBe('390px');
      expect(el.style.getPropertyValue('transition')).toBe('color 120ms linear');
      expect(el.style.getPropertyPriority('transition')).toBe('');
    });

    it('resolves no-op transitions immediately without waiting for transitionend or fallback timeout', async () => {
      vi.useFakeTimers();
      const el = document.createElement('div');
      document.body.append(el);
      el.style.transition = 'opacity 50ms linear';

      // Exact string match (e.g. user dragged 100% of extent and released)
      await animateSwipeElements(
        [{ element: el, keyframes: [{ translate: '390px 0' }, { translate: '390px 0' }] }],
        180
      );
      expect(el.style.translate).toBe('390px');
      expect(el.style.transition).toBe('opacity 50ms linear');

      // Equivalent CSSOM-normalized values ('0px 0' === '0px')
      await animateSwipeElements(
        [{ element: el, keyframes: [{ translate: '0px 0' }, { translate: '0px' }] }],
        180
      );
      expect(el.style.translate).toBe('0px');
      expect(el.style.transition).toBe('opacity 50ms linear');
    });

    it('resolves cleanly on transitioncancel without clobbering inline style and on fallback timeout', async () => {
      vi.useFakeTimers();
      const elCancel = document.createElement('div');
      const elTimeout = document.createElement('div');
      document.body.append(elCancel, elTimeout);

      const cancelDone = animateSwipeElements(
        [{ element: elCancel, keyframes: [{ opacity: '0.5' }, { opacity: '0' }] }],
        150
      );
      elCancel.style.opacity = '0.25';
      dispatchTransitionCancel(elCancel, 'opacity');
      await cancelDone;
      expect(elCancel.style.transition).toBe('');
      expect(elCancel.style.opacity).toBe('0.25');

      let timedOut = false;
      const timeoutDone = animateSwipeElements(
        [{ element: elTimeout, keyframes: [{ translate: '0px 0' }, { translate: '200px 0' }] }],
        150
      ).then(() => {
        timedOut = true;
      });
      vi.advanceTimersByTime(349);
      await flushMicrotasks();
      expect(timedOut).toBe(false);

      vi.advanceTimersByTime(1);
      await timeoutDone;
      expect(timedOut).toBe(true);
      expect(elTimeout.style.transition).toBe('');
      expect(elTimeout.style.translate).toBe('200px');
    });

    it('aborts cleanly via AbortSignal, restoring prior transition and inline styles', async () => {
      const el = document.createElement('div');
      document.body.append(el);
      el.style.transition = 'transform 100ms linear';

      const preAborted = new AbortController();
      preAborted.abort();
      await animateSwipeElements(
        [{ element: el, keyframes: [{ opacity: '0.5' }, { opacity: '0' }] }],
        150,
        preAborted.signal
      );
      expect(el.style.opacity).toBe('');
      expect(el.style.transition).toBe('transform 100ms linear');

      const controller = new AbortController();
      const done = animateSwipeElements(
        [{ element: el, keyframes: [{ opacity: '0.5' }, { opacity: '0' }] }],
        150,
        controller.signal
      );
      expect(el.style.getPropertyPriority('transition')).toBe('important');

      controller.abort();
      await done;

      // Aborted animations must restore prior transition and must not leave finalFrame inline
      expect(el.style.transition).toBe('transform 100ms linear');
      expect(el.style.getPropertyPriority('transition')).toBe('');
      expect(el.style.opacity).toBe('');
    });

    it('applies final style immediately with no transition when duration is 0 or reduced motion', async () => {
      const el = document.createElement('div');
      document.body.append(el);
      const animateSpy = vi.fn();
      el.animate = animateSpy;

      await animateSwipeElements(
        [{ element: el, keyframes: [{ opacity: '1' }, { opacity: '0' }] }],
        0
      );
      expect(animateSpy).not.toHaveBeenCalled();
      expect(el.style.transition).toBe('');
      expect(el.style.opacity).toBe('0');

      Object.defineProperty(window, 'matchMedia', {
        configurable: true,
        value: vi.fn().mockReturnValue({ matches: true }),
      });
      await animateSwipeElements(
        [{ element: el, keyframes: [{ opacity: '0' }, { opacity: '1' }] }],
        200
      );
      expect(animateSpy).not.toHaveBeenCalled();
      expect(el.style.transition).toBe('');
      expect(el.style.opacity).toBe('1');
    });
  });

  it('blocks a second edge swipe (including discrete fallback) while interactive phone slide handoff is claimed', async () => {
    const stage = document.createElement('div');
    stage.setAttribute(PHONE_STAGE, '');
    document.body.append(stage);

    const onCommit = vi.fn();
    function Harness() {
      useInteractiveSwipe({
        zone: 'edge',
        edge: 'start',
        direction: 'inward',
        priority: SWIPE_PRIORITY.PAGE,
        enabled: true,
        onCommit,
        // Simulates begin() returning null while playing/claimed.
        begin: () => null,
      });
      return null;
    }

    render(<Harness />);
    const over = document.createElement('div');
    const under = document.createElement('div');
    stage.append(under, over);
    vi.spyOn(stage, 'getBoundingClientRect').mockReturnValue({
      width: 390,
      height: 800,
      top: 0,
      left: 0,
      right: 390,
      bottom: 800,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });
    const scene = createLiveBackSwipeScene({
      enterLiveUnder: () => ({ stage, over, under, exit: () => undefined }),
      onCommit: () => undefined,
    });
    expect(scene).not.toBeNull();
    scene!.commit();

    try {
      // Swipe dispatched directly on window while handoff awaits popstate must not commit.
      act(() => {
        window.dispatchEvent(createTouchEvent('touchstart', [{ clientX: 8, clientY: 120 }], 100));
        window.dispatchEvent(createTouchEvent('touchmove', [{ clientX: 160, clientY: 120 }], 130));
        window.dispatchEvent(
          createTouchEvent('touchend', [], 160, [{ clientX: 160, clientY: 120 }])
        );
      });
      await flushMicrotasks();
      expect(onCommit).not.toHaveBeenCalled();

      // Swipe dispatched on the hold shield must also not commit.
      const shield = stage.querySelector<HTMLElement>('[data-swipe-hold-shield]');
      expect(shield).not.toBeNull();
      act(() => {
        shield!.dispatchEvent(createTouchEvent('touchstart', [{ clientX: 8, clientY: 120 }], 200));
        shield!.dispatchEvent(createTouchEvent('touchmove', [{ clientX: 160, clientY: 120 }], 230));
        shield!.dispatchEvent(
          createTouchEvent('touchend', [], 260, [{ clientX: 160, clientY: 120 }])
        );
      });
      await flushMicrotasks();
      expect(onCommit).not.toHaveBeenCalled();
    } finally {
      completeLiveSlideHandoff();
    }

    // Once handoff releases, edge swipes work normally again.
    act(() => {
      window.dispatchEvent(createTouchEvent('touchstart', [{ clientX: 8, clientY: 120 }], 300));
      window.dispatchEvent(createTouchEvent('touchmove', [{ clientX: 160, clientY: 120 }], 330));
      window.dispatchEvent(createTouchEvent('touchend', [], 360, [{ clientX: 160, clientY: 120 }]));
    });
    await flushMicrotasks();
    expect(onCommit).toHaveBeenCalledTimes(1);
    stage.remove();
  });

  it('feeds touchend lift coordinates into the release decision so a reverse on lift cancels', async () => {
    const mock = createMockScene(400);
    const onCommit = vi.fn();

    function LiftHarness() {
      useInteractiveSwipe({
        zone: 'edge',
        edge: 'start',
        direction: 'inward',
        priority: SWIPE_PRIORITY.PAGE,
        enabled: true,
        onCommit,
        begin: () => mock.scene,
      });
      return null;
    }

    render(<LiftHarness />);

    act(() => {
      window.dispatchEvent(
        createTouchEvent('touchstart', [{ identifier: 1, clientX: 8, clientY: 300 }], 0)
      );
      window.dispatchEvent(
        createTouchEvent('touchmove', [{ identifier: 1, clientX: 58, clientY: 300 }], 40)
      );
      window.dispatchEvent(
        createTouchEvent('touchend', [], 60, [{ identifier: 1, clientX: 15, clientY: 300 }])
      );
    });
    await flushMicrotasks();

    expect(mock.settle).toHaveBeenCalledWith(false, expect.any(Number), 0);
    expect(mock.commit).not.toHaveBeenCalled();
    expect(mock.cleanup).toHaveBeenCalledWith(false);
    expect(onCommit).not.toHaveBeenCalled();
  });

  it('aborts a stationary held drag immediately when a blocking dialog mounts without another touchmove', async () => {
    const mock = createMockScene(400);
    const onCommit = vi.fn();

    function HeldHarness() {
      useInteractiveSwipe({
        zone: 'edge',
        edge: 'start',
        direction: 'inward',
        priority: SWIPE_PRIORITY.PAGE,
        enabled: true,
        onCommit,
        begin: () => mock.scene,
      });
      return null;
    }

    render(<HeldHarness />);

    act(() => {
      window.dispatchEvent(createTouchEvent('touchstart', [{ clientX: 10, clientY: 200 }], 0));
      window.dispatchEvent(createTouchEvent('touchmove', [{ clientX: 220, clientY: 200 }], 40));
    });
    expect(mock.cleanup).not.toHaveBeenCalled();

    // Append a blocking dialog while the finger is held stationary (no further touchmove).
    const dialog = document.createElement('div');
    dialog.setAttribute('role', 'dialog');
    document.body.append(dialog);

    await flushMicrotasks();

    expect(mock.cleanup).toHaveBeenCalledTimes(1);
    expect(mock.cleanup).toHaveBeenCalledWith(false);

    // Removing the dialog and lifting the finger afterwards must not commit.
    dialog.remove();
    act(() => {
      window.dispatchEvent(createTouchEvent('touchend', [], 100));
    });
    await flushMicrotasks();

    expect(mock.commit).not.toHaveBeenCalled();
    expect(onCommit).not.toHaveBeenCalled();
  });

  it('avoids full-DOM overlay scans on steady-state touchmoves and unrelated DOM mutations, while aborting on overlay mount or custom isBlocked', async () => {
    const mock = createMockScene(400);
    let customBlocked = false;
    function SwipeHarness({ useCustomBlocker }: { useCustomBlocker?: boolean }) {
      useInteractiveSwipe({
        zone: 'edge',
        edge: 'start',
        direction: 'inward',
        priority: SWIPE_PRIORITY.PAGE,
        enabled: true,
        isBlocked: useCustomBlocker ? () => customBlocked : undefined,
        onCommit: vi.fn(),
        begin: () => mock.scene,
      });
      return null;
    }

    const view = render(<SwipeHarness />);

    act(() => {
      window.dispatchEvent(createTouchEvent('touchstart', [{ clientX: 10, clientY: 200 }], 0));
    });

    const querySpy = vi.spyOn(document, 'querySelectorAll');
    try {
      act(() => {
        window.dispatchEvent(createTouchEvent('touchmove', [{ clientX: 25, clientY: 200 }], 16));
        window.dispatchEvent(createTouchEvent('touchmove', [{ clientX: 120, clientY: 200 }], 32));
        window.dispatchEvent(createTouchEvent('touchmove', [{ clientX: 220, clientY: 200 }], 48));
      });

      // Unrelated DOM mutations (streaming text, typing dots, dim layer) must not trigger document-wide overlay scans.
      const unrelated = document.createElement('span');
      unrelated.textContent = 'streaming token';
      document.body.append(unrelated);
      await flushMicrotasks();

      expect(querySpy).not.toHaveBeenCalled();
      expect(mock.cleanup).not.toHaveBeenCalled();
      unrelated.remove();

      // Mounting an actual blocking overlay still triggers the scan and aborts immediately.
      const wrapper = document.createElement('div');
      const dialog = document.createElement('div');
      dialog.setAttribute('role', 'dialog');
      wrapper.append(dialog);
      document.body.append(wrapper);
      await flushMicrotasks();

      expect(mock.cleanup).toHaveBeenCalledWith(false);
      wrapper.remove();

      // Custom cheap isBlocked callback still aborts synchronously on touchmove without full-DOM scans.
      mock.cleanup.mockClear();
      querySpy.mockClear();
      view.rerender(<SwipeHarness useCustomBlocker />);
      act(() => {
        window.dispatchEvent(createTouchEvent('touchstart', [{ clientX: 10, clientY: 200 }], 100));
        window.dispatchEvent(createTouchEvent('touchmove', [{ clientX: 60, clientY: 200 }], 116));
      });
      customBlocked = true;
      act(() => {
        window.dispatchEvent(createTouchEvent('touchmove', [{ clientX: 120, clientY: 200 }], 132));
      });
      expect(mock.cleanup).toHaveBeenCalledWith(false);
      expect(querySpy).not.toHaveBeenCalled();
    } finally {
      querySpy.mockRestore();
    }
  });

  it('prevents default and clears non-collapsed selection before calling begin() on lock, while preserving collapsed carets', () => {
    const events: string[] = [];
    const mock = createMockScene(400);
    const begin = vi.fn(() => {
      events.push('begin');
      return mock.scene;
    });
    const removeAllRanges = vi.fn(() => {
      events.push('clearSelection');
    });
    let collapsed = false;
    const getSelectionSpy = vi.spyOn(window, 'getSelection').mockImplementation(
      () =>
        ({
          get isCollapsed() {
            return collapsed;
          },
          removeAllRanges,
        }) as unknown as Selection
    );

    function LockHarness() {
      useInteractiveSwipe({
        zone: 'edge',
        edge: 'start',
        direction: 'inward',
        priority: SWIPE_PRIORITY.PAGE,
        enabled: true,
        onCommit: vi.fn(),
        begin,
      });
      return null;
    }

    try {
      render(<LockHarness />);

      const lockMove = createTouchEvent('touchmove', [{ clientX: 25, clientY: 200 }], 16);
      const origPreventDefault = lockMove.preventDefault.bind(lockMove);
      lockMove.preventDefault = () => {
        events.push('preventDefault');
        origPreventDefault();
      };

      act(() => {
        window.dispatchEvent(createTouchEvent('touchstart', [{ clientX: 10, clientY: 200 }], 0));
        window.dispatchEvent(lockMove);
        window.dispatchEvent(createTouchEvent('touchcancel', [], 32));
      });

      expect(events).toEqual(['preventDefault', 'clearSelection', 'begin']);

      // Collapsed caret (e.g. inside an input) is preserved on lock.
      events.length = 0;
      removeAllRanges.mockClear();
      collapsed = true;
      act(() => {
        window.dispatchEvent(createTouchEvent('touchstart', [{ clientX: 10, clientY: 200 }], 100));
        window.dispatchEvent(createTouchEvent('touchmove', [{ clientX: 25, clientY: 200 }], 116));
        window.dispatchEvent(createTouchEvent('touchcancel', [], 132));
      });
      expect(removeAllRanges).not.toHaveBeenCalled();
    } finally {
      getSelectionSpy.mockRestore();
    }
  });
});
