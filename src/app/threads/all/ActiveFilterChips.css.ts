import { style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';
import { Clear } from '../overview/ThreadFilterDropdown.css';

export const Chips = style({
  display: 'flex',
  alignItems: 'center',
  flexWrap: 'wrap',
  gap: config.space.S100,
  paddingBlock: config.space.S100,
  paddingInline: config.space.S300,
});

export const Chip = style({
  display: 'inline-flex',
  minInlineSize: 0,
  maxInlineSize: '100%',
  alignItems: 'center',
  gap: config.space.S100,
  paddingBlock: toRem(3),
  paddingInline: config.space.S200,
  border: `${config.borderWidth.B300} solid ${color.Secondary.ContainerLine}`,
  borderRadius: config.radii.Pill,
  backgroundColor: color.Secondary.Container,
  color: color.Secondary.OnContainer,
  cursor: 'pointer',
  selectors: {
    '&:hover': { backgroundColor: color.Secondary.ContainerHover },
    '&:focus-visible': { outline: `2px solid ${color.Primary.Main}`, outlineOffset: '-2px' },
  },
});

export const Excluded = style({
  borderColor: color.Critical.ContainerLine,
  backgroundColor: color.Critical.Container,
  color: color.Critical.OnContainer,
  selectors: { '&&:hover': { backgroundColor: color.Critical.ContainerHover } },
});

export const Reset = style([Clear, { flexShrink: 0 }]);
