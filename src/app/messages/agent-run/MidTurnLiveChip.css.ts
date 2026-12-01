import { keyframes, style, styleVariants } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';

const pulse = keyframes({ '50%': { opacity: 0.7 } });

const chip = style({
  display: 'flex',
  alignItems: 'center',
  gap: config.space.S100,
  marginBlock: toRem(4),
  inlineSize: 'fit-content',
  maxInlineSize: '100%',
  boxSizing: 'border-box',
  paddingBlock: toRem(2),
  paddingInline: toRem(8),
  borderRadius: config.radii.Pill,
  fontSize: toRem(12),
  lineHeight: toRem(18),
  fontWeight: 500,
  overflowWrap: 'anywhere',
});

const tone = (accent: string, borderMix: number) => ({
  color: accent,
  background: `color-mix(in srgb, ${accent} 12%, transparent)`,
  border: `${config.borderWidth.B300} solid color-mix(in srgb, ${accent} ${borderMix}%, ${color.SurfaceVariant.ContainerLine})`,
});

export const Chip = styleVariants({
  queued: [chip, tone(color.Primary.Main, 35)],
  steering: [chip, tone(color.Warning.Main, 38)],
});

export const Label = style({ color: color.Surface.OnContainer });
export const Icon = style({
  flex: 'none',
  '@media': {
    '(prefers-reduced-motion: no-preference)': { animation: `${pulse} 1.6s ease-in-out infinite` },
  },
});
