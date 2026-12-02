// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { isPointInsidePill } from './hudGeometry';
import { setupHud } from './hudPreload';
import {
  buildDesktopControlHudHtml,
  makeHudViewState,
  type HudViewState,
} from './main/desktopControlHudView';

vi.mock('electron', () => ({ ipcRenderer: { send: vi.fn() } }));

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

it('hits the stadium including round caps but excludes the transparent corners', () => {
  const rect = { x: 12, y: 8, width: 90, height: 30 };
  expect(isPointInsidePill({ x: 12, y: 23 }, rect)).toBe(true);
  expect(isPointInsidePill({ x: 102, y: 23 }, rect)).toBe(true);
  expect(isPointInsidePill({ x: 42, y: 8 }, rect)).toBe(true);
  expect(isPointInsidePill({ x: 12, y: 8 }, rect)).toBe(false);
  expect(isPointInsidePill({ x: 101, y: 36 }, rect)).toBe(false);
  expect(isPointInsidePill({ x: 60, y: 39 }, rect)).toBe(false);
});

it('reports changes to intrinsic size and hit-testing, and captures only primary non-button drags', () => {
  const parsed = new DOMParser().parseFromString(
    buildDesktopControlHudHtml('Controlling Safari', '⌘⇧Esc'),
    'text/html'
  );
  const pill = parsed.querySelector<HTMLElement>('.pill');
  const icon = pill?.querySelector('.icon-btn svg');
  if (!pill || !icon) throw new Error('Missing control pill or icon');
  document.body.append(pill);
  const brand = pill.querySelector('.mr-cube');
  const send = vi.fn();
  let updateState: ((state: HudViewState) => void) | undefined;
  let rect = new DOMRect(12, 8, 90.2, 34);
  vi.spyOn(pill, 'getBoundingClientRect').mockImplementation(() => rect);
  const capture = vi.fn();
  pill.setPointerCapture = capture;
  const observe = vi.fn();
  let remeasure: (() => void) | undefined;
  const raf = vi.fn((_callback: FrameRequestCallback) => 1);
  vi.stubGlobal('requestAnimationFrame', raf);
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(callback: () => void) {
        remeasure = callback;
      }
      observe = observe;
    }
  );
  const pointer = (
    target: EventTarget,
    type: string,
    clientX: number,
    clientY: number,
    opts: PointerEventInit = {}
  ) => {
    const event = new PointerEvent(type, {
      bubbles: true,
      cancelable: true,
      clientX,
      clientY,
      pointerId: 1,
      screenX: clientX + window.screenX,
      screenY: clientY + window.screenY,
      ...opts,
    });
    target.dispatchEvent(event);
    return event;
  };

  setupHud(
    pill,
    {
      send,
      onState: (listener) => {
        updateState = listener;
      },
    },
    true
  );
  expect(observe).toHaveBeenCalledWith(pill);
  raf.mock.lastCall?.[0](0);
  pointer(window, 'pointermove', 12, 8);
  pointer(window, 'pointermove', 70, 25);
  pointer(window, 'pointermove', 74, 25);
  rect = new DOMRect(12, 8, 58.4, 34);
  remeasure?.();
  remeasure?.();
  pointer(window, 'pointermove', 74, 25);
  pointer(window, 'pointermove', 40, 25);
  document.dispatchEvent(new MouseEvent('mouseleave'));
  expect(send.mock.calls).toEqual([
    ['desktop-hud:size', { width: 91, height: 34 }],
    ['desktop-hud:interactive', false],
    ['desktop-hud:interactive', true],
    ['desktop-hud:size', { width: 59, height: 34 }],
    ['desktop-hud:interactive', false],
    ['desktop-hud:interactive', true],
    ['desktop-hud:interactive', false],
  ]);

  send.mockClear();
  expect(pointer(icon, 'pointerdown', 40, 25).defaultPrevented).toBe(false);
  expect(pointer(pill, 'pointerdown', 40, 25, { button: 2 }).defaultPrevented).toBe(false);
  expect(capture).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();
  expect(
    pointer(pill, 'pointerdown', 40, 25, { screenX: 140, screenY: 225 }).defaultPrevented
  ).toBe(true);
  expect(capture).toHaveBeenCalledWith(1);
  expect(pill.classList.contains('dragging')).toBe(true);
  pointer(window, 'pointermove', 41, 25, { screenX: 143, screenY: 225 });
  pointer(window, 'pointermove', 50, 25, { pointerId: 2, screenX: 150, screenY: 225 });
  document.dispatchEvent(new MouseEvent('mouseleave'));
  const compact = makeHudViewState('Controlling <svg onload=x>', '⌘⇧Esc', true);
  rect = new DOMRect(12, 8, 90, 30);
  updateState?.(compact);
  expect(pill.classList.contains('collapsed')).toBe(true);
  expect(pill.classList.contains('dragging')).toBe(true);
  expect(pill.getAttribute('aria-label')).toBe(compact.ariaLabel);
  expect(pill.title).toBe(compact.tooltip);
  expect(pill.querySelector('.label')?.textContent).toBe(compact.label);
  expect(pill.querySelector('.label svg')).toBeNull();
  expect(pill.querySelector('.hint')?.textContent).toBe('⌘⇧Esc');
  expect(pill.querySelector('.stop-mini')?.getAttribute('title')).toBe('Stop (⌘⇧Esc)');
  expect(pill.querySelector('.mr-cube')).toBe(brand);
  pointer(window, 'pointermove', 45, 28, { screenX: 145, screenY: 228 });
  pointer(window, 'pointermove', 41, 25, { screenX: 141, screenY: 225 });
  pointer(pill, 'pointercancel', 5, 3);
  pointer(pill, 'lostpointercapture', 5, 3);
  expect(pill.classList.contains('dragging')).toBe(false);
  expect(send.mock.calls).toEqual([
    ['desktop-hud:interactive', true],
    ['desktop-hud:drag-start', { screenX: 140, screenY: 225 }],
    ['desktop-hud:size', { width: 90, height: 30 }],
    ['desktop-hud:drag-move', { dx: 5, dy: 3 }],
    ['desktop-hud:drag-move', { dx: 1, dy: 0 }],
    ['desktop-hud:drag-end'],
    ['desktop-hud:interactive', false],
  ]);
  updateState?.(makeHudViewState('Controlling Notes', '', false));
  expect(pill.classList.contains('collapsed')).toBe(false);
  expect(pill.classList.contains('no-hint')).toBe(true);
  expect(pill.hasAttribute('title')).toBe(false);
  expect(pill.querySelector('.stop-mini')?.getAttribute('title')).toBe('Stop');
});

it('finishes a captured drag once when the HUD document becomes hidden', () => {
  const pill = document.createElement('div');
  document.body.append(pill);
  vi.spyOn(pill, 'getBoundingClientRect').mockReturnValue(new DOMRect(12, 8, 90, 34));
  pill.setPointerCapture = vi.fn();
  pill.hasPointerCapture = vi.fn(() => true);
  pill.releasePointerCapture = vi.fn();
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
    }
  );
  vi.stubGlobal('requestAnimationFrame', vi.fn());
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
  const send = vi.fn();
  setupHud(pill, { send, onState: vi.fn() }, true);
  const pointer = { pointerId: 1, clientX: 40, clientY: 25, bubbles: true };
  pill.dispatchEvent(new PointerEvent('pointerdown', pointer));
  expect(pill.classList.contains('dragging')).toBe(true);
  send.mockClear();

  hidden.mockReturnValue(true);
  document.dispatchEvent(new Event('visibilitychange'));
  expect(pill.classList.contains('dragging')).toBe(false);
  expect(pill.releasePointerCapture).toHaveBeenCalledExactlyOnceWith(1);
  pill.dispatchEvent(new PointerEvent('pointerup', pointer));
  pill.dispatchEvent(new PointerEvent('lostpointercapture', pointer));
  expect(send.mock.calls).toEqual([['desktop-hud:drag-end'], ['desktop-hud:interactive', false]]);
});
