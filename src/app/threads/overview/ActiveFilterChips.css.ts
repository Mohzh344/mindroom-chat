import { style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';
import { touchTarget } from '../../ui/styles/touchTarget';
import { Clear } from './ThreadFilterDropdown.css';

const PART_BLOCK_SIZE = toRem(28);
export const Row = style({
  display: 'flex',
  flexWrap: 'wrap',
  minInlineSize: 0,
  gap: config.space.S100,
  alignItems: 'center',
  '@media': {
    '(pointer: coarse)': {
      rowGap: config.space.S200,
      columnGap: config.space.S200,
      paddingBlock: config.space.S100,
    },
  },
});
export const Chip = style({
  display: 'inline-flex',
  flexShrink: 0,
  alignItems: 'center',
  borderRadius: config.radii.R300,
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
  paddingInlineStart: config.space.S200,
  paddingInlineEnd: config.space.S100,
  whiteSpace: 'nowrap',
});
const Action = style([
  Clear,
  Part,
  touchTarget('0px', '', { blockReach: config.space.S100 }),
  {
    color: 'inherit',
    paddingBlock: 0,
    borderRadius: 0,
    selectors: { '&&:hover': { backgroundColor: color.Primary.ContainerHover } },
  },
]);
const startCorners = {
  borderStartStartRadius: config.radii.R300,
  borderEndStartRadius: config.radii.R300,
};
export const Open = style([Action, startCorners]);
export const Remove = style([
  Action,
  {
    paddingInline: toRem(6),
    borderStartEndRadius: config.radii.R300,
    borderEndEndRadius: config.radii.R300,
    '@media': {
      '(pointer: coarse)': { minInlineSize: PART_BLOCK_SIZE, justifyContent: 'center' },
    },
  },
]);
export const RemoveOnly = style([Remove, startCorners]);
export const Label = style({ maxInlineSize: toRem(180) });
