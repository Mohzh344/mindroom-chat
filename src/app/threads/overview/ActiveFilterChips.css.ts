import { style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';
import { Clear } from './ThreadFilterDropdown.css';

export const Row = style({
  display: 'flex',
  flexWrap: 'wrap',
  maxHeight: '76px',
  overflowY: 'auto',
  overscrollBehavior: 'contain',
  gap: config.space.S100,
  alignItems: 'center',
});
export const Chip = style([
  Clear,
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
