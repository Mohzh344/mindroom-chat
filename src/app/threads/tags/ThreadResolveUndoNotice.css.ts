import { globalStyle, keyframes, style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';
import { noticeMotionFromBelow } from '../../ui/noticeMotion.css';

export const Card = style({
  ...noticeMotionFromBelow,
  position: 'relative',
  display: 'flex',
  alignItems: 'center',
  gap: config.space.S200,
  paddingBlock: config.space.S100,
  paddingInline: `${config.space.S300} ${config.space.S100}`,
  borderRadius: config.radii.Pill,
  maxInlineSize: `min(100%, ${toRem(560)})`,
  boxSizing: 'border-box',
  pointerEvents: 'auto',
});

export const Check = style({ flexShrink: 0, color: color.Success.Main });
export const Message = style({ minInlineSize: 0 });
export const Control = style({ flexShrink: 0 });
export const CountBadge = style([
  Control,
  {
    paddingInline: config.space.S100,
    borderRadius: config.radii.Pill,
    backgroundColor: `color-mix(in srgb, ${color.Surface.OnContainer} 8%, transparent)`,
    fontVariantNumeric: 'tabular-nums',
  },
]);
export const Undo = style({ flexShrink: 0, gap: config.space.S100 });

// A hybrid device with a trackpad or mouse still benefits from the hint.
globalStyle(`${Undo} [data-shortcut-keys]`, {
  '@media': { '(pointer: coarse) and (any-hover: none)': { display: 'none' } },
});

const countdown = keyframes({ to: { transform: 'scaleX(0)' } });
export const CountdownTrack = style({
  position: 'absolute',
  insetBlockEnd: 1,
  insetInline: config.space.S400,
  blockSize: 2,
  borderRadius: config.radii.Pill,
  backgroundColor: color.Primary.Main,
  opacity: 0.5,
  pointerEvents: 'none',
  transformOrigin: '0% 50%',
  selectors: { '[dir="rtl"] &': { transformOrigin: '100% 50%' } },
  '@media': {
    '(prefers-reduced-motion: no-preference)': {
      animationName: countdown,
      animationTimingFunction: 'linear',
      animationFillMode: 'forwards',
    },
  },
});
