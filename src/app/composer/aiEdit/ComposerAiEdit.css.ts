import { createVar, fallbackVar, keyframes, style } from '@vanilla-extract/css';
import { color, config } from 'folds';
import { glassFloating, glassOutline, glassSurface } from '../../ui/styles/Glass.css';

export const Anchor = style({ position: 'relative' });
export const Docked = style({
  padding: '8px 14px',
  borderBlockEnd: `${config.borderWidth.B300} solid color-mix(in srgb, ${color.SurfaceVariant.ContainerLine} 55%, transparent)`,
  backgroundColor: `color-mix(in srgb, ${color.SurfaceVariant.Container} 28%, transparent)`,
  color: color.SurfaceVariant.OnContainer,
});
const primaryHeight = createVar();
export const Phone = style({ vars: { [primaryHeight]: '28px' } });
export const PhoneSelection = style({
  display: 'flex',
  flexWrap: 'wrap',
  alignItems: 'center',
  gap: 6,
  padding: '8px 12px',
});
export const FloatingPill = style([
  glassSurface({ level: 'overlay', variant: 'Surface' }),
  glassFloating,
  glassOutline,
  {
    position: 'absolute',
    insetBlockStart: 0,
    insetInlineStart: 0,
    zIndex: 3,
    visibility: 'hidden',
    maxInlineSize: '100%',
    display: 'inline-flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: 2,
    padding: 4,
    borderRadius: config.radii.Pill,
  },
]);
export const Hairline = style({
  inlineSize: 1,
  blockSize: 14,
  backgroundColor: color.Surface.ContainerLine,
});
export const SparkleIcon = style({
  inlineSize: config.size.X400,
  blockSize: config.size.X400,
  flexShrink: 0,
});

const Button = style({
  display: 'inline-flex',
  flexShrink: 0,
  alignItems: 'center',
  justifyContent: 'center',
  borderRadius: config.radii.Pill,
  border: 'none',
  backgroundColor: 'transparent',
  color: color.SurfaceVariant.OnContainer,
  cursor: 'pointer',
  userSelect: 'none',
  whiteSpace: 'nowrap',
  selectors: {
    '&:focus-visible': { outline: `2px solid ${color.Primary.Main}`, outlineOffset: 1 },
  },
  '@media': {
    '(prefers-reduced-motion: no-preference)': {
      transition: 'background-color 120ms, border-color 120ms, color 120ms, opacity 120ms',
    },
  },
});
const Pill = style([
  Button,
  { blockSize: 26, gap: 5, fontSize: '0.8125rem', fontWeight: 500, lineHeight: 1 },
]);
export const PrimaryPill = style([
  Pill,
  {
    blockSize: fallbackVar(primaryHeight, '26px'),
    paddingInline: 11,
    backgroundColor: color.Primary.Main,
    color: color.Primary.OnMain,
    '@media': { '(hover: hover)': { ':hover': { backgroundColor: color.Primary.MainHover } } },
  },
]);
export const GhostPill = style([
  Pill,
  {
    paddingInline: 9,
    selectors: {
      [`${FloatingPill} &`]: { color: color.Surface.OnContainer },
      '&[aria-expanded="true"]': {
        backgroundColor: color.Primary.Container,
        color: color.Primary.OnContainer,
      },
    },
    '@media': {
      '(hover: hover)': {
        selectors: {
          '&:hover:not([aria-expanded="true"])': {
            backgroundColor: `color-mix(in srgb, ${color.SurfaceVariant.ContainerHover} 85%, transparent)`,
          },
        },
      },
    },
  },
]);
export const PresetChip = style([
  Button,
  {
    blockSize: 24,
    paddingInline: 10,
    gap: 4,
    fontSize: '0.75rem',
    fontWeight: 500,
    lineHeight: 1,
    border: `1px solid color-mix(in srgb, ${color.SurfaceVariant.ContainerLine} 75%, transparent)`,
    '@media': {
      '(hover: hover)': {
        ':hover': {
          backgroundColor: color.SurfaceVariant.ContainerHover,
          borderColor: color.SurfaceVariant.ContainerLine,
        },
      },
    },
  },
]);
export const GhostIcon = style([
  Button,
  {
    inlineSize: 28,
    blockSize: 28,
    padding: 0,
    opacity: 0.75,
    ':focus-visible': { opacity: 1 },
    '@media': {
      '(hover: hover)': {
        ':hover': { opacity: 1, backgroundColor: color.SurfaceVariant.ContainerHover },
      },
    },
  },
]);

export const Prompt = style({
  display: 'grid',
  gridTemplateColumns: 'minmax(0, 1fr)',
  gap: 8,
  padding: '10px 14px 9px',
});
export const Command = style({ display: 'flex', alignItems: 'center', gap: 8 });
export const Input = style({
  flex: 1,
  minInlineSize: 0,
  blockSize: 28,
  padding: 0,
  background: 'transparent',
  border: 0,
  outline: 0,
  fontSize: '0.875rem',
  color: color.SurfaceVariant.OnContainer,
  '::placeholder': { color: color.SurfaceVariant.OnContainer, opacity: 0.55 },
});
export const Presets = style({ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6 });
export const Scope = style({
  marginInlineStart: 'auto',
  fontSize: '0.75rem',
  fontWeight: 500,
  opacity: 0.6,
});
export const Validation = style({ fontSize: '0.78125rem', color: color.Critical.Main });

export const Row = style({
  display: 'flex',
  flexWrap: 'wrap',
  alignItems: 'center',
  gap: '6px 10px',
});
export const Actions = style({
  display: 'inline-flex',
  flexWrap: 'wrap',
  alignItems: 'center',
  maxInlineSize: '100%',
  gap: 4,
  marginInlineStart: 'auto',
});
export const Status = style({
  display: 'inline-flex',
  alignItems: 'center',
  gap: 6,
  minInlineSize: 0,
  fontSize: '0.8125rem',
  fontWeight: 500,
  lineHeight: 1.4,
  overflowWrap: 'anywhere',
});
export const StatusText = style({ opacity: 0.85 });
export const ErrorText = style({ color: color.Critical.Main });
export const AccentIcon = style({ flexShrink: 0, color: color.Primary.Main });
const pulse = keyframes({ '50%': { opacity: 0.45 } });
export const Listening = style({
  flexShrink: 0,
  inlineSize: 8,
  blockSize: 8,
  borderRadius: '50%',
  backgroundColor: color.Critical.Main,
  '@media': { '(prefers-reduced-motion: no-preference)': { animation: `${pulse} 1.2s infinite` } },
});
export const Diff = style({
  marginBlockStart: 8,
  padding: '8px 11px',
  borderRadius: config.radii.R300,
  backgroundColor: `color-mix(in srgb, ${color.Surface.Container} 65%, transparent)`,
  border: `1px solid color-mix(in srgb, ${color.SurfaceVariant.ContainerLine} 45%, transparent)`,
  fontSize: '0.8125rem',
  lineHeight: 1.55,
  maxBlockSize: '8.5rem',
  overflow: 'auto',
  overflowWrap: 'anywhere',
  whiteSpace: 'pre-wrap',
});
const DiffChange = style({ borderRadius: 4, padding: '1px 4px', marginInline: 1 });
export const Removed = style([
  DiffChange,
  {
    color: color.Critical.OnContainer,
    backgroundColor: `color-mix(in srgb, ${color.Critical.Main} 12%, transparent)`,
  },
]);
export const Added = style([
  DiffChange,
  {
    color: color.Success.OnContainer,
    backgroundColor: `color-mix(in srgb, ${color.Success.Main} 14%, transparent)`,
    textDecoration: 'none',
  },
]);
