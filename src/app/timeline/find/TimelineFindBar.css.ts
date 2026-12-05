import { globalStyle, style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';
import { controlsTopInset } from '../../ui/styles/RoomOverlay.css';

// Folds supplies the theme's semantic color tokens.
globalStyle('::highlight(mindroom-find)', {
  backgroundColor: color.Warning.Container,
  color: color.Warning.OnContainer,
});
globalStyle('::highlight(mindroom-find-active)', {
  backgroundColor: color.Primary.Main,
  color: color.Primary.OnMain,
});
globalStyle('[data-find-active-row="true"]', {
  backgroundColor: `color-mix(in srgb, ${color.Warning.Container} 35%, transparent)`,
});

export const Bar = style({
  position: 'absolute',
  insetBlockStart: `calc(${controlsTopInset} + ${config.space.S300})`,
  insetInlineEnd: config.space.S300,
  zIndex: 7,
  boxSizing: 'border-box',
  inlineSize: 'max-content',
  maxInlineSize: `min(${toRem(480)}, calc(100% - 2 * ${config.space.S300}))`,
  borderRadius: config.radii.Pill,
  padding: config.space.S200,
  display: 'flex',
  flexWrap: 'wrap',
  alignItems: 'center',
  justifyContent: 'flex-end',
  gap: config.space.S200,
});

export const Field = style({
  flex: `1 1 ${toRem(136)}`,
  minInlineSize: 0,
  paddingInlineStart: config.space.S200,
  display: 'flex',
  alignItems: 'center',
  gap: config.space.S200,
});

export const Input = style({
  minInlineSize: 0,
  inlineSize: '100%',
  background: 'transparent',
  border: 0,
  borderRadius: config.radii.R400,
  paddingBlock: config.space.S100,
  paddingInline: config.space.S100,
  font: 'inherit',
  color: 'inherit',
  selectors: { '&:focus-visible': { outlineColor: color.Other.FocusRing } },
});

export const Status = style({
  display: 'inline-flex',
  alignItems: 'center',
  gap: config.space.S100,
  fontVariantNumeric: 'tabular-nums',
});

export const Actions = style({
  display: 'flex',
  alignItems: 'center',
  gap: config.space.S100,
  borderInlineStart: `${config.borderWidth.B300} solid ${color.Surface.ContainerLine}`,
  paddingInlineStart: config.space.S200,
});
