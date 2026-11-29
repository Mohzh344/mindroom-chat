import { style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';
import { touchTarget } from '../../ui/styles/touchTarget';
import { Clear } from './ThreadFilterDropdown.css';

const PART_BLOCK_SIZE = toRem(26);
const TOUCH_SIZE = '44px';
const BLOCK_REACH = `max(0px, calc((${TOUCH_SIZE} - ${PART_BLOCK_SIZE}) / 2))`;

// The label and remove buttons touch. Give them width rather than reaching into each other.
const TouchAction = style([
  touchTarget('0px', '', { blockReach: BLOCK_REACH }),
  {
    '@media': {
      '(pointer: coarse)': { minInlineSize: TOUCH_SIZE, justifyContent: 'center' },
    },
  },
]);

export const Row = style({
  display: 'flex',
  flexWrap: 'nowrap',
  minInlineSize: 0,
  overflowX: 'auto',
  overflowY: 'hidden',
  overscrollBehaviorX: 'contain',
  scrollbarWidth: 'none',
  gap: config.space.S100,
  alignItems: 'center',
  selectors: { '&::-webkit-scrollbar': { display: 'none' } },
  // Reserve room for the hit layers above and below the pills inside the scroll clip.
  '@media': {
    '(pointer: coarse)': { paddingBlock: BLOCK_REACH },
  },
});
export const Chip = style({
  display: 'inline-flex',
  flexShrink: 0,
  alignItems: 'center',
  borderRadius: config.radii.Pill,
  border: `${config.borderWidth.B300} solid ${color.Primary.ContainerLine}`,
  backgroundColor: color.Primary.Container,
  color: color.Primary.OnContainer,
});
export const Part = style({
  display: 'inline-flex',
  flexShrink: 0,
  alignItems: 'center',
  gap: config.space.S100,
  minBlockSize: PART_BLOCK_SIZE,
  paddingInline: config.space.S200,
  whiteSpace: 'nowrap',
});
export const Action = style([
  Clear,
  Part,
  TouchAction,
  {
    color: 'inherit',
    paddingBlock: 0,
    borderRadius: config.radii.Pill,
    selectors: { '&&:hover': { backgroundColor: color.Primary.ContainerHover } },
  },
]);
export const Label = style({ maxInlineSize: toRem(180) });
export const Trailing = style([Clear, Part, TouchAction]);
