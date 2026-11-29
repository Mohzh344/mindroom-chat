import { globalStyle, keyframes } from '@vanilla-extract/css';
import { motion } from '../styles/Motion.css';

export const panelMotionMs = 220;
const timing = `${panelMotionMs}ms ${motion.easing.Standard}`;
const reducedMotion = '(prefers-reduced-motion: reduce)';
const from = {
  width: 'var(--mr-panel-from-width)',
  marginInlineStart: 'var(--mr-panel-from-margin)',
};

// Leave the last enter keyframe implicit: the panel's styled size can change as it enters.
export const panelEnter = keyframes({ from });
export const panelExit = keyframes({
  from,
  to: { width: 'var(--mr-panel-to-width)', marginInlineStart: 'var(--mr-panel-to-margin)' },
});

globalStyle('[data-panel-motion="enter"]', {
  animation: `${panelEnter} ${timing}`,
  '@media': { [reducedMotion]: { animation: 'none' } },
});
globalStyle('[data-panel-motion="exit"]', {
  animation: `${panelExit} ${timing} forwards`,
  '@media': { [reducedMotion]: { animationDuration: '0s' } },
});
