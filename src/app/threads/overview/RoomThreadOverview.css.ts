import { createVar, fallbackVar, globalStyle, style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';
import { menuSurface } from '../../ui/glass/Surface.css';
import { motion } from '../../ui/styles/Motion.css';
import { transition } from '../../ui/styles/transition';
import {
  glassFloating,
  glassOverFadingBackdrop,
  glassScrollPanel,
  glassSurface,
} from '../../ui/styles/Glass.css';
import { touchTarget } from '../../ui/styles/touchTarget';

const PHONE_BAR = '(max-width: 26rem)';

export const Overview = style([
  glassSurface({ level: 'panel', variant: 'SurfaceVariant' }),
  glassFloating,
  glassOverFadingBackdrop,
  glassScrollPanel,
  {
    margin: `${config.space.S200} ${config.space.S300}`,
    // Leave room for the quick toggles and split Clear without shrinking their touch targets.
    '@media': {
      [PHONE_BAR]: { marginInline: config.space.S100, paddingInline: config.space.S100 },
    },
    position: 'relative',
    minWidth: 0,
    borderRadius: config.radii.R500,
    padding: config.space.S200,
    border: `${config.borderWidth.B300} solid ${color.SurfaceVariant.ContainerLine}`, // room-light.png: a line outside the glass rim
  },
]);

/** At this toolbar width, layout options and toggles fold to their icons. */
export const NARROW_BAR = '(max-width: 40rem)';
export const TIGHT_BAR = '(max-width: 36rem)';
// Fold quick filters and cleanup copy when the desktop members drawer crowds the toolbar.
const COMPACT_LABEL_BAR = '(max-width: 50rem)';
const toolbarGap = createVar();
const toolbarControlSize = createVar();
export const TOOLBAR_CONTROL_SIZE = fallbackVar(toolbarControlSize, toRem(32));
export const SPLIT_CONTROL_SIZE = `calc(${TOOLBAR_CONTROL_SIZE} - 2 * ${config.borderWidth.B300})`;

export const ToolbarHeader = style({
  display: 'flex',
  // Wrap controls into recognizable rows when the room is narrow.
  flexWrap: 'wrap',
  containerType: 'inline-size',
  position: 'relative',
  // iOS 17 WebKit isolates this inline-size container. Keep its popovers above
  // the glassSurface specular rim (z-index: 2 in Glass.css.ts).
  zIndex: 3,
  placeItems: 'center start',
  vars: { [toolbarGap]: config.space.S200 },
  columnGap: toolbarGap,
  rowGap: config.space.S100,
  '@media': {
    [PHONE_BAR]: { vars: { [toolbarGap]: toRem(2) } },
    '(pointer: coarse)': { rowGap: config.space.S300 },
  },
});

// The container query applies to the toolbar's children, not the toolbar itself.
globalStyle(`${ToolbarHeader} > *`, {
  '@container': { [TIGHT_BAR]: { vars: { [toolbarControlSize]: toRem(28) } } },
});

export const ToolbarWithCleanup = style({});
export const BarToggleLabel = style({
  '@container': {
    [NARROW_BAR]: { display: 'none' },
    [COMPACT_LABEL_BAR]: {
      selectors: { [`${ToolbarWithCleanup} &`]: { display: 'none' } },
    },
  },
});

export const TightTriggerLabel = style({
  display: 'contents',
  '@container': { [TIGHT_BAR]: { display: 'none' } },
});
export const TightTriggerIcon = style({
  display: 'none',
  '@container': { [TIGHT_BAR]: { display: 'inline-flex' } },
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

const TOOLBAR_HALF_GAP = `calc(${fallbackVar(toolbarGap, config.space.S200)} / 2)`;
// The hit layer starts at the padding box: allow half the gap plus the button's border.
const TOOLBAR_INLINE_REACH = `calc(${TOOLBAR_HALF_GAP} + ${config.borderWidth.B300})`;
// The touch layer clamps to 44px, using 6px beyond a 32px control or 8px beyond a 28px one.
const TOOLBAR_BLOCK_REACH = `calc(${toRem(8)} + ${config.borderWidth.B300})`;

// Extend the controls’ hit areas into the gaps between them.
export const ToggleButton = style([
  touchTarget(TOOLBAR_INLINE_REACH, '', { blockReach: TOOLBAR_BLOCK_REACH, layer: '::before' }),
  {
    position: 'relative',
    display: 'inline-grid',
    placeItems: 'center',
    width: TOOLBAR_CONTROL_SIZE,
    height: TOOLBAR_CONTROL_SIZE,
    minWidth: TOOLBAR_CONTROL_SIZE,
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
    height: TOOLBAR_CONTROL_SIZE,
    minWidth: TOOLBAR_CONTROL_SIZE,
    paddingInline: config.space.S200,
    boxSizing: 'border-box',
    borderRadius: config.radii.R400,
    border: `${config.borderWidth.B300} solid ${color.SurfaceVariant.ContainerLine}`, // matches the toggles
    backgroundColor: color.SurfaceVariant.Container,
    color: color.SurfaceVariant.OnContainer,
    cursor: 'pointer',
    whiteSpace: 'nowrap',
    transition: transition(['background-color', 'border-color'], motion.duration.Normal),

    '@container': {
      [TIGHT_BAR]: { paddingInline: config.space.S100, justifyContent: 'center' },
    },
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

export const CleanUpLabel = style({
  '@container': { [COMPACT_LABEL_BAR]: { display: 'none' } },
});

// A toolbar chip whose check carries the accent: an offer, not a filter that is on.
export const CleanUpButton = style({ fontVariantNumeric: 'tabular-nums' });
// PHONE_BAR sizes outer spacing by viewport and hides this control by container; ThreadInfoPopover keeps cleanup reachable regardless of sort or filters.
export const CompactCleanUpButton = style({
  '@container': { [PHONE_BAR]: { display: 'none' } },
});
export const CleanUpIcon = style({ color: color.Primary.Main });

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
  height: TOOLBAR_CONTROL_SIZE,
  paddingInline: config.space.S200,
  boxSizing: 'border-box',
  borderRadius: config.radii.R400,
  border: `${config.borderWidth.B300} solid ${color.SurfaceVariant.ContainerLine}`, // matches the toggles
  backgroundColor: color.SurfaceVariant.Container,
  color: color.SurfaceVariant.OnContainer,
  cursor: 'pointer',
  whiteSpace: 'nowrap',
  font: 'inherit',
  transition: transition(['background-color', 'border-color'], motion.duration.Normal),
  '@container': {
    [TIGHT_BAR]: {
      selectors: {
        '&:is([data-thread-count], [data-time-filter-button])': {
          paddingInline: config.space.S100,
        },
        '&[data-time-filter-button]': { minWidth: TOOLBAR_CONTROL_SIZE, justifyContent: 'center' },
      },
    },
  },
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

export const SplitFilterContainer = style({
  borderRadius: config.radii.R400,
  border: `${config.borderWidth.B300} solid ${color.Primary.ContainerLine}`,
  backgroundColor: color.Primary.Container,
  color: color.Primary.OnContainer,
  flex: '0 1 auto',
});

export const SplitFilterShrink = style({
  // Only the saved-view name can truncate; reserve room for the whole counted pill.
  flex: `1 1 ${toRem(68)}`,
  minInlineSize: 0,
  maxInlineSize: 'max-content',
});

export const SplitFilterButton = style([
  FilterButtonBase,
  touchTarget('0px', '', { blockReach: TOOLBAR_BLOCK_REACH }),
  {
    height: SPLIT_CONTROL_SIZE,
    border: 'none',
    borderStartEndRadius: 0,
    borderEndEndRadius: 0,
    backgroundColor: 'transparent',
    color: 'inherit',
    minInlineSize: 0,
    overflow: 'hidden',
    '@container': { [TIGHT_BAR]: { paddingInline: config.space.S100 } },
    '@media': {
      // Clip horizontally without losing the extended vertical touch target.
      '(pointer: coarse)': { overflowX: 'clip', overflowY: 'visible' },
      '(hover: hover)': {
        selectors: { '&&:hover': { backgroundColor: color.Primary.ContainerHover } },
      },
    },
    selectors: { '&&:focus-visible': { outlineOffset: '-2px' } },
  },
]);

export const FilterDropdown = style([
  menuSurface,
  {
    position: 'absolute',
    top: `calc(100% + ${config.space.S300})`,
    insetInlineStart: 0,
    zIndex: 200,
    minWidth: toRem(180),
    padding: config.space.S100, // the options keep clear of the rounded edge
  },
]);

export const BoundedPopover = style({
  minWidth: 0,
  maxInlineSize: '100cqi',
  maxBlockSize: '60dvb',
  overflowY: 'auto',
  boxSizing: 'border-box',
});

export const InfoButton = style([
  touchTarget('0px', '', { blockReach: toRem(8) }),
  touchTarget(toRem(6), '[aria-expanded="false"]', { blockReach: toRem(8) }),
  {
    display: 'inline-grid',
    placeItems: 'center',
    boxSizing: 'border-box',
    width: TOOLBAR_CONTROL_SIZE,
    height: TOOLBAR_CONTROL_SIZE,
    minWidth: TOOLBAR_CONTROL_SIZE,
    border: 'none',
    borderRadius: config.radii.R400,
    background: 'none',
    color: color.SurfaceVariant.OnContainer,
    cursor: 'pointer',
    padding: 0,
    font: 'inherit',
    transition: transition(['background-color'], motion.duration.Normal),
    '@container': {
      [TIGHT_BAR]: {
        selectors: {
          '&&[aria-expanded="false"]::after': { insetInline: `calc(-1 * ${TOOLBAR_HALF_GAP})` },
        },
        // Reserve the trailing hit area even when a saved-view pill fills the row.
        '@media': {
          '(pointer: coarse)': {
            selectors: { '&[aria-expanded="false"]': { marginInlineEnd: TOOLBAR_HALF_GAP } },
          },
        },
      },
    },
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

export const InfoCleanupAction = style([
  InfoStatRow,
  {
    inlineSize: '100%',
    gap: config.space.S100,
    padding: config.space.S100,
    border: 0,
    borderRadius: config.radii.R300,
    backgroundColor: 'transparent',
    color: 'inherit',
    textAlign: 'start',
    cursor: 'pointer',
    '@media': {
      '(hover: hover)': {
        selectors: { '&:hover': { backgroundColor: color.SurfaceVariant.ContainerHover } },
      },
    },
    selectors: {
      '&:focus-visible': { outline: `2px solid ${color.Primary.Main}`, outlineOffset: '-2px' },
    },
  },
]);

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
  height: TOOLBAR_CONTROL_SIZE,
  borderBottom: `${config.borderWidth.B300} solid ${color.SurfaceVariant.ContainerLine}`,
  boxSizing: 'border-box',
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
