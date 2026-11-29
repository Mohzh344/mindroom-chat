import { keyframes, style } from '@vanilla-extract/css';

const recoveryFadeIn = keyframes({ from: { opacity: 0 }, to: { opacity: 1 } });

export const StartupRecoveryFade = style({
  '@media': {
    '(prefers-reduced-motion: no-preference)': { animation: `${recoveryFadeIn} 180ms ease-out` },
  },
});
