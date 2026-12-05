import { style } from '@vanilla-extract/css';
import { color, config } from 'folds';

export const SearchHighlight = style({
  backgroundColor: color.Warning.Container,
  color: color.Warning.OnContainer,
  borderRadius: config.radii.R300,
});

export const SearchAccent = style({
  outline: `2px solid ${color.Warning.OnContainer}`,
  outlineOffset: '-1px',
  borderRadius: config.radii.Pill,
});
