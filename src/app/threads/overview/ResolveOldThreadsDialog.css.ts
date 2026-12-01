import { globalStyle, style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';

const hairline = (line: string, percent: number) =>
  `${config.borderWidth.B300} solid color-mix(in srgb, ${line} ${percent}%, transparent)`;
const rowHover = `color-mix(in srgb, ${color.Surface.ContainerHover} 70%, transparent)`;
const reducedMotionOff = '(prefers-reduced-motion: no-preference)';

export const Content = style({
  display: 'grid',
  gap: config.space.S300,
  paddingInline: config.space.S400,
  paddingBlockStart: config.space.S300,
  paddingBlockEnd: config.space.S400,
});

// Cutoff: a full-width segmented track; the chosen span lifts out of it as a card.
export const Cutoff = style({
  display: 'flex',
  padding: toRem(3),
  gap: toRem(2),
  borderRadius: config.radii.R400,
  border: hairline(color.SurfaceVariant.ContainerLine, 90),
  backgroundColor: `color-mix(in srgb, ${color.SurfaceVariant.Container} 80%, transparent)`,
});
export const CutoffOption = style({
  flex: '1 1 0',
  minInlineSize: 0,
  minBlockSize: toRem(28),
  paddingBlock: toRem(4),
  paddingInline: config.space.S200,
  border: `${config.borderWidth.B300} solid transparent`,
  borderRadius: `calc(${config.radii.R400} - ${toRem(3)})`,
  background: 'transparent',
  color: color.SurfaceVariant.OnContainer,
  font: 'inherit',
  fontSize: toRem(13),
  fontWeight: config.fontWeight.W500,
  fontVariantNumeric: 'tabular-nums',
  cursor: 'pointer',
  '@media': {
    [reducedMotionOff]: {
      transition: 'background-color 120ms ease, color 120ms ease, box-shadow 120ms ease',
    },
    '(hover: hover)': {
      selectors: {
        '&:not([aria-pressed=true]):not(:disabled):hover': {
          backgroundColor: color.SurfaceVariant.ContainerHover,
        },
      },
    },
    '(pointer: coarse)': { minBlockSize: toRem(36) },
  },
  selectors: {
    '&[aria-pressed=true]': {
      backgroundColor: color.Surface.Container,
      borderColor: color.Surface.ContainerLine,
      color: color.Surface.OnContainer,
      fontWeight: config.fontWeight.W600,
      boxShadow: `0 1px 2px color-mix(in srgb, ${color.Other.Shadow} 35%, transparent)`,
    },
    '&:disabled': { cursor: 'default', opacity: config.opacity.Disabled },
    '&:focus-visible': {
      outline: `${config.borderWidth.B400} solid ${color.Primary.Main}`,
      outlineOffset: '-1px',
    },
  },
});

const callout = style({
  display: 'flex',
  alignItems: 'flex-start',
  gap: config.space.S200,
  paddingBlock: toRem(10),
  paddingInline: config.space.S300,
  borderRadius: config.radii.R400,
  overflowWrap: 'anywhere',
});
export const Info = style([
  callout,
  {
    backgroundColor: `color-mix(in srgb, ${color.Primary.Container} 45%, transparent)`,
    border: hairline(color.Primary.ContainerLine, 45),
    color: color.Surface.OnContainer,
  },
]);
export const Error = style([
  callout,
  {
    backgroundColor: color.Critical.Container,
    border: hairline(color.Critical.ContainerLine, 70),
    color: color.Critical.OnContainer,
  },
]);
// One line of T200 is 1rem high next to a 1rem icon; nudge the glyph onto the text's first line.
export const CalloutIcon = style({ flexShrink: 0, marginBlockStart: toRem(1), opacity: 0.85 });
export const InfoIcon = style([CalloutIcon, { color: color.Primary.Main }]);

export const Selection = style({
  display: 'flex',
  flexWrap: 'wrap',
  alignItems: 'center',
  columnGap: config.space.S200,
  rowGap: config.space.S100,
  marginBlockEnd: `calc(-1 * ${config.space.S100})`,
  paddingInline: config.space.S100,
});
export const SelectedCount = style({
  fontWeight: config.fontWeight.W500,
  fontVariantNumeric: 'tabular-nums',
});
export const SelectionActions = style({
  display: 'flex',
  gap: config.space.S100,
  marginInlineStart: 'auto',
});
export const SelectionButton = style({
  selectors: {
    '&&': {
      height: toRem(26),
      paddingInline: config.space.S200,
      fontWeight: config.fontWeight.W500,
      color: color.Primary.OnContainer,
    },
  },
  '@media': { '(pointer: coarse)': { selectors: { '&&': { height: toRem(36) } } } },
});

// Eligible threads: one grouped card with hairlines between its rows.
export const Card = style({
  backgroundColor: color.Surface.Container,
  border: `${config.borderWidth.B300} solid ${color.Surface.ContainerLine}`,
  borderRadius: config.radii.R400,
  overflow: 'hidden',
});
export const Empty = style({
  paddingBlock: config.space.S400,
  paddingInline: config.space.S300,
  textAlign: 'center',
  color: color.SurfaceVariant.OnContainer,
});

export const Row = style({
  display: 'flex',
  alignItems: 'center',
  gap: config.space.S300,
  paddingBlock: toRem(10),
  paddingInline: config.space.S300,
  cursor: 'pointer',
  selectors: {
    '& + &': { borderBlockStart: hairline(color.Surface.ContainerLine, 60) },
    '&:focus-within': { backgroundColor: rowHover },
  },
  '@media': {
    [reducedMotionOff]: { transition: 'background-color 120ms ease' },
    '(hover: hover)': { selectors: { '&:hover': { backgroundColor: rowHover } } },
  },
});
export const RowDisabled = style({ cursor: 'default' });
globalStyle(`${Row} input[type=checkbox]`, {
  '@media': {
    '(forced-colors: active)': { appearance: 'auto', border: 'revert', forcedColorAdjust: 'auto' },
  },
});
globalStyle(`${Row} input[type=checkbox] + svg`, {
  '@media': { '(forced-colors: active)': { display: 'none' } },
});

export const Thread = style({
  flex: 1,
  minInlineSize: 0,
  display: 'flex',
  flexWrap: 'wrap',
  alignItems: 'baseline',
  columnGap: config.space.S300,
  rowGap: toRem(2),
});
export const ThreadTitle = style({
  flex: `1 1 ${toRem(160)}`,
  minInlineSize: 0,
  fontWeight: config.fontWeight.W500,
  overflowWrap: 'anywhere',
});
export const ThreadMeta = style({
  marginInlineStart: 'auto',
  whiteSpace: 'nowrap',
  fontVariantNumeric: 'tabular-nums',
});

// Skipped threads: a quieter card that discloses its rows.
export const Skipped = style({
  backgroundColor: `color-mix(in srgb, ${color.SurfaceVariant.Container} 45%, transparent)`,
  border: hairline(color.Surface.ContainerLine, 75),
  borderRadius: config.radii.R400,
  overflow: 'hidden',
});
export const Summary = style({
  display: 'flex',
  flexWrap: 'wrap',
  alignItems: 'center',
  columnGap: config.space.S200,
  rowGap: toRem(2),
  paddingBlock: toRem(10),
  paddingInline: config.space.S300,
  listStyle: 'none',
  cursor: 'pointer',
  color: color.Surface.OnContainer,
  '@media': {
    [reducedMotionOff]: { transition: 'background-color 120ms ease' },
    '(hover: hover)': { selectors: { '&:hover': { backgroundColor: rowHover } } },
  },
  selectors: {
    '&:focus-visible': {
      outline: `${config.borderWidth.B400} solid ${color.Primary.Main}`,
      outlineOffset: '-2px',
      borderRadius: config.radii.R400,
    },
  },
});
globalStyle(`${Summary}::-webkit-details-marker`, { display: 'none' });
globalStyle(`${Summary}::marker`, { content: '""' });

/** Points along the text while closed (right, or left in right-to-left), down while open. */
export const Chevron = style({
  flexShrink: 0,
  opacity: config.opacity.P400,
  selectors: {
    '[dir=rtl] &': { transform: 'rotate(180deg)' },
    'details[open] > summary &': { transform: 'rotate(90deg)' },
  },
  '@media': { [reducedMotionOff]: { transition: 'transform 150ms ease' } },
});
export const SummaryTitle = style({ fontWeight: config.fontWeight.W600 });
export const Breakdown = style({
  marginInlineStart: 'auto',
  fontVariantNumeric: 'tabular-nums',
  overflowWrap: 'anywhere',
});

export const SkippedRow = style({
  display: 'flex',
  alignItems: 'center',
  gap: config.space.S300,
  paddingBlock: config.space.S200,
  paddingInline: config.space.S300,
  borderBlockStart: hairline(color.Surface.ContainerLine, 60),
});
export const SkippedTitle = style({ flex: 1, minInlineSize: 0, overflowWrap: 'anywhere' });
export const Badge = style({
  display: 'inline-flex',
  alignItems: 'center',
  gap: toRem(4),
  flexShrink: 0,
  maxInlineSize: '50%',
  paddingBlock: toRem(2),
  paddingInline: toRem(8),
  borderRadius: config.radii.Pill,
  border: hairline(color.SurfaceVariant.ContainerLine, 80),
  backgroundColor: color.Surface.Container,
  color: color.SurfaceVariant.OnContainer,
  whiteSpace: 'nowrap',
});
export const BadgeLabel = style({ overflow: 'hidden', textOverflow: 'ellipsis' });
