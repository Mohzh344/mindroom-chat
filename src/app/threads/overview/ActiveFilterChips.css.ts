import { style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';
import { touchTarget } from '../../ui/styles/touchTarget';
import { Clear } from './ThreadFilterDropdown.css';

export const Row = style({
  display: 'flex',
  flexWrap: 'wrap',
  maxHeight: '76px',
  overflowY: 'auto',
  overscrollBehavior: 'contain',
  gap: config.space.S100,
  alignItems: 'center',
  '@media': {
    '(pointer: coarse)': {
      paddingBlock: toRem(8),
      marginBlock: `${toRem(-2)} ${toRem(-8)}`,
      rowGap: toRem(16),
      maxHeight: toRem(104),
    },
  },
});
export const Chip = style([
  Clear,
  touchTarget(`calc(${toRem(2)} + ${config.borderWidth.B300})`, '', {
    blockReach: `calc(${toRem(8)} + ${config.borderWidth.B300})`,
  }),
  {
    display: 'inline-flex',
    alignItems: 'center',
    gap: config.space.S100,
    maxInlineSize: '100%',
    minInlineSize: 0,
    minBlockSize: toRem(28),
    paddingBlock: 0,
    borderRadius: config.radii.Pill,
    border: `${config.borderWidth.B300} solid ${color.Primary.ContainerLine}`,
    backgroundColor: color.Primary.Container,
    color: color.Primary.OnContainer,
    selectors: { '&:hover': { backgroundColor: color.Primary.ContainerHover } },
  },
]);

export const ClearButton = style([
  Clear,
  touchTarget(toRem(2), '', { blockReach: toRem(8) }),
  {
    '@media': {
      '(pointer: coarse)': {
        display: 'inline-flex',
        alignItems: 'center',
        minBlockSize: toRem(28),
      },
    },
  },
]);
