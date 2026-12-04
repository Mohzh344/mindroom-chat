import { style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';
import { touchTarget } from '../../ui/styles/touchTarget';
import {
  FilterButtonBase,
  NARROW_BAR,
  TIGHT_BAR,
  TOOLBAR_CONTROL_SIZE,
} from './RoomThreadOverview.css';

export const Track = style({
  position: 'relative',
  isolation: 'isolate',
  display: 'flex',
  flexShrink: 0,
  boxSizing: 'border-box',
  height: TOOLBAR_CONTROL_SIZE,
  // Draw the rim inside the track without shrinking or shifting the measured segments.
  boxShadow: `inset 0 0 0 ${config.borderWidth.B300} ${color.SurfaceVariant.ContainerLine}`,
  borderRadius: config.radii.R400,
  backgroundColor: color.SurfaceVariant.Container,
});

export const Pill = style({
  position: 'absolute',
  insetBlock: 0,
  // eslint-disable-next-line no-restricted-syntax -- useSlidingPill follows the physical offsetLeft in both directions.
  left: 0,
  boxSizing: 'border-box',
  pointerEvents: 'none',
  borderRadius: config.radii.R400,
  // Surface steps alone can be nearly identical; give the selected segment a neutral edge.
  border: `${config.borderWidth.B300} solid color-mix(in srgb, ${color.SurfaceVariant.OnContainer} 67%, ${color.Surface.Container})`,
  backgroundColor: color.Surface.Container,
});

export const Option = style([
  FilterButtonBase,
  touchTarget('0px', '', { blockReach: `calc(${toRem(8)} + ${config.borderWidth.B300})` }),
  {
    position: 'relative',
    borderRadius: config.radii.R400,
    borderColor: 'transparent',
    backgroundColor: 'transparent',
    '@container': {
      [TIGHT_BAR]: { minWidth: TOOLBAR_CONTROL_SIZE, paddingInline: 0, justifyContent: 'center' },
    },
    selectors: {
      '&[aria-pressed="true"], &[aria-pressed="true"]:hover': {
        backgroundColor: 'transparent',
        color: color.Surface.OnContainer,
      },
      '&:focus-visible': { outlineOffset: '-2px' },
    },
  },
]);
export const Glyph = style({ display: 'flex' });
export const Label = style({ '@container': { [NARROW_BAR]: { display: 'none' } } });
