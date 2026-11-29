import { style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';

export const Preview = style({ overflow: 'hidden' });
export const Label = style({
  display: 'flex',
  alignItems: 'center',
  gap: config.space.S200,
  minInlineSize: 0,
});
export const Description = style({
  display: 'flex',
  alignItems: 'baseline',
  flexWrap: 'wrap',
  columnGap: config.space.S200,
  minInlineSize: 0,
});
export const Meta = style({ opacity: 0.75 });

export const Footer = style({
  display: 'block',
  inlineSize: '100%',
  paddingBlock: config.space.S200,
  borderBlockStart: `${config.borderWidth.B300} solid ${color.SurfaceVariant.ContainerLine}`,
  fontSize: toRem(12),
});
