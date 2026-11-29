import { style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';
import { touchTarget } from '../../ui/styles/touchTarget';
import { FilterButtonBase, NARROW_BAR } from './RoomThreadOverview.css';

const inset = toRem(2);
const radius = `calc(${config.radii.R400} - ${inset} - ${config.borderWidth.B300})`;

const optionBlockReach = `calc(${toRem(6)} + ${inset} + 2 * ${config.borderWidth.B300})`;

export const Track = style({
  position: 'relative',
  isolation: 'isolate',
  display: 'flex',
  flexShrink: 0,
  boxSizing: 'border-box',
  height: toRem(32),
  padding: inset,
  border: `${config.borderWidth.B300} solid ${color.SurfaceVariant.ContainerLine}`,
  borderRadius: config.radii.R400,
  backgroundColor: color.SurfaceVariant.Container,
});

export const Pill = style({
  position: 'absolute',
  insetBlock: inset,
  // eslint-disable-next-line no-restricted-syntax -- useSlidingPill follows the physical offsetLeft in both directions.
  left: 0,
  boxSizing: 'border-box',
  pointerEvents: 'none',
  borderRadius: radius,
  border: `${config.borderWidth.B300} solid ${color.Primary.ContainerLine}`,
  backgroundColor: color.Primary.Container,
});

export const Option = style([
  FilterButtonBase,
  touchTarget('0px', '', { blockReach: optionBlockReach }),
  {
    position: 'relative',
    height: '100%',
    borderRadius: radius,
    borderColor: 'transparent',
    backgroundColor: 'transparent',
    selectors: {
      '&[aria-pressed="true"], &[aria-pressed="true"]:hover': {
        backgroundColor: 'transparent',
        color: color.Primary.OnContainer,
      },
      '&:focus-visible': { outlineOffset: '-2px' },
    },
  },
]);
export const Glyph = style({ display: 'flex' });
export const Label = style({ '@container': { [NARROW_BAR]: { display: 'none' } } });
