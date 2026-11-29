import type { Page } from '@playwright/test';

export type PanelMotionWindow = {
  panelHold?: string;
  panelHeld?: CSSAnimation;
  panelRate?: number;
};

/** Observe native CSS motions before paint so tests can hold one or slow them down. */
export const watchPanelMotion = (page: Page, selector = '*') =>
  page.addInitScript((panels) => {
    const state = window as unknown as PanelMotionWindow;
    new MutationObserver((records) => {
      if (!state.panelHold && state.panelRate === undefined) return;
      for (const { target } of records) {
        if (
          !(target instanceof HTMLElement) ||
          !target.matches(panels) ||
          !target.hasAttribute('data-panel-motion')
        ) {
          continue;
        }
        const hold = state.panelHold && target.matches(state.panelHold);
        if (!hold && state.panelRate === undefined) continue;
        const motion = target.getAnimations().find((item) => item instanceof CSSAnimation);
        if (!motion) continue;
        if (hold) {
          motion.pause();
          motion.currentTime = 0;
          state.panelHeld = motion;
          state.panelHold = undefined;
        } else if (state.panelRate !== undefined) motion.playbackRate = state.panelRate;
      }
    }).observe(document, { subtree: true, attributeFilter: ['data-panel-motion'] });
  }, selector);

export const holdNextPanelMotion = (page: Page, selector: string) =>
  page.evaluate((panelSelector) => {
    const state = window as unknown as PanelMotionWindow;
    state.panelHold = panelSelector;
    state.panelHeld = undefined;
  }, selector);

export const setPanelPlaybackRate = (page: Page, rate?: number) =>
  page.evaluate((playbackRate) => {
    (window as unknown as PanelMotionWindow).panelRate = playbackRate;
  }, rate);
