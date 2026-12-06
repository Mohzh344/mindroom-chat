// @vitest-environment jsdom
import { act, fireEvent, render, renderHook } from '@testing-library/react';
import { Activity, createElement, type PointerEvent } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  MOUSE_REST_HOLD_MS,
  useCompactScrollFallback,
  usePointerPressOverCards,
} from './useCompactScrollFallback';

describe('useCompactScrollFallback', () => {
  const CARD = 100;

  const SECTION_HEADER = 32;
  const sectionOfRow = (id: string) => (id.startsWith('#') ? id.slice(1) : undefined);
  const sectionRowKey = (id: string) => `#${id}`;

  /** A list scrolled `scrollTop` down, with optional section headers in the order `ids`. */
  const list = (ids: string[], scrollTop: number, contentTop = 0) => {
    const view = document.createElement('div');
    document.body.append(view);
    let offset = scrollTop;
    let viewTop = 0;
    const writes: number[] = [];
    Object.defineProperty(view, 'scrollTop', {
      get: () => offset,
      set: (value: number) => {
        writes.push(value);
        offset = value;
      },
    });
    view.getBoundingClientRect = () => ({ top: viewTop, bottom: viewTop + 400 }) as DOMRect;
    const show = (shownIds: string[]) => {
      let rowTop = contentTop;
      view.replaceChildren(
        ...shownIds.map((id) => {
          const row = document.createElement('div');
          const section = sectionOfRow(id);
          if (section) row.setAttribute('data-compact-section', section);
          else row.setAttribute('data-scroll-anchor', id);
          const height = section ? SECTION_HEADER : CARD;
          const start = rowTop;
          rowTop += height;
          row.getBoundingClientRect = () => {
            const top = viewTop + start - offset;
            return { top, bottom: top + height } as DOMRect;
          };
          return row;
        })
      );
    };
    show(ids);
    return {
      view,
      show,
      writes,
      moveView: (delta: number) => {
        viewTop += delta;
      },
      /** The reader scrolls; the browser fires the scroll event at its next frame. */
      scrollBy: (delta: number) => {
        offset += delta;
      },
    };
  };

  afterEach(() => {
    document.body.replaceChildren();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('records in-card scroll without DOM scans and still restores the reader’s place', () => {
    const ids = ['$a', '$b', '$c', '$d'];
    const { view, show, scrollBy, moveView } = list(ids, 150);
    const query = vi.spyOn(view, 'querySelectorAll');
    const { rerender } = renderHook(
      ({ live }) => useCompactScrollFallback(live, { current: view }),
      { initialProps: { live: ids } }
    );
    expect(query).toHaveBeenCalledTimes(1);
    query.mockClear();
    const style = vi.spyOn(window, 'getComputedStyle');
    const viewRect = vi.spyOn(view, 'getBoundingClientRect');
    const rowRects = Array.from(view.children, (row) => vi.spyOn(row, 'getBoundingClientRect'));
    scrollBy(20);
    view.dispatchEvent(new Event('scroll'));
    expect(query).not.toHaveBeenCalled();
    expect(style).not.toHaveBeenCalled();
    expect(viewRect.mock.calls.length).toBeLessThanOrEqual(1);
    expect(rowRects.flatMap((rect) => rect.mock.calls)).toEqual([]);

    // Cross a boundary using the committed rows and styles; record the new anchor immediately.
    viewRect.mockClear();
    scrollBy(40);
    view.dispatchEvent(new Event('scroll'));
    expect(query).not.toHaveBeenCalled();
    expect(style).not.toHaveBeenCalled();
    expect(viewRect.mock.calls.length).toBeLessThanOrEqual(1);
    const live = ['$a', '$b', '$new', '$c', '$d'];
    show(live);
    rerender({ live });
    expect(query).toHaveBeenCalledTimes(1);
    expect(view.scrollTop).toBe(310);

    query.mockClear();
    style.mockClear();
    scrollBy(-310);
    view.dispatchEvent(new Event('scroll'));
    expect(query).not.toHaveBeenCalled();
    expect(style).not.toHaveBeenCalled();

    // A sibling banner moves the view and its rows without a list commit.
    scrollBy(150);
    view.dispatchEvent(new Event('scroll'));
    moveView(80);
    scrollBy(20);
    view.dispatchEvent(new Event('scroll'));
    const prepended = ['$first', ...live];
    show(prepended);
    rerender({ live: prepended });
    expect(view.scrollTop).toBe(270);
  });

  it("does not undo the reader's scroll that a render sees before its scroll event", () => {
    const ids = ['$a', '$b', '$c', '$d', '$e', '$f'];
    const { view, writes, scrollBy } = list(ids, 150);
    const { rerender } = renderHook(
      ({ live }) => useCompactScrollFallback(live, { current: view }),
      { initialProps: { live: ids } }
    );
    scrollBy(100);
    // An index refresh renders the same threads before the scroll event fires.
    rerender({ live: [...ids] });
    expect(view.scrollTop).toBe(250);
    expect(writes).toEqual([]);
  });

  it('anchors a prepend when CSS claims support but native anchoring does not adjust', () => {
    vi.stubGlobal('CSS', { supports: () => true });
    const ids = ['$c', '$b', '$a'];
    const { view, show } = list(ids, 150);
    const { rerender } = renderHook(
      ({ live }) => useCompactScrollFallback(live, { current: view }),
      { initialProps: { live: ids } }
    );
    show(['$d', ...ids]);
    rerender({ live: ['$d', ...ids] });
    expect(view.scrollTop).toBe(250);
  });

  it('anchors a duplicate root by its room-scoped key', () => {
    const key = (room: string) => `${room}\0$shared`;
    const rooms = ['!a:example.org', '!b:example.org'];
    const { view, show, writes } = list(rooms, 150);
    const showRooms = (roomIds: string[]) => {
      show(roomIds);
      for (const row of view.querySelectorAll<HTMLElement>('[data-scroll-anchor]')) {
        row.dataset.roomId = row.dataset.scrollAnchor;
        row.dataset.scrollAnchor = '$shared';
      }
    };
    const getRowId = (row: Element) =>
      `${row.getAttribute('data-room-id')}\0${row.getAttribute('data-scroll-anchor')}`;
    showRooms(rooms);
    const { rerender } = renderHook(
      ({ ids }) => useCompactScrollFallback(ids, { current: view }, undefined, undefined, getRowId),
      { initialProps: { ids: rooms.map(key) } }
    );
    const prepended = ['!new:example.org', ...rooms];
    showRooms(prepended);
    rerender({ ids: prepended.map(key) });
    expect(writes).toEqual([250]);
  });

  it('anchors the first card below the floating header when a card prepends in its section', () => {
    const order = ['#working', '$a', '$b', '$c'];
    const scrollTop = 10;
    const { view, show } = list(order, scrollTop, 160 + scrollTop - SECTION_HEADER);
    view.style.scrollPaddingTop = '160px';
    expect(getComputedStyle(view).scrollPaddingTop).toBe('160px');
    const cardTop = () =>
      view.querySelector('[data-scroll-anchor="$a"]')!.getBoundingClientRect().top;
    const { rerender } = renderHook(
      ({ rows }) => useCompactScrollFallback(rows, { current: view }, sectionOfRow, sectionRowKey),
      { initialProps: { rows: order } }
    );
    // The floating header fully covers the section header, but not the first card.
    expect(
      view.querySelector('[data-compact-section="working"]')!.getBoundingClientRect().bottom
    ).toBe(160);
    const top = cardTop();
    expect(top).toBe(160);

    const rows = ['#working', '$new', '$a', '$b', '$c'];
    show(rows);
    rerender({ rows });
    expect({ scrollTop: view.scrollTop, cardTop: cardTop() }).toEqual({
      scrollTop: scrollTop + CARD,
      cardTop: top,
    });
  });

  it('keeps its place when the topmost card in view moves to the top, by the card after it', () => {
    const ids = ['$a', '$b', '$c', '$d', '$e', '$f'];
    const { view, show, writes } = list(ids, 250);
    const { rerender } = renderHook(
      ({ live }) => useCompactScrollFallback(live, { current: view }),
      { initialProps: { live: ids } }
    );
    // $c, topmost in view, got a reply and leads the live order.
    const live = ['$c', '$a', '$b', '$d', '$e', '$f'];
    show(live);
    rerender({ live });
    expect(writes).toEqual([]);
    expect(view.scrollTop).toBe(250);
  });

  it.each([
    ['the topmost card in view', ['$a', '$b', '$d', '$e', '$f', '$c'], '$d'],
    ['a card above the view', ['$b', '$c', '$d', '$e', '$f', '$a'], '$c'],
  ])('anchors the stationary cards when %s moves down', (_label, live, anchor) => {
    const ids = ['$a', '$b', '$c', '$d', '$e', '$f'];
    const { view, show, writes } = list(ids, 250);
    const topOf = () =>
      view.querySelector(`[data-scroll-anchor="${anchor}"]`)!.getBoundingClientRect().top;
    const { rerender } = renderHook(
      ({ order }) => useCompactScrollFallback(order, { current: view }),
      { initialProps: { order: ids } }
    );
    const top = topOf();
    show(live);
    rerender({ order: live });
    expect(writes).toEqual([150]);
    expect(topOf()).toBe(top);
  });

  it('anchors the topmost card when the card just above moves down into a new section', () => {
    const later = ['#later', '$c', '$d', '$e', '$f'];
    const ids = ['#needsYou', '$a', '$b', ...later];
    const { view, show, writes } = list(ids, SECTION_HEADER + CARD + 10);
    const topOfB = () =>
      view.querySelector('[data-scroll-anchor="$b"]')!.getBoundingClientRect().top;
    const { rerender } = renderHook(
      ({ order }) => useCompactScrollFallback(order, { current: view }, sectionOfRow),
      { initialProps: { order: ids } }
    );
    expect(topOfB()).toBe(-10);

    // A and B swap relative order, but only A changed sections. B should still anchor.
    const order = ['#needsYou', '$b', '#working', '$a', ...later];
    show(order);
    rerender({ order });
    expect(topOfB()).toBe(-10);
    expect(writes).toEqual([SECTION_HEADER + 10]);
  });

  it.each([
    ['unfolding', true, false],
    ['folding', false, true],
  ])('keeps the top header in place when %s it', (_action, wasFolded, folded) => {
    const orderFor = (closed: boolean) => [
      '#needsYou',
      ...(closed ? [] : ['$a', '$b']),
      '#working',
      '$c',
      '$d',
      '$e',
      '$f',
    ];
    const order = orderFor(wasFolded);
    const { view, show, writes } = list(order, 10, 180);
    view.style.scrollPaddingTop = '160px';
    const headerTop = () =>
      view.querySelector('[data-compact-section="needsYou"]')!.getBoundingClientRect().top;
    const { rerender } = renderHook(
      ({ rows }) => useCompactScrollFallback(rows, { current: view }, sectionOfRow, sectionRowKey),
      { initialProps: { rows: order } }
    );
    const top = headerTop();
    expect(top).toBe(170);
    const rows = orderFor(folded);
    show(rows);
    rerender({ rows });
    expect(writes).toEqual([]);
    expect(view.scrollTop).toBe(10);
    expect(headerTop()).toBe(top);
  });

  it('anchors the visible header when a card arrives above it', () => {
    const order = ['#needsYou', '$a', '#done', '$b', '$c', '$d', '$e'];
    const { view, show } = list(order, SECTION_HEADER + CARD + 10);
    const doneTop = () =>
      view.querySelector('[data-compact-section="done"]')!.getBoundingClientRect().top;
    const { rerender } = renderHook(
      ({ rows }) => useCompactScrollFallback(rows, { current: view }, sectionOfRow, sectionRowKey),
      { initialProps: { rows: order } }
    );
    const top = doneTop();
    // The same refresh adds a card below the header too. It must not affect the scroll offset.
    const rows = ['#needsYou', '$new', '$a', '#done', '$resolved', '$b', '$c', '$d', '$e'];
    show(rows);
    rerender({ rows });
    expect(view.scrollTop).toBe(SECTION_HEADER + 2 * CARD + 10);
    expect(doneTop()).toBe(top);
  });

  it('ignores a prepended inert leave row whose header has returned', () => {
    const order = ['#working', '$a', '$b', '$c', '$d', '$e'];
    const { view, show } = list(order, 10);
    const leaving = document.createElement('div');
    leaving.setAttribute('data-compact-section', 'working');
    leaving.setAttribute('inert', '');
    leaving.getBoundingClientRect = () => {
      const top = CARD - view.scrollTop;
      return { top, bottom: top + SECTION_HEADER } as DOMRect;
    };
    view.prepend(leaving);
    const { rerender } = renderHook(
      ({ rows }) => useCompactScrollFallback(rows, { current: view }, sectionOfRow, sectionRowKey),
      { initialProps: { rows: order } }
    );
    const rows = ['#needsYou', '$new', ...order];
    show(rows);
    view.prepend(leaving);
    rerender({ rows });
    expect(view.scrollTop).toBe(SECTION_HEADER + CARD + 10);
  });

  it("does not move the list on top of another script's scroll, such as the list reopening on a card", () => {
    const ids = ['$c', '$b', '$a'];
    const { view, show, writes } = list(ids, 150);
    const { rerender } = renderHook(
      ({ live }) => useCompactScrollFallback(live, { current: view }),
      { initialProps: { live: ids } }
    );
    // A card lands above, and another script already scrolled by as much to keep its card in view.
    show(['$d', ...ids]);
    view.scrollTop = 250;
    writes.length = 0;
    rerender({ live: ['$d', ...ids] });
    expect(writes).toEqual([]);
    expect(view.scrollTop).toBe(250);
  });

  it("does not override native anchoring that adjusts when reading a card's geometry", () => {
    const ids = ['$c', '$b', '$a'];
    const { view, show, writes, scrollBy } = list(ids, 150);
    const { rerender } = renderHook(
      ({ live }) => useCompactScrollFallback(live, { current: view }),
      { initialProps: { live: ids } }
    );
    show(['$d', ...ids]);
    const anchor = view.querySelector<HTMLElement>('[data-scroll-anchor="$b"]')!;
    const rect = anchor.getBoundingClientRect.bind(anchor);
    vi.spyOn(anchor, 'getBoundingClientRect').mockImplementationOnce(() => {
      // Native anchoring can choose a different element and adjust by a different amount.
      scrollBy(80);
      return rect();
    });
    rerender({ live: ['$d', ...ids] });
    expect(writes).toEqual([]);
    expect(view.scrollTop).toBe(230);
  });
});

describe('usePointerPressOverCards', () => {
  const press = (pointerType: string, init: Partial<PointerEvent<HTMLElement>> = {}) =>
    ({
      pointerType,
      pointerId: 1,
      isPrimary: true,
      button: 0,
      clientX: 20,
      clientY: 20,
      ...init,
    }) as PointerEvent<HTMLElement>;
  const lift = (init: PointerEventInit = {}) =>
    fireEvent.pointerUp(document.body, { pointerId: 1, clientX: 20, clientY: 20, ...init });

  afterEach(() => vi.useRealTimers());

  it.each(['mouse', 'touch', 'pen'])('holds a %s press through the click target', (type) => {
    vi.useFakeTimers();
    const { result } = renderHook(usePointerPressOverCards);
    act(() => result.current.onPointerDown(press(type)));
    document.body.addEventListener('pointerup', (up) => up.stopPropagation(), { once: true });
    lift();
    if (type !== 'mouse') {
      act(() => {
        vi.advanceTimersByTime(300);
      });
    }
    const pressedAtTarget: boolean[] = [];
    document.body.addEventListener(
      'click',
      () => pressedAtTarget.push(result.current.pointerPressed),
      {
        once: true,
      }
    );
    fireEvent.click(document.body);
    expect(pressedAtTarget).toEqual([true]);
    expect(result.current.pointerPressed).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('ignores secondary buttons and other pointers, and lets go on blur', () => {
    const { result } = renderHook(usePointerPressOverCards);
    act(() => result.current.onPointerDown(press('mouse', { button: 2 })));
    act(() => result.current.onPointerDown(press('touch', { isPrimary: false })));
    expect(result.current.pointerPressed).toBe(false);

    act(() => result.current.onPointerDown(press('touch')));
    lift({ pointerId: 2 });
    fireEvent.click(document.body);
    expect(result.current.pointerPressed).toBe(true);
    fireEvent.blur(window);
    expect(result.current.pointerPressed).toBe(false);
  });

  it('holds through the touch swipe pointerup handler and releases on the next task', () => {
    vi.useFakeTimers();
    const { result } = renderHook(usePointerPressOverCards);
    act(() => result.current.onPointerDown(press('touch')));
    const pressedAtLift = vi.fn();
    document.body.addEventListener(
      'pointerup',
      () => pressedAtLift(result.current.pointerPressed),
      { once: true }
    );
    lift({ clientX: 26, clientY: 28 });
    expect(pressedAtLift).toHaveBeenCalledWith(true);
    expect(result.current.pointerPressed).toBe(true);
    act(() => {
      vi.advanceTimersByTime(0);
    });
    expect(result.current.pointerPressed).toBe(false);
  });

  it('releases a touch-only swipe after the queued card commit, without a click', () => {
    vi.useFakeTimers();
    const { result } = renderHook(usePointerPressOverCards);
    const pressedAtCommit = vi.fn();
    window.addEventListener(
      'touchend',
      () => {
        setTimeout(() => pressedAtCommit(result.current.pointerPressed), 0);
      },
      { capture: true, once: true }
    );
    act(() => result.current.onPointerDown(press('touch')));
    fireEvent.touchEnd(document.body, { changedTouches: [{ clientX: 26, clientY: 28 }] });
    expect(result.current.pointerPressed).toBe(true);
    act(() => {
      vi.advanceTimersByTime(0);
    });
    expect(pressedAtCommit).toHaveBeenCalledWith(true);
    expect(result.current.pointerPressed).toBe(false);
  });

  it.each(['click', 'fallback'])('releases a stationary touch-only tap on %s', (end) => {
    vi.useFakeTimers();
    const { result } = renderHook(usePointerPressOverCards);
    act(() => result.current.onPointerDown(press('touch')));
    fireEvent.touchEnd(document.body, { changedTouches: [{ clientX: 20, clientY: 20 }] });
    act(() => {
      vi.advanceTimersByTime(300);
    });
    expect(result.current.pointerPressed).toBe(true);
    if (end === 'click') fireEvent.click(document.body);
    else
      act(() => {
        vi.advanceTimersByTime(100);
      });
    expect(result.current.pointerPressed).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('releases on touchcancel once the last touch is gone, without a pointer event', () => {
    const { result } = renderHook(usePointerPressOverCards);
    act(() => result.current.onPointerDown(press('touch')));
    fireEvent.touchCancel(document.body, { touches: [{}] });
    expect(result.current.pointerPressed).toBe(true);
    fireEvent.touchCancel(document.body, { touches: [] });
    expect(result.current.pointerPressed).toBe(false);
  });

  it.each(['mouse', 'touch'])('lets a %s release outside without a click', (type) => {
    vi.useFakeTimers();
    const { result } = renderHook(usePointerPressOverCards);
    act(() => result.current.onPointerDown(press(type)));
    lift();
    act(() => {
      vi.advanceTimersByTime(type === 'mouse' ? 0 : 400);
    });
    expect(result.current.pointerPressed).toBe(false);
  });

  it('cancels the previous click wait on a new press and the current one on unmount', () => {
    vi.useFakeTimers();
    const { result, unmount } = renderHook(usePointerPressOverCards);
    act(() => result.current.onPointerDown(press('touch')));
    lift();
    act(() => result.current.onPointerDown(press('mouse')));
    fireEvent.click(document.body);
    act(() => {
      vi.runAllTimers();
    });
    expect(result.current.pointerPressed).toBe(true);
    lift();
    unmount();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('mouse rest hold', () => {
  const mouse = { pointerType: 'mouse', pointerId: 1, isPrimary: true };
  const advance = (ms: number) =>
    act(() => {
      vi.advanceTimersByTime(ms);
    });
  const setup = () => {
    vi.useFakeTimers();
    function Cards() {
      const { mouseHovering, pointerPressed, ...handlers } = usePointerPressOverCards();
      return createElement(
        'div',
        { ...handlers, 'data-hover': mouseHovering },
        `${pointerPressed}`
      );
    }
    const activity = (mode: 'visible' | 'hidden') =>
      createElement(Activity, { mode, children: createElement(Cards) });
    const { container, rerender } = render(activity('visible'));
    const host = container.firstElementChild!;
    const hovering = () => host.getAttribute('data-hover');
    return { host, hovering, show: (mode: 'visible' | 'hidden') => rerender(activity(mode)) };
  };

  afterEach(() => vi.useRealTimers());

  it('holds on enter and move, and lets go on rest or leave', () => {
    const { host, hovering } = setup();
    fireEvent.pointerEnter(host, mouse);
    expect(hovering()).toBe('true');
    advance(MOUSE_REST_HOLD_MS - 1);
    fireEvent.pointerMove(host, mouse);
    advance(MOUSE_REST_HOLD_MS - 1);
    expect(hovering()).toBe('true');
    advance(1);
    expect(hovering()).toBe('false');
    fireEvent.pointerMove(host, mouse);
    expect(hovering()).toBe('true');
    fireEvent.pointerLeave(host, mouse);
    expect(hovering()).toBe('false');
  });

  it('holds a stationary press independently and rearms hover on an in-list mouse lift', () => {
    const { host, hovering } = setup();
    fireEvent.pointerEnter(host, mouse);
    fireEvent.pointerDown(host, { ...mouse, buttons: 1 });
    advance(2 * MOUSE_REST_HOLD_MS);
    expect(host.textContent).toBe('true');
    expect(hovering()).toBe('false');
    fireEvent.pointerUp(host, mouse);
    expect(host.textContent).toBe('true');
    fireEvent.click(host);
    expect(host.textContent).toBe('false');
    advance(MOUSE_REST_HOLD_MS - 1);
    expect(hovering()).toBe('true');
    advance(1);
    expect(hovering()).toBe('false');
  });

  it('lets hover expire when the mouse enters with the button already down', () => {
    const { host, hovering } = setup();
    fireEvent.pointerEnter(host, { ...mouse, buttons: 1 });
    expect(hovering()).toBe('true');
    advance(MOUSE_REST_HOLD_MS);
    expect(hovering()).toBe('false');
  });

  it('clears hover when a retained Activity is hidden and revealed', () => {
    const { host, hovering, show } = setup();
    fireEvent.pointerEnter(host, mouse);
    expect(hovering()).toBe('true');
    show('hidden');
    show('visible');
    expect(hovering()).toBe('false');
  });

  it.each(['outside', 'cancel', 'blur', 'dragend', 'touch', 'pen'])(
    'does not rearm on %s',
    (end) => {
      const { host, hovering } = setup();
      const pointer = end === 'touch' || end === 'pen' ? { ...mouse, pointerType: end } : mouse;
      fireEvent.pointerEnter(host, pointer);
      fireEvent.pointerDown(host, { ...pointer, buttons: 1 });
      if (end === 'outside') advance(2 * MOUSE_REST_HOLD_MS);
      if (end === 'cancel') fireEvent.pointerCancel(host, pointer);
      else if (end === 'blur') fireEvent.blur(window);
      else if (end === 'dragend') fireEvent.dragEnd(host);
      else fireEvent.pointerUp(end === 'outside' ? document.body : host, pointer);
      expect(hovering()).toBe('false');
    }
  );
});
