import { ipcRenderer } from 'electron';

import { isPointInsidePill } from './hudGeometry';
import type { HudViewState } from './main/desktopControlHudView';

export const setupHud = (
  pill: HTMLElement,
  ipc: {
    send(channel: string, payload?: unknown): void;
    onState(listener: (state: HudViewState) => void): void;
  },
  clickThrough: boolean
): void => {
  let interactive: boolean | undefined;
  let drag: { start: PointerEvent; moved: boolean } | undefined;
  let lastWidth = 0;
  let lastHeight = 0;
  const inside = (x: number, y: number) =>
    isPointInsidePill({ x, y }, pill.getBoundingClientRect());
  const updateInteractive = (hit: boolean): void => {
    const next = Boolean(drag) || hit;
    if (!clickThrough || next === interactive) return;
    interactive = next;
    ipc.send('desktop-hud:interactive', next);
  };
  const measure = (): void => {
    const rect = pill.getBoundingClientRect();
    const width = Math.ceil(rect.width);
    const height = Math.ceil(rect.height);
    if (width !== lastWidth || height !== lastHeight) {
      lastWidth = width;
      lastHeight = height;
      interactive = undefined;
      ipc.send('desktop-hud:size', { width, height });
    }
  };
  const label = pill.querySelector('.label');
  const hint = pill.querySelector('.hint');
  const stop = pill.querySelector('.stop-mini');
  ipc.onState((state) => {
    pill.classList.toggle('collapsed', state.collapsed);
    pill.classList.toggle('no-hint', !state.stopHint);
    pill.setAttribute('aria-label', state.ariaLabel);
    if (state.tooltip) pill.title = state.tooltip;
    else pill.removeAttribute('title');
    if (label) label.textContent = state.label;
    if (hint) hint.textContent = state.stopHint;
    stop?.setAttribute('title', state.stopHint ? `Stop (${state.stopHint})` : 'Stop');
    // Main refreshes the hit test using the system cursor after state or bounds changes.
    // The next real pointer event must send its hit even if it matched the old state.
    interactive = undefined;
    measure();
  });

  pill.addEventListener('pointerdown', (e) => {
    if (drag || e.button !== 0 || !inside(e.clientX, e.clientY)) return;
    if (e.target instanceof Element && e.target.closest('a, button')) return;
    e.preventDefault();
    pill.setPointerCapture(e.pointerId);
    pill.classList.add('dragging');
    drag = { start: e, moved: false };
    updateInteractive(true);
    ipc.send('desktop-hud:drag-start', { screenX: e.screenX, screenY: e.screenY });
  });
  window.addEventListener('pointermove', (e) => {
    if (drag && e.pointerId !== drag.start.pointerId) return;
    if (!drag) {
      updateInteractive(inside(e.clientX, e.clientY));
      return;
    }
    const dx = e.screenX - drag.start.screenX;
    const dy = e.screenY - drag.start.screenY;
    if (!drag.moved && Math.hypot(dx, dy) <= 3) return;
    drag.moved = true;
    ipc.send('desktop-hud:drag-move', { dx, dy });
  });
  const finishDrag = (e?: PointerEvent): void => {
    if (!drag || (e && drag.start.pointerId !== e.pointerId)) return;
    const { pointerId } = drag.start;
    drag = undefined;
    pill.classList.remove('dragging');
    ipc.send('desktop-hud:drag-end');
    if (!e && pill.hasPointerCapture(pointerId)) pill.releasePointerCapture(pointerId);
    updateInteractive(e !== undefined && inside(e.clientX, e.clientY));
  };
  window.addEventListener('pointerup', finishDrag);
  window.addEventListener('pointercancel', finishDrag);
  pill.addEventListener('lostpointercapture', finishDrag);
  document.addEventListener('mouseleave', () => updateInteractive(false));
  document.addEventListener('visibilitychange', () => {
    interactive = undefined;
    if (document.hidden) finishDrag();
  });
  new ResizeObserver(measure).observe(pill);
  window.addEventListener('resize', () => {
    interactive = undefined;
  });
  measure();
  window.requestAnimationFrame(measure);
};

document.addEventListener(
  'DOMContentLoaded',
  () => {
    const pill = document.querySelector<HTMLElement>('.pill');
    if (pill)
      setupHud(
        pill,
        {
          send: (channel, payload) => ipcRenderer.send(channel, payload),
          onState: (listener) => {
            ipcRenderer.on('desktop-hud:state', (_event, state: HudViewState) => listener(state));
          },
        },
        process.platform === 'darwin'
      );
  },
  { once: true }
);
