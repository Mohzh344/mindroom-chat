import { keyframes, style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';
import { glassFloating, glassSurface } from '../../ui/styles/Glass.css';
import { compactJumpArea } from '../../ui/styles/roomArea.css';
import { touchTarget } from '../../ui/styles/touchTarget';

export const ARRIVE_DURATION_MS = 160;
export const arrive = keyframes({
  from: { opacity: 0, transform: `translateY(${toRem(4)})` },
  to: { opacity: 1, transform: 'none' },
});

// A small glass strip above the composer, inset like the composer card by the dock's row.
export const TypingStrip = style([
  glassSurface({ level: 'panel', variant: 'SurfaceVariant' }),
  glassFloating,
  {
    display: 'flex',
    alignItems: 'center',
    gap: config.space.S200,
    // The strip hugs its text. With the jobs bar in its row it grows too: beside the bar the bar
    // takes nearly all the room left (its flex-grow is far larger), and on a line of its own,
    // under the bar, the strip spans it as the bar does.
    inlineSize: 'fit-content',
    maxInlineSize: '100%',
    minWidth: 0,
    selectors: { '&:not(:only-child)': { flexGrow: 1 } },
    marginBlockEnd: config.space.S200,
    // As tall as the jobs bar: the same padding around a 24 px line.
    paddingBlock: config.space.S100,
    paddingInlineStart: config.space.S300,
    paddingInlineEnd: toRem(2),
    borderRadius: config.radii.R400,
    color: color.SurfaceVariant.OnContainer,
    '@media': {
      '(prefers-reduced-motion: no-preference)': {
        selectors: {
          '&[data-typing-arriving="true"]': {
            animation: `${arrive} ${ARRIVE_DURATION_MS}ms ease-out`,
          },
        },
      },
    },
    '@container': {
      [compactJumpArea]: {
        paddingBlock: toRem(2),
        paddingInlineStart: config.space.S200,
        borderRadius: config.radii.Pill,
        marginBlockEnd: config.space.S100,
        selectors: { '&:not(:only-child)': { flexGrow: 0 } },
      },
    },
  },
]);

// The ✕ that drops the strip: 24 px, 44 by 44 px to a finger. Its area reaches 6 px past the strip
// above and below and 8 px past its end, within the gaps to the jobs bar and to the composer.
export const DropButton = style([
  touchTarget('22px'),
  {
    '@container': {
      [compactJumpArea]: {
        selectors: { '&&&': { blockSize: toRem(20), minHeight: toRem(20), paddingBlock: 0 } },
        '@media': {
          '(pointer: coarse)': {
            // Keep the 44 px target above the composer rather than extending under it.
            selectors: {
              '&&::after': {
                transform: `translateY(min(0px, calc(${toRem(12)} + ${config.space.S100} - 22px)))`,
              },
            },
          },
        },
      },
    },
  },
]);

export const TypingText = style({
  flexGrow: 1,
  minWidth: 0,
});
