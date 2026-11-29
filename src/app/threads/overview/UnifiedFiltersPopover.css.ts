import { style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';
import * as segmented from '../../ui/styles/Segmented.css';
import { Clear, Search } from './ThreadFilterDropdown.css';

// The panel's controls sit close together. Size the boxes rather than expanding their hit layers.
const touchBlockSize = style({ '@media': { '(pointer: coarse)': { minBlockSize: '44px' } } });
const touchControl = style([
  touchBlockSize,
  { '@media': { '(pointer: coarse)': { minInlineSize: '44px' } } },
]);

export const Popover = style({ inlineSize: toRem(424), display: 'grid', gap: config.space.S100 });
export const Body = style({
  display: 'grid',
  gap: config.space.S100,
  gridTemplateColumns: 'minmax(0, 2fr) minmax(0, 3fr)',
  '@container': { '(max-width: 27rem)': { gridTemplateColumns: 'minmax(0, 1fr)' } },
});
export const Tabs = style({
  display: 'flex',
  flexWrap: 'wrap',
  gap: config.space.S100,
  flexDirection: 'column',
  alignContent: 'stretch',
  '@container': { '(max-width: 27rem)': { flexDirection: 'row', alignContent: 'start' } },
});
export const Tab = style([
  Clear,
  touchControl,
  {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: config.space.S100,
    color: color.SurfaceVariant.OnContainer,
    textAlign: 'start',
    overflowWrap: 'anywhere',
    selectors: {
      '&[aria-selected="true"]': {
        backgroundColor: color.Primary.Container,
        color: color.Primary.OnContainer,
      },
    },
  },
]);
export const Badge = style({
  paddingInline: config.space.S100,
  borderRadius: config.radii.Pill,
  fontVariantNumeric: 'tabular-nums',
  fontSize: toRem(12),
  color: color.Primary.OnContainer,
  backgroundColor: color.Primary.Container,
  border: `${config.borderWidth.B300} solid ${color.Primary.ContainerLine}`,
  selectors: {
    [`${Tab}[aria-selected="true"] &`]: {
      color: color.Primary.OnMain,
      backgroundColor: color.Primary.Main,
      borderColor: color.Primary.Main,
    },
  },
});
export const Panel = style({ minInlineSize: 0 });
export const Visibility = style({ display: 'grid', gap: config.space.S100 });
export const OrNotice = style({ display: 'grid', justifyItems: 'start', gap: config.space.S100 });
export const VisibilityRow = style({
  display: 'flex',
  flexWrap: 'wrap',
  alignItems: 'center',
  justifyContent: 'space-between',
  gap: config.space.S100,
});
export const Segments = style([segmented.Segments, { flexShrink: 1, minInlineSize: 0 }]);
export const Segment = style([
  segmented.Segment,
  {
    paddingInline: config.space.S100,
    overflowWrap: 'anywhere',
    selectors: { '&:disabled': { opacity: 0.6, cursor: 'default' } },
  },
]);

export const SavedViewInput = style([Search, touchBlockSize, { flex: 1, minInlineSize: 0 }]);
export const SavedViewAction = style([touchControl, { flexShrink: 0 }]);
export const SavedViewApply = style([
  Clear,
  touchBlockSize,
  {
    display: 'flex',
    alignItems: 'center',
    gap: config.space.S100,
    flex: 1,
    minInlineSize: 0,
    textAlign: 'start',
    selectors: {
      '&[aria-pressed="true"]': {
        backgroundColor: color.Primary.Container,
        color: color.Primary.OnContainer,
      },
    },
  },
]);
