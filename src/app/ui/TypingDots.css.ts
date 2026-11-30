import { keyframes, style } from '@vanilla-extract/css';
import { color, toRem } from 'folds';

const hop = keyframes({
  '0%, 60%, 100%': { transform: 'none', opacity: 0.45 },
  '30%': { transform: `translateY(${toRem(-3)})`, opacity: 1 },
});

// The dots take the accent color; each one is a filled circle of that color.
export const TypingDots = style({
  color: color.Primary.Main,
  gap: toRem(3),
  display: 'flex',
  flex: 'none',
});

export const TypingDot = style({
  inlineSize: toRem(5),
  blockSize: toRem(5),
  borderRadius: '50%',
  backgroundColor: 'currentColor',
  opacity: 0.6,
  '@media': {
    '(prefers-reduced-motion: no-preference)': {
      animation: `${hop} 1.2s ease-in-out infinite`,
      selectors: {
        '&:nth-child(2)': { animationDelay: '150ms' },
        '&:nth-child(3)': { animationDelay: '300ms' },
      },
    },
  },
});
