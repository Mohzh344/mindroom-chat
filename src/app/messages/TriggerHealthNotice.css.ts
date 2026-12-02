import { createVar, style, styleVariants } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';
import * as callout from './agent-run/RunErrorCard.css';

export { Copy, Title } from './agent-run/RunErrorCard.css';

const accent = createVar();
const onAccent = createVar();
// The icon and chip foregrounds stay above 4.5:1 on this tint across all 23 palettes.
const tint = `color-mix(in srgb, ${accent} 14%, transparent)`;

const banner = style({
  display: 'flex',
  alignItems: 'flex-start',
  gap: toRem(9),
  boxSizing: 'border-box',
  inlineSize: 'fit-content',
  minWidth: 0,
  maxInlineSize: `min(100%, ${toRem(480)})`,
  marginBlock: config.space.S100,
  paddingBlock: toRem(8),
  paddingInline: toRem(12),
  borderRadius: toRem(12),
  border: `${config.borderWidth.B300} solid color-mix(in srgb, ${accent} 38%, ${color.SurfaceVariant.ContainerLine})`,
  backgroundColor: `color-mix(in srgb, ${accent} 8%, ${color.SurfaceVariant.Container})`,
  color: color.SurfaceVariant.OnContainer,
  textAlign: 'start',
  whiteSpace: 'normal',
  overflowWrap: 'anywhere',
});

const tone = ({ Main, OnContainer }: typeof color.Critical) => ({
  vars: { [accent]: Main, [onAccent]: OnContainer },
});
export const Banner = styleVariants({
  failed: [banner, tone(color.Critical)],
  recovered: [banner, tone(color.Success)],
});

export const IconTile = style({
  display: 'grid',
  placeItems: 'center',
  flexShrink: 0,
  inlineSize: toRem(22),
  blockSize: toRem(22),
  borderRadius: toRem(7),
  backgroundColor: tint,
  color: onAccent,
});

export const TitleRow = style([callout.TitleRow, { minBlockSize: toRem(22) }]);

export const TriggerId = style({
  minWidth: 0,
  fontFamily: 'var(--font-mono)',
  fontSize: toRem(12),
});

export const TriggerButton = style([
  TriggerId,
  {
    padding: 0,
    border: 0,
    borderRadius: config.radii.R300,
    background: 'transparent',
    color: 'inherit',
    textAlign: 'start',
    textDecoration: 'underline',
    textUnderlineOffset: toRem(2),
    cursor: 'pointer',
    selectors: {
      '&:focus-visible': {
        outline: `${toRem(2)} solid ${color.Primary.Main}`,
        outlineOffset: toRem(2),
      },
    },
  },
]);

export const Chip = style({
  minWidth: 0,
  paddingBlock: toRem(1),
  paddingInline: toRem(6),
  borderRadius: config.radii.Pill,
  backgroundColor: tint,
  color: onAccent,
  fontSize: toRem(11),
  fontWeight: config.fontWeight.W500,
  lineHeight: 1.4,
});

export const Detail = style({ margin: 0, whiteSpace: 'pre-wrap' });
