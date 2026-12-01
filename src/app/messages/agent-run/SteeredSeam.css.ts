import { style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';

export const Seam = style({
  display: 'flex',
  alignItems: 'center',
  gap: config.space.S200,
  marginBlock: toRem(6),
  color: color.Surface.OnContainer,
  fontSize: toRem(12),
  lineHeight: toRem(20),
  fontWeight: 500,
});

export const Icon = style({ color: color.Primary.Main, flex: 'none' });
export const Rule = style({
  flex: 1,
  minWidth: toRem(16),
  blockSize: toRem(1),
  background: color.Surface.ContainerLine,
});
