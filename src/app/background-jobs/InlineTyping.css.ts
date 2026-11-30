import { style } from '@vanilla-extract/css';
import { color, config } from 'folds';
import { compactJumpArea } from '../ui/styles/roomArea.css';
import { touchTarget } from '../ui/styles/touchTarget';

const touchWidth = 44;
const truncate = { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } as const;
export const visuallyHidden = {
  position: 'absolute',
  width: 1,
  height: 1,
  minWidth: 0,
  overflow: 'hidden',
  clipPath: 'inset(50%)',
  whiteSpace: 'nowrap',
} as const;
export const VisuallyHidden = style(visuallyHidden);

export const InlineTyping = style({
  display: 'none',
  '@container': {
    [compactJumpArea]: {
      display: 'flex',
      boxSizing: 'content-box',
      alignItems: 'center',
      minInlineSize: 0,
      paddingInlineEnd: config.space.S100,
      borderInlineEnd: `1px solid ${color.SurfaceVariant.ContainerLine}`,
      selectors: {
        // Reserve the divider, dots and localized count rather than truncating the count.
        '&[data-typing-count]': { flex: 'none', minInlineSize: 'min-content' },
      },
      '@media': { '(pointer: coarse)': { minInlineSize: touchWidth } },
    },
  },
});

// The wrapper reserves the width; the hit layer only grows vertically, clear of the jobs buttons.
export const Trigger = style([
  touchTarget('0px'),
  {
    display: 'flex',
    flex: '1 1 auto',
    alignItems: 'center',
    gap: config.space.S100,
    minInlineSize: 0,
    padding: 0,
    border: 0,
    borderRadius: config.radii.R300,
    background: 'none',
    color: 'inherit',
    font: 'inherit',
    whiteSpace: 'nowrap',
    cursor: 'pointer',
    '@media': { '(pointer: coarse)': { minInlineSize: touchWidth } },
    selectors: {
      '&:focus-visible': { outline: `2px solid ${color.Primary.Main}`, outlineOffset: 2 },
    },
  },
]);

export const Name = style(truncate);

export const CompactTitle = style({
  ...truncate,
  display: 'none',
  fontWeight: config.fontWeight.W600,
  '@container': { [compactJumpArea]: { display: 'block' } },
});
