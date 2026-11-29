import { style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';
import { motion } from '../../ui/styles/Motion.css';
import { transition } from '../../ui/styles/transition';
import { glassFloating, glassOverFadingBackdrop, glassSurface } from '../../ui/styles/Glass.css';
import { touchTarget } from '../../ui/styles/touchTarget';

export const Overview = style([
  glassSurface({ level: 'panel', variant: 'SurfaceVariant' }),
  glassFloating,
  glassOverFadingBackdrop,
  {
    margin: `${config.space.S200} ${config.space.S300}`,
    position: 'relative',
    minWidth: 0,
    borderRadius: config.radii.R500,
    padding: config.space.S200,
    border: `${config.borderWidth.B300} solid ${color.SurfaceVariant.ContainerLine}`, // room-light.png: a line outside the glass rim
  },
]);

/** At this toolbar width, layout options and toggles fold to their icons. */
export const NARROW_BAR = '(max-width: 40rem)';

export const ToolbarHeader = style({
  display: 'flex',
  // Wrap controls into recognizable rows when the room is narrow.
  flexWrap: 'wrap',
  containerType: 'inline-size',
  position: 'relative',
  // iOS 17 WebKit isolates this inline-size container. Keep its popovers above
  // ActiveFilterChips and the glassSurface specular rim (z-index: 2 in Glass.css.ts).
  zIndex: 3,
  placeItems: 'center start',
  columnGap: config.space.S200,
  rowGap: config.space.S100,
  '@media': { '(pointer: coarse)': { rowGap: config.space.S300 } },
});

export const BarToggleLabel = style({
  '@container': { [NARROW_BAR]: { display: 'none' } },
});

// An invisible, zero-height copy of the total (`data-reserve`) makes the count as wide as the total,
// so changing filters does not shift the controls after it. Generated content stays out of the count's
// text and accessible name.
export const CompactCountValue = style({
  selectors: {
    '&::after': {
      content: 'attr(data-reserve)',
      display: 'block',
      blockSize: 0,
      overflow: 'hidden',
      visibility: 'hidden',
    },
  },
});

const TOGGLE_SIZE = toRem(32);
// The hit layer starts at the padding box: allow half the gap plus the button's border.
const TOOLBAR_INLINE_REACH = `calc(${config.space.S100} + ${config.borderWidth.B300})`;
const TOOLBAR_BLOCK_REACH = `calc(${toRem(6)} + ${config.borderWidth.B300})`;

// Extend the controls’ hit areas into the gaps between them.
export const ToggleButton = style([
  touchTarget(TOOLBAR_INLINE_REACH, '', { blockReach: TOOLBAR_BLOCK_REACH, layer: '::before' }),
  {
    position: 'relative',
    display: 'inline-grid',
    placeItems: 'center',
    width: TOGGLE_SIZE,
    height: TOGGLE_SIZE,
    minWidth: TOGGLE_SIZE,
    padding: 0,
    boxSizing: 'border-box',
    borderRadius: config.radii.R400,
    border: `${config.borderWidth.B300} solid ${color.SurfaceVariant.ContainerLine}`, // a light rim, as on every bar control
    backgroundColor: color.SurfaceVariant.Container,
    color: color.SurfaceVariant.OnContainer,
    opacity: '0.72',
    cursor: 'pointer',
    font: 'inherit',
    transition: transition(['background-color', 'border-color', 'opacity'], motion.duration.Normal),

    // Only a pointer that can hover tints the button: a touch screen keeps :hover on the
    // button tapped last, so a toggle tapped off still looked on.
    '@media': {
      '(hover: hover)': {
        selectors: { '&:hover': { backgroundColor: color.SurfaceVariant.ContainerHover } },
      },
    },
    selectors: {
      '&:focus-visible': {
        outline: `2px solid ${color.Primary.Main}`,
        outlineOffset: '1px',
      },
    },
  },
]);

export const SortButton = style([
  touchTarget(TOOLBAR_INLINE_REACH, '', { blockReach: TOOLBAR_BLOCK_REACH }),
  {
    display: 'inline-flex',
    columnGap: config.space.S100,
    placeItems: 'center',
    flexShrink: 0,
    height: TOGGLE_SIZE,
    paddingInlineStart: config.space.S200,
    paddingInlineEnd: config.space.S200,
    boxSizing: 'border-box',
    borderRadius: config.radii.R400,
    border: `${config.borderWidth.B300} solid ${color.SurfaceVariant.ContainerLine}`, // matches the toggles
    backgroundColor: color.SurfaceVariant.Container,
    color: color.SurfaceVariant.OnContainer,
    cursor: 'pointer',
    whiteSpace: 'nowrap',
    transition: transition(['background-color', 'border-color'], motion.duration.Normal),

    '@media': {
      '(hover: hover)': {
        selectors: { '&:hover': { backgroundColor: color.SurfaceVariant.ContainerHover } },
      },
    },
    selectors: {
      '&:focus-visible': {
        outline: `2px solid ${color.Primary.Main}`,
        outlineOffset: '1px',
      },
    },
  },
]);

export const SortButtonActive = style({
  backgroundColor: color.Primary.Container,
  borderColor: color.Primary.ContainerLine,
  color: color.Primary.OnContainer,

  '@media': {
    '(hover: hover)': {
      selectors: { '&:hover': { backgroundColor: color.Primary.ContainerHover } },
    },
  },
});

export const PauseButtonActive = style({
  backgroundColor: color.Warning.Container, // the order holds still while locked
  borderColor: color.Warning.ContainerLine,
  color: color.Warning.OnContainer,
  opacity: '1',

  '@media': {
    '(hover: hover)': {
      selectors: { '&:hover': { backgroundColor: color.Warning.ContainerHover } },
    },
  },
});

// ─── Shared filter dropdown ────────────────────────────────────────────────────────

export const FilterContainer = style({
  position: 'relative',
  display: 'inline-flex',
  flexShrink: 0,
});

export const FilterButtonBase = style({
  display: 'inline-flex',
  columnGap: config.space.S100,
  placeItems: 'center',
  height: TOGGLE_SIZE,
  paddingInlineStart: config.space.S200,
  paddingInlineEnd: config.space.S200,
  boxSizing: 'border-box',
  borderRadius: config.radii.R400,
  border: `${config.borderWidth.B300} solid ${color.SurfaceVariant.ContainerLine}`, // matches the toggles
  backgroundColor: color.SurfaceVariant.Container,
  color: color.SurfaceVariant.OnContainer,
  cursor: 'pointer',
  whiteSpace: 'nowrap',
  font: 'inherit',
  transition: transition(['background-color', 'border-color'], motion.duration.Normal),
  '@media': {
    '(hover: hover)': {
      selectors: { '&:hover': { backgroundColor: color.SurfaceVariant.ContainerHover } },
    },
  },
  selectors: {
    '&:focus-visible': {
      outline: `2px solid ${color.Primary.Main}`,
      outlineOffset: '1px',
    },
  },
});

export const FilterButton = style([
  FilterButtonBase,
  touchTarget(TOOLBAR_INLINE_REACH, '', { blockReach: TOOLBAR_BLOCK_REACH }),
]);

export const FilterDropdown = style({
  position: 'absolute',
  top: `calc(${TOGGLE_SIZE} + ${config.space.S100})`,
  insetInlineStart: 0,
  zIndex: 200,
  minWidth: toRem(180),
  selectors: { '&&&': { backgroundColor: color.SurfaceVariant.Container } }, // the bar's blur ends at its edge
  padding: config.space.S100, // the options keep clear of the rounded edge
  borderRadius: config.radii.R400,
});

export const BoundedPopover = style({
  minWidth: 0,
  maxInlineSize: '100cqi',
  maxBlockSize: '60dvb',
  overflowY: 'auto',
  boxSizing: 'border-box',
});

export const InfoButton = style([
  touchTarget('0px', '', { blockReach: toRem(6) }),
  touchTarget(toRem(6), '[aria-expanded="false"]', { blockReach: toRem(6) }),
  {
    display: 'inline-grid',
    placeItems: 'center',
    boxSizing: 'border-box',
    width: TOGGLE_SIZE,
    height: TOGGLE_SIZE,
    minWidth: TOGGLE_SIZE,
    border: 'none',
    borderRadius: config.radii.R400,
    background: 'none',
    color: color.SurfaceVariant.OnContainer,
    cursor: 'pointer',
    padding: 0,
    font: 'inherit',
    transition: transition(['background-color'], motion.duration.Normal),
    '@media': {
      '(hover: hover)': {
        selectors: { '&:hover': { backgroundColor: color.SurfaceVariant.ContainerHover } },
      },
    },
    selectors: {
      '&:focus-visible': {
        outline: `2px solid ${color.Primary.Main}`,
        outlineOffset: '1px',
      },
    },
  },
]);

// After InfoButton, whose background and color it overrides.
export const SearchButtonFiltering = style({
  backgroundColor: color.Primary.Container,
  color: color.Primary.OnContainer,

  '@media': {
    '(hover: hover)': {
      selectors: { '&:hover': { backgroundColor: color.Primary.ContainerHover } },
    },
  },
});

export const InfoPopover = style({
  inlineSize: toRem(220),
  display: 'grid',
  padding: config.space.S300,
  overflowWrap: 'anywhere',
});

export const InfoStatRow = style({
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'space-between',
  padding: `${toRem(2)} 0`,
});

export const InfoSectionDivider = style({
  height: config.borderWidth.B300,
  backgroundColor: color.SurfaceVariant.ContainerLine,
  margin: `${config.space.S200} 0`,
});

// ─── Search bar ─────────────────────────────────────────────────────────────

export const SearchContainer = style({
  display: 'inline-flex',
  placeItems: 'center',
  flexShrink: 0,
});

export const SearchInput = style({
  position: 'relative',
  border: 'none',
  background: 'none',
  color: color.SurfaceVariant.OnContainer, // only the underline marks the field
  font: 'inherit',
  fontSize: toRem(13),
  outline: 'none',
  width: toRem(140),
  maxWidth: toRem(200),
  padding: `0 ${config.space.S200}`,
  height: TOGGLE_SIZE,
  borderBottom: `${config.borderWidth.B300} solid ${color.SurfaceVariant.ContainerLine}`,
  selectors: {
    '&::placeholder': {
      color: color.SurfaceVariant.OnContainer,
      opacity: '0.5',
    },
    '&:focus': {
      borderBottomColor: color.Primary.Main,
    },
  },
});

// ─── Empty state ────────────────────────────────────────────────────────────

export const EmptyState = style({
  display: 'flex',
  flexWrap: 'wrap',
  columnGap: config.space.S200,
  placeItems: 'center',
  padding: `${config.space.S400} ${config.space.S200}`,
  color: color.SurfaceVariant.OnContainer,
});

export const ResetLink = style({
  color: color.SurfaceVariant.OnContainer,
  textDecoration: 'underline',
  textUnderlineOffset: toRem(2),
  cursor: 'pointer',
  background: 'none',
  border: 'none',
  padding: 0,
  font: 'inherit',
  selectors: {
    '&:focus-visible': {
      outline: `2px solid ${color.Primary.Main}`,
      outlineOffset: '1px',
    },
  },
});
