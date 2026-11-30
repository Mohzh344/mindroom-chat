// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react';
import type { PointerEvent } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  MOUSE_REST_HOLD_MS,
  useCompactScrollFallback,
  usePointerOverCards,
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

describe('usePointerOverCards', () => {
  const pointer = (pointerType: string) => ({ pointerType }) as PointerEvent<HTMLElement>;

  it('lets a mouse go when it leaves', () => {
    const { result } = renderHook(() => usePointerOverCards());
    act(() => result.current.onPointerEnter());
    expect(result.current.pointerInside).toBe(true);
    act(() => result.current.onPointerLeave(pointer('mouse')));
    expect(result.current.pointerInside).toBe(false);
  });

  describe('a mouse at rest', () => {
    const mouse = (buttons = 0) => ({ pointerType: 'mouse', buttons }) as PointerEvent<HTMLElement>;
    afterEach(() => {
      vi.useRealTimers();
    });

    it(`lets go once it rested ${MOUSE_REST_HOLD_MS} ms, and holds again at its next move`, () => {
      vi.useFakeTimers();
      const { result } = renderHook(() => usePointerOverCards());
      act(() => result.current.onPointerEnter(mouse()));
      act(() => {
        vi.advanceTimersByTime(MOUSE_REST_HOLD_MS - 1);
      });
      act(() => result.current.onPointerMove(mouse()));
      act(() => {
        vi.advanceTimersByTime(MOUSE_REST_HOLD_MS - 1);
      });
      expect(result.current.pointerInside).toBe(true);
      act(() => {
        vi.advanceTimersByTime(1);
      });
      expect(result.current.pointerInside).toBe(false);

      act(() => result.current.onPointerMove(mouse()));
      expect(result.current.pointerInside).toBe(true);
    });

    it('holds through a press however long, and rests again from its release', () => {
      vi.useFakeTimers();
      const { result } = renderHook(() => usePointerOverCards());
      act(() => result.current.onPointerEnter(mouse()));
      act(() => result.current.onPointerDown(mouse(1)));
      act(() => result.current.onPointerMove(mouse(1)));
      act(() => {
        vi.advanceTimersByTime(MOUSE_REST_HOLD_MS * 2);
      });
      expect(result.current.pointerInside).toBe(true);

      act(() => result.current.onPointerUp(mouse()));
      act(() => {
        vi.advanceTimersByTime(MOUSE_REST_HOLD_MS);
      });
      expect(result.current.pointerInside).toBe(false);
    });

    it('keeps a pen that came after the mouse held when the mouse has rested', () => {
      vi.useFakeTimers();
      const { result } = renderHook(() => usePointerOverCards());
      act(() => result.current.onPointerMove(mouse()));
      act(() => result.current.onPointerEnter(pointer('pen')));
      act(() => {
        vi.advanceTimersByTime(MOUSE_REST_HOLD_MS * 2);
      });
      expect(result.current.pointerInside).toBe(true);
    });

    it('lets no finger go by time', () => {
      vi.useFakeTimers();
      const { result } = renderHook(() => usePointerOverCards());
      act(() => result.current.onPointerEnter(pointer('touch')));
      act(() => {
        vi.advanceTimersByTime(MOUSE_REST_HOLD_MS * 2);
      });
      expect(result.current.pointerInside).toBe(true);
    });
  });

  it("holds a finger that lifted until its tap's click", () => {
    // A finger's pointer leaves as it lifts; the tap's mousedown, mouseup and click come after.
    const { result } = renderHook(() => usePointerOverCards());
    act(() => result.current.onPointerEnter());
    act(() => result.current.onPointerLeave(pointer('touch')));
    expect(result.current.pointerInside).toBe(true);
    act(() => {
      document.body.click();
    });
    expect(result.current.pointerInside).toBe(false);
  });

  it('holds from a press, which renders before the enter of the same tap may', () => {
    const { result } = renderHook(() => usePointerOverCards());
    act(() => result.current.onPointerDown());
    expect(result.current.pointerInside).toBe(true);
  });

  it('lets a finger go at once when it scrolled instead of tapping', () => {
    const { result } = renderHook(() => usePointerOverCards());
    act(() => result.current.onPointerEnter());
    act(() => result.current.onPointerCancel());
    act(() => result.current.onPointerLeave(pointer('touch')));
    expect(result.current.pointerInside).toBe(false);
  });

  it('stops waiting for a click once unmounted', () => {
    const { result, unmount } = renderHook(() => usePointerOverCards());
    act(() => result.current.onPointerEnter());
    act(() => result.current.onPointerLeave(pointer('touch')));
    unmount();
    expect(() => document.body.click()).not.toThrow();
  });
});
