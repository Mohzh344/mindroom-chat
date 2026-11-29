import { globalStyle, keyframes } from '@vanilla-extract/css';

export const badgePop = keyframes({
  '0%': { scale: 1 },
  '50%': { scale: 1.25 },
  '100%': { scale: 1 },
});

globalStyle('[data-motion-pop="true"]', {
  animation: `${badgePop} 240ms linear`,
  '@media': { '(prefers-reduced-motion: reduce)': { animation: 'none' } },
});
