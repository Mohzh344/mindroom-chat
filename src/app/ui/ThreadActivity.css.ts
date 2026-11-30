import { style, styleVariants } from '@vanilla-extract/css';
import { DefaultReset, color, config, toRem } from 'folds';
import { glassFloating } from './styles/Glass.css';
import { headerInset } from './styles/RoomOverlay.css';
import {
  THREAD_BANNER_BOTTOM_MARGIN,
  THREAD_HEADER_BOTTOM_GAP,
} from './styles/threadHeaderSpacing';

const threadBannerInset = `max(${config.space.S100}, calc(var(--room-thread-header-height, 0px) - ${THREAD_HEADER_BOTTOM_GAP} - ${THREAD_BANNER_BOTTOM_MARGIN} + ${config.space.S100}))`;
const activityInset = `var(--thread-activity-filter-bar-height, ${threadBannerInset})`;

export const Activity = style([
  DefaultReset,
  {
    marginTop: config.space.S100,
    marginBottom: config.space.S100,
    minWidth: 0,
    '@media': {
      '(pointer: coarse)': {
        // Reserve the 8px hit-area extension outside the box so the unstuck line shares its top.
        marginBlock: 12,
        // Adjacent margins collapse: leave 8px + 4px + 8px between lines.
        selectors: { '& + &': { marginTop: 20 } },
      },
    },
  },
]);

// One full-width row per activity: no border at rest and a tint on hover, so every row has the
// same geometry. The chevron follows the text.
export const Line = style([
  DefaultReset,
  {
    display: 'flex',
    alignItems: 'center',
    gap: config.space.S200,
    width: `calc(100% + ${config.space.S200})`,
    marginInline: `calc(${config.space.S100} * -1)`,
    padding: `${toRem(3)} ${config.space.S100}`,
    border: 'none',
    borderRadius: config.radii.R300,
    background: 'none',
    color: color.Surface.OnContainer,
    font: 'inherit',
    fontSize: toRem(13),
    textAlign: 'start',
    cursor: 'pointer',
    selectors: {
      // Only the expanded ThreadActivity line gets the floating material.
      [`&${glassFloating}`]: {
        position: 'sticky',
        insetBlockStart: `calc(${headerInset} + ${activityInset})`,
        zIndex: 1,
        color: color.SurfaceVariant.OnContainer,
      },
      '&:focus-visible': {
        outline: `${config.borderWidth.B600} solid ${color.Primary.Main}`,
        outlineOffset: toRem(1),
      },
    },
    // A touch screen keeps :hover on the line tapped last; only a pointer that can hover tints it.
    '@media': {
      '(pointer: coarse)': {
        minBlockSize: 28,
        // Only non-sticky lines reach into the reserved margins to make a 44px touch target.
        selectors: {
          [`&:not(${glassFloating})`]: { position: 'relative' },
          [`&:not(${glassFloating})::after`]: {
            content: '""',
            position: 'absolute',
            insetBlock: 'min(0px, calc((100% - 44px) / 2))',
            insetInline: 0,
          },
        },
      },
      '(hover: hover)': {
        selectors: {
          // The material handles its own hover tint and opaque fallback.
          [`&:hover:not(${glassFloating})`]: {
            backgroundColor: color.SurfaceVariant.ContainerHover,
          },
        },
      },
    },
  },
]);

const IconTile = style({
  flexShrink: 0,
  display: 'grid',
  placeItems: 'center',
  width: toRem(22),
  height: toRem(22),
  borderRadius: toRem(7),
});

export const Icon = styleVariants({
  neutral: [
    IconTile,
    { backgroundColor: color.SurfaceVariant.Container, color: color.SurfaceVariant.OnContainer },
  ],
  success: [
    IconTile,
    { backgroundColor: color.Success.Container, color: color.Success.OnContainer },
  ],
  critical: [
    IconTile,
    { backgroundColor: color.Critical.Container, color: color.Critical.OnContainer },
  ],
  warning: [
    IconTile,
    { backgroundColor: color.Warning.Container, color: color.Warning.OnContainer },
  ],
});

// A title too long for the line truncates, so the chevron stays in view after it.
export const Title = style({
  minWidth: 0,
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  fontWeight: 600,
  whiteSpace: 'nowrap',
});

// The detail takes only the room the title leaves, so it gives way first.
export const Detail = style({
  flex: '1 1 0px',
  maxWidth: 'max-content',
  minWidth: 0,
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
  opacity: 0.9,
});

/**
 * Points along the text while collapsed (right, or left in right-to-left), down while open. An
 * approval receipt inside the panel uses it too, open with its details element.
 */
export const Chevron = style({
  flexShrink: 0,
  opacity: config.opacity.P400,
  selectors: {
    '[dir=rtl] &': { transform: 'rotate(180deg)' },
    [`${Line}[aria-expanded="true"] &, details[open] > summary &`]: { transform: 'rotate(90deg)' },
  },
  '@media': {
    '(prefers-reduced-motion: no-preference)': { transition: 'transform 150ms ease' },
  },
});

export const Panel = style({
  border: `${config.borderWidth.B300} solid ${color.SurfaceVariant.ContainerLine}`,
  marginBlockStart: config.space.S100,
  borderRadius: config.radii.R400,
  backgroundColor: `color-mix(in srgb, ${color.SurfaceVariant.Container} 60%, transparent)`,
  overflow: 'hidden',
});

// Composed with MessageTextBody's 0.9 streaming opacity, 0.95 keeps >= 4.5:1 AA across all 23 palettes.
export const MUTED_LIVE_OPACITY = 0.95;

// Bottom-aligned monospace output base shared by live tool previews and fallback output.
export const MonoOutput = style([
  DefaultReset,
  {
    display: 'flex',
    flexDirection: 'column',
    justifyContent: 'flex-end',
    overflow: 'hidden',
    margin: 0,
    color: color.Surface.OnContainer,
    fontFamily: 'var(--font-mono)',
    whiteSpace: 'pre-wrap',
    overflowWrap: 'anywhere',
  },
]);

// The latest output of a running call, under its activity line whether or not the panel is open. At most six
// rendered lines show, the newest at the bottom, however long a wrapped line is.
export const Output = style([
  MonoOutput,
  {
    maxHeight: '9em',
    margin: `${config.space.S100} 0 0`,
    paddingInlineStart: config.space.S300,
    borderInlineStart: `${config.borderWidth.B600} solid ${color.SurfaceVariant.ContainerLine}`,
    fontSize: toRem(12),
    lineHeight: 1.5,
    opacity: MUTED_LIVE_OPACITY,
  },
]);

export const OutputLabel = style({
  margin: `${config.space.S100} 0 0`,
  overflow: 'hidden',
  color: color.Surface.OnContainer,
  fontFamily: 'var(--font-mono)',
  fontSize: toRem(12),
  opacity: MUTED_LIVE_OPACITY,
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
});

// Rows in the panel are separated by quiet dividers, not nested boxes.
export const Row = style({
  display: 'grid',
  gridTemplateColumns: `${toRem(22)} minmax(0, 1fr)`,
  columnGap: toRem(10),
  rowGap: toRem(4),
  alignItems: 'start',
  paddingBlock: toRem(10),
  paddingInline: `${toRem(12)} ${toRem(14)}`,
  selectors: {
    '& + &': {
      borderTop: `${config.borderWidth.B300} solid ${color.SurfaceVariant.ContainerLine}`,
    },
  },
});

export const RowBody = style({
  display: 'flex',
  flexDirection: 'column',
  gap: toRem(2),
  minWidth: 0,
});

export const RowName = style({
  fontFamily: 'var(--font-mono)',
  fontSize: toRem(13),
  fontWeight: config.fontWeight.W600,
  lineHeight: toRem(22),
});

// A row's name and, while the call runs long, how long it has run.
export const RowHead = style({
  display: 'flex',
  alignItems: 'baseline',
  flexWrap: 'wrap',
  columnGap: config.space.S200,
  minWidth: 0,
});

// How long a running call has run: muted, never cut short, its digits one width as it ticks.
export const Elapsed = style({
  flexShrink: 0,
  fontSize: toRem(12),
  fontVariantNumeric: 'tabular-nums',
  opacity: config.opacity.P400,
  whiteSpace: 'nowrap',
});

export const RowText = style({
  fontSize: toRem(13),
  minWidth: 0,
});

export const Result = style([
  DefaultReset,
  {
    display: 'block',
    width: '100%',
    padding: 0,
    border: 'none',
    background: 'none',
    color: 'inherit',
    fontFamily: 'var(--font-mono)',
    fontSize: toRem(12),
    lineHeight: 1.5,
    textAlign: 'start',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    opacity: 0.75,
    whiteSpace: 'nowrap',
    cursor: 'pointer',
    selectors: {
      '&[aria-expanded="true"]': { whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' },
      '&:focus-visible': {
        outline: `${config.borderWidth.B600} solid ${color.Primary.Main}`,
        borderRadius: config.radii.R300,
      },
    },
  },
]);
