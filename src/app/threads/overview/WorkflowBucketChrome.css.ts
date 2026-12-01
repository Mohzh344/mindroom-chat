import { createVar, globalStyle, keyframes, style } from '@vanilla-extract/css';
import { color, toRem } from 'folds';
import { motion } from '../../ui/styles/Motion.css';
import type { CompactThreadSectionId } from './compactThreadSections';

const REDUCED = '(prefers-reduced-motion: reduce)';
const ROLL = `380ms ${motion.easing.Decelerate}`;
const EASE = motion.easing.Standard;

export const BucketIcon = style({ display: 'inline-flex', flexShrink: 0, alignSelf: 'center' });
export const Glyph = style({ display: 'block', overflow: 'visible' });
export const CountSlot = style({
  display: 'inline-flex',
  alignItems: 'center',
  position: 'relative',
  whiteSpace: 'nowrap',
  flexShrink: 0,
});

const rollDirection = createVar();
const rollIn = keyframes({
  from: { transform: `translateY(calc(${rollDirection} * 100%))`, opacity: 0 },
});
const rollOut = keyframes({
  to: { transform: `translateY(calc(${rollDirection} * -100%))`, opacity: 0 },
});

export const WorkflowCount = style({
  position: 'relative',
  display: 'inline-grid',
  overflow: 'hidden',
  fontVariantNumeric: 'tabular-nums',
  opacity: 0.7,
  vars: { [rollDirection]: '1' },
  selectors: { '&[data-roll="down"]': { vars: { [rollDirection]: '-1' } } },
});

export const RollIn = style({
  animation: `${rollIn} ${ROLL}`,
  '@media': { [REDUCED]: { animation: 'none' } },
});
export const RollOut = style({
  position: 'absolute',
  insetBlockStart: 0,
  insetInlineStart: 0,
  animation: `${rollOut} ${ROLL} forwards`,
  '@media': { [REDUCED]: { display: 'none' } },
});

// ─── A new thread pings Needs you ──────────────────────────────────────────

// The longer animation fades out the dot after the pulses.
const pingPop = keyframes({
  '0%': {
    opacity: 0,
    transform: 'scale(0.4)',
    animationTimingFunction: 'cubic-bezier(.3,1.6,.5,1)',
  },
  '8%': { opacity: 1, transform: 'none' },
  '80%': { opacity: 1 },
  '100%': { opacity: 0 },
});
const pulse = keyframes({
  from: { boxShadow: `0 0 0 0 color-mix(in srgb, ${color.Primary.Main} 60%, transparent)` },
  to: { boxShadow: `0 0 0 ${toRem(7)} transparent` },
});

export const PingDot = style({
  position: 'absolute',
  insetBlock: 0,
  marginBlock: 'auto',
  insetInlineStart: `calc(100% + ${toRem(5)})`,
  width: toRem(6),
  height: toRem(6),
  borderRadius: '50%',
  background: color.Primary.Main,
  opacity: 0,
  pointerEvents: 'none',
  animation: `${pingPop} 3.8s ${motion.easing.Standard} forwards, ${pulse} 1.6s ease-out 2`,
  '@media': { [REDUCED]: { animation: 'none' } },
});

const ring = keyframes({
  '0%': { transform: 'rotate(0)' },
  '20%': { transform: 'rotate(16deg)' },
  '40%': { transform: 'rotate(-13deg)' },
  '60%': { transform: 'rotate(9deg)' },
  '80%': { transform: 'rotate(-5deg)' },
  '100%': { transform: 'rotate(0)' },
});
const turn = keyframes({ to: { transform: 'rotate(360deg)' } });
const sweep = keyframes({ from: { transform: 'rotate(-360deg)' } });
const float = keyframes({
  '50%': { transform: `translateY(${toRem(-2)})`, opacity: 0.55 },
});
const draw = keyframes({
  from: { strokeDashoffset: 22 },
  to: { strokeDashoffset: 0 },
});

const gesture = (
  id: CompactThreadSectionId,
  animation: string,
  part = '',
  extra: { transformOrigin?: string; strokeDasharray?: number } = {}
) =>
  globalStyle(`${BucketIcon}[data-gesture][data-workflow-bucket-icon="${id}"] ${Glyph}${part}`, {
    ...extra,
    animation,
    '@media': { [REDUCED]: { animation: 'none' } },
  });

gesture('needsYou', `${ring} 650ms ease-out`, '', { transformOrigin: '50% 10%' });
gesture('working', `${turn} 800ms ${EASE}`);
// The clock hand's transform origin is in its 24-unit SVG view box.
gesture('later', `${sweep} 700ms ${EASE}`, ' > path:nth-child(2)', {
  transformOrigin: '12px 12px',
});
gesture('quiet', `${float} 600ms ${EASE}`);
gesture('done', `${draw} 420ms ${EASE} forwards`, ' > path', { strokeDasharray: 22 });
