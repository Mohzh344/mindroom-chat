import { style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';
import { menuItemRadius } from '../../ui/glass/Surface.css';
import { Clear } from './ThreadFilterDropdown.css';

export const Popover = style({ inlineSize: toRem(240) });
export const Options = style({ display: 'grid', gap: config.space.S100, minInlineSize: 0 });
export const Preset = style([
  Clear,
  {
    textAlign: 'start',
    color: color.SurfaceVariant.OnContainer,
    selectors: {
      '&&': { borderRadius: menuItemRadius },
      '&[aria-pressed="true"]': {
        backgroundColor: color.Primary.Container,
        color: color.Primary.OnContainer,
      },
    },
  },
]);
export const Custom = style({
  display: 'grid',
  gridTemplateColumns: 'minmax(0, 1fr) auto',
  alignItems: 'end',
  columnGap: config.space.S100,
  padding: config.space.S100,
  borderBlockStart: `${config.borderWidth.B300} solid ${color.SurfaceVariant.ContainerLine}`,
  fontSize: toRem(13),
});
