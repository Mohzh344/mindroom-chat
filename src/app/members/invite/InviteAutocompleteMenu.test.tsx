// @vitest-environment jsdom
import React, { type ReactNode } from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { FocusTrap } from 'focus-trap-react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { InviteAutocompleteMenu } from './InviteAutocompleteMenu';

// The pop-out the menu last rendered, and how often; it portals its content like folds' does,
// so the list sits outside the trap's element.
// eslint-disable-next-line @typescript-eslint/no-unnecessary-type-assertion -- the types do not check without it
const popOut = vi.hoisted(() => ({ renders: 0, props: {} as Record<string, unknown> }));

vi.mock('folds', async (original) => {
  const { createPortal } = await import('react-dom');
  return {
    ...(await original<typeof import('folds')>()),
    PopOut: ({ content, ...props }: { content?: ReactNode; anchor?: unknown }) => {
      popOut.renders += 1;
      popOut.props = props;
      return props.anchor ? createPortal(content, document.body) : null;
    },
  };
});
// The real focus trap, so its deactivation reports come as late as they do in the app. jsdom lays
// nothing out, so every element counts as shown for it.
vi.mock('focus-trap-react', async (original) => {
  const { FocusTrap: RealTrap } = await original<{ FocusTrap: typeof FocusTrap }>();
  return {
    FocusTrap: ({ focusTrapOptions, ...props }: React.ComponentProps<typeof FocusTrap>) => (
      <RealTrap
        {...props}
        focusTrapOptions={{ ...focusTrapOptions, tabbableOptions: { displayCheck: 'none' } }}
      />
    ),
  };
});
vi.mock('../../ui/page/PageScroll', () => ({
  PageScroll: (props: {
    header?: ReactNode;
    children?: ReactNode;
    scrollbarTabIndex?: number;
    onKeyDown?: React.KeyboardEventHandler;
  }) => (
    <div data-scrollbar-tab-index={props.scrollbarTabIndex} onKeyDown={props.onKeyDown}>
      {props.header}
      {props.children}
    </div>
  ),
}));
vi.mock('./InviteAutocompleteMenu.css', () => ({
  InviteAutocompleteMenuRoot: 'InviteAutocompleteMenuRoot',
  InviteAutocompletePopOut: 'InviteAutocompletePopOut',
  InviteAutocompleteMenuContainer: 'InviteAutocompleteMenuContainer',
  InviteAutocompleteMenu: 'InviteAutocompleteMenu',
  InviteAutocompleteMenuHeader: 'InviteAutocompleteMenuHeader',
}));

type Box = { x: number; y: number; width: number; height: number };
// Where the search field's box is; tests move it.
let field: Box;
let fieldReads: number;

type MenuProps = { open: boolean; requestClose?: () => void; input?: ReactNode };

function People({ open, requestClose = vi.fn(), input }: MenuProps) {
  return (
    <InviteAutocompleteMenu
      open={open}
      requestClose={requestClose}
      input={input ?? <input aria-label="Invite search" />}
      headerContent="2 matching users"
      menuId="invite-people"
      menuLabel="People"
    >
      <button type="button" role="option" aria-selected>
        Alice Adams
      </button>
      <button type="button" role="option" aria-selected={false}>
        Bea Novak
      </button>
    </InviteAutocompleteMenu>
  );
}

const listbox = () => screen.queryByRole('listbox', { name: 'People' });
const anchor = () => popOut.props.anchor as Box | undefined;
/** Runs the dismissal reports queued by the menu. */
const runTrapReports = () =>
  act(() => {
    vi.runOnlyPendingTimers();
  });

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  popOut.renders = 0;
  popOut.props = {};
  field = { x: 24, y: 100, width: 320, height: 40 };
  fieldReads = 0;
  Object.defineProperty(document.documentElement, 'clientHeight', {
    configurable: true,
    get: () => 768,
  });
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function read(
    this: Element
  ) {
    const box = this.classList.contains('InviteAutocompleteMenuRoot')
      ? field
      : { x: 0, y: 0, width: 0, height: 0 };
    if (box === field) fieldReads += 1;
    const { x, y, width, height } = box;
    return { ...box, top: y, left: x, right: x + width, bottom: y + height, toJSON: () => box };
  });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  Reflect.deleteProperty(document.documentElement, 'clientHeight');
});

describe('InviteAutocompleteMenu', () => {
  it('floats the list under the field at its width and no taller than the room below', () => {
    render(<People open />);

    expect(popOut.props).toMatchObject({
      anchor: { x: 24, y: 100, width: 320, height: 40 },
      position: 'Bottom',
      align: 'Start',
      offset: 8,
      className: 'InviteAutocompletePopOut',
    });
    const list = listbox();
    expect(list?.id).toBe('invite-people');
    expect(list?.classList).toContain('InviteAutocompleteMenu');
    expect(list?.classList).toContain('glass-dense-over-backdrop');
    // 628 px below the field, but at most 52% of the 768 px viewport.
    expect(list?.style.maxHeight).toBe('399px');
    expect(list?.parentElement?.className).toBe('InviteAutocompleteMenuContainer');
    expect(list?.parentElement?.style.width).toBe('320px');
    expect(screen.getByText('2 matching users').closest('header')?.className).toContain(
      'InviteAutocompleteMenuHeader'
    );
    const scroll = list?.querySelector('[data-scrollbar-tab-index]');
    expect(scroll?.getAttribute('data-scrollbar-tab-index')).toBe('-1');
    const rows = screen.getAllByRole('option');
    expect(rows.map((row) => row.textContent)).toEqual(['Alice Adams', 'Bea Novak']);
    // Arrow keys inside the list scroll nothing; the field keeps them. The key test reads the
    // key code, as browsers set it.
    const alice = screen.getByRole('option', { name: 'Alice Adams' });
    expect(fireEvent.keyDown(alice, { key: 'ArrowDown', keyCode: 40, which: 40 })).toBe(false);
  });

  it('opens above the field when only that side has room', () => {
    field = { ...field, y: 700 };
    render(<People open />);

    expect(popOut.props.position).toBe('Top');
  });

  it('renders no list and gives the pop-out no anchor while closed', () => {
    const { rerender } = render(<People open={false} />);

    expect(anchor()).toBeUndefined();
    expect(listbox()).toBeNull();

    rerender(<People open />);
    expect(listbox()).not.toBeNull();

    rerender(<People open={false} />);
    expect(anchor()).toBeUndefined();
    expect(listbox()).toBeNull();
  });

  it('follows the field through scrolling containers and resizes, and stops once closed', () => {
    const { rerender } = render(<People open />);
    const scroller = document.createElement('div');
    document.body.append(scroller);

    // A container's scroll event does not bubble: only a capturing window listener hears it.
    field = { ...field, y: 60 };
    act(() => {
      scroller.dispatchEvent(new Event('scroll'));
    });
    expect(anchor()).toMatchObject({ y: 60 });

    field = { ...field, y: 40 };
    act(() => {
      window.dispatchEvent(new Event('resize'));
    });
    expect(anchor()).toMatchObject({ y: 40 });

    rerender(<People open={false} />);
    const reads = fieldReads;
    act(() => {
      scroller.dispatchEvent(new Event('scroll'));
      window.dispatchEvent(new Event('resize'));
      scroller.dispatchEvent(new Event('animationend', { bubbles: true }));
      scroller.dispatchEvent(new Event('transitionend', { bubbles: true }));
    });
    expect(fieldReads).toBe(reads);
    scroller.remove();
  });

  it('lines the list up with the field again once the dialog around it has slid in', () => {
    // The list opens while the dialog still slides up: the field is 5 px below where it stops.
    const dialog = document.body.appendChild(document.createElement('div'));
    field = { ...field, y: 105 };
    render(<People open />, { container: dialog.appendChild(document.createElement('div')) });
    expect(anchor()).toMatchObject({ y: 105 });

    field = { ...field, y: 100 };
    act(() => {
      dialog.dispatchEvent(new Event('animationend', { bubbles: true }));
    });
    expect(anchor()).toMatchObject({ y: 100 });

    // A dialog that moves by a transition settles the same way.
    field = { ...field, y: 96 };
    act(() => {
      dialog.dispatchEvent(new Event('transitionend', { bubbles: true }));
    });
    expect(anchor()).toMatchObject({ y: 96 });
    cleanup();
    dialog.remove();
  });

  it('moves with the dialog on every frame while the dialog slides in', () => {
    // The dialog's slide is a running animation on an element around the field.
    const dialog = document.body.appendChild(document.createElement('div'));
    const slide = { playState: 'running', effect: { target: dialog } };
    const getAnimations = vi.fn(() => [slide]);
    Object.assign(document, { getAnimations });
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) =>
      frames.push(callback)
    );
    const cancelAnimationFrame = vi.fn();
    vi.stubGlobal('cancelAnimationFrame', cancelAnimationFrame);
    const nextFrame = () => act(() => frames.shift()?.(0));
    try {
      field = { ...field, y: 105 };
      render(<People open />, { container: dialog.appendChild(document.createElement('div')) });
      expect(anchor()).toMatchObject({ y: 105 });

      // Each frame of the slide, without any event, the list lines up with the field again.
      field = { ...field, y: 102 };
      nextFrame();
      expect(anchor()).toMatchObject({ y: 102 });
      field = { ...field, y: 100 };
      slide.playState = 'finished';
      nextFrame();
      expect(anchor()).toMatchObject({ y: 100 });
      // Once nothing moves, it asks for no more frames.
      expect(frames).toHaveLength(0);

      // Closing during a slide cancels the frame it asked for.
      slide.playState = 'running';
      cleanup();
      render(<People open />, { container: dialog.appendChild(document.createElement('div')) });
      expect(frames).toHaveLength(1);
      cleanup();
      expect(cancelAnimationFrame).toHaveBeenCalledTimes(1);
    } finally {
      cleanup();
      Reflect.deleteProperty(document, 'getAnimations');
      vi.unstubAllGlobals();
      dialog.remove();
    }
  });

  it('asks for no frames when nothing around the field moves', () => {
    const elsewhere = document.createElement('div');
    Object.assign(document, {
      getAnimations: () => [{ playState: 'running', effect: { target: elsewhere } }],
    });
    const requestAnimationFrame = vi.fn();
    vi.stubGlobal('requestAnimationFrame', requestAnimationFrame);
    try {
      render(<People open />);
      expect(requestAnimationFrame).not.toHaveBeenCalled();
    } finally {
      cleanup();
      Reflect.deleteProperty(document, 'getAnimations');
      vi.unstubAllGlobals();
    }
  });

  it('stops listening when unmounted while open', () => {
    const { unmount } = render(<People open />);
    unmount();
    const reads = fieldReads;

    for (const type of ['scroll', 'resize', 'animationend', 'transitionend']) {
      window.dispatchEvent(new Event(type));
    }

    expect(fieldReads).toBe(reads);
  });

  it('keeps the anchor and renders nothing when a scroll moves nothing', () => {
    render(<People open />);
    const before = anchor();
    const renders = popOut.renders;

    act(() => {
      listbox()?.dispatchEvent(new Event('scroll'));
    });

    expect(fieldReads).toBeGreaterThan(1);
    expect(anchor()).toBe(before);
    expect(popOut.renders).toBe(renders);
  });

  it('asks to close after Escape and keeps the key from the dialog around it', () => {
    const requestClose = vi.fn();
    const outerEscape = vi.fn();
    window.addEventListener('keydown', outerEscape);
    render(<People open requestClose={requestClose} />);

    fireEvent.keyDown(screen.getByLabelText('Invite search'), { key: 'Escape' });
    expect(outerEscape).not.toHaveBeenCalled();
    expect(requestClose).not.toHaveBeenCalled();
    runTrapReports();

    expect(requestClose).toHaveBeenCalledTimes(1);
    window.removeEventListener('keydown', outerEscape);
  });

  it.each([
    ['the field used it', { key: 'Escape' }, true],
    ['an input method is composing', { key: 'Escape', isComposing: true }, false],
  ])('leaves Escape alone when %s', (_case, init, fieldUsesKey) => {
    const requestClose = vi.fn();
    const outerEscape = vi.fn();
    window.addEventListener('keydown', outerEscape);
    const input = (
      <input
        aria-label="Invite search"
        onKeyDown={(event) => {
          if (fieldUsesKey) event.preventDefault();
        }}
      />
    );
    render(<People open requestClose={requestClose} input={input} />);

    fireEvent.keyDown(screen.getByLabelText('Invite search'), init);
    runTrapReports();

    expect(outerEscape).toHaveBeenCalledTimes(1);
    expect(requestClose).not.toHaveBeenCalled();
    window.removeEventListener('keydown', outerEscape);
  });

  it('asks to close after a press outside, which still reaches its target', () => {
    const requestClose = vi.fn();
    const outside = document.createElement('button');
    document.body.append(outside);
    render(<People open requestClose={requestClose} />);

    expect(fireEvent.mouseDown(outside)).toBe(true);
    runTrapReports();

    expect(requestClose).toHaveBeenCalledTimes(1);
    outside.remove();
  });

  it('counts a press in the portaled list as inside', () => {
    const requestClose = vi.fn();
    render(<People open requestClose={requestClose} />);

    expect(fireEvent.mouseDown(screen.getByRole('option', { name: 'Bea Novak' }))).toBe(true);
    runTrapReports();

    expect(requestClose).not.toHaveBeenCalled();
  });

  it('calls the newest requestClose', () => {
    const first = vi.fn();
    const second = vi.fn();
    const { rerender } = render(<People open requestClose={first} />);
    rerender(<People open requestClose={second} />);

    fireEvent.keyDown(screen.getByLabelText('Invite search'), { key: 'Escape' });
    runTrapReports();

    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledTimes(1);
  });

  it('does not ask to close when the parent closes or unmounts the list', () => {
    const requestClose = vi.fn();
    const { rerender, unmount } = render(<People open requestClose={requestClose} />);

    rerender(<People open={false} requestClose={requestClose} />);
    runTrapReports();
    rerender(<People open requestClose={requestClose} />);
    unmount();
    runTrapReports();

    expect(requestClose).not.toHaveBeenCalled();
  });

  it('keeps a list the parent reopened while a dismissal report was pending', () => {
    const requestClose = vi.fn();
    const { rerender } = render(<People open requestClose={requestClose} />);

    fireEvent.keyDown(screen.getByLabelText('Invite search'), { key: 'Escape' });
    rerender(<People open={false} requestClose={requestClose} />);
    rerender(<People open requestClose={requestClose} />);
    runTrapReports();

    expect(requestClose).not.toHaveBeenCalled();
    expect(listbox()).not.toBeNull();

    // The reopened list still reports its own dismissal.
    fireEvent.keyDown(screen.getByLabelText('Invite search'), { key: 'Escape' });
    runTrapReports();
    expect(requestClose).toHaveBeenCalledTimes(1);
  });
});
