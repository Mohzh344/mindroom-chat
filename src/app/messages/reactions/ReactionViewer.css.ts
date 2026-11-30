import { globalStyle, style } from '@vanilla-extract/css';
import { DefaultReset, color, config, toRem } from 'folds';

export const Tabs = style({
  display: 'flex',
  flexShrink: 0,
  gap: config.space.S200,
  padding: `${config.space.S200} ${config.space.S400}`,
  overflowX: 'auto',
  overscrollBehaviorX: 'contain',
  scrollbarWidth: 'none',
  borderBlockEnd: `${config.borderWidth.B300} solid ${color.Surface.ContainerLine}`,
});
globalStyle(`${Tabs}::-webkit-scrollbar`, { display: 'none' });

export const Pill = style([
  DefaultReset,
  {
    display: 'inline-flex',
    flexShrink: 0,
    alignItems: 'center',
    gap: config.space.S100,
    minBlockSize: toRem(36),
    paddingInline: config.space.S200,
    font: 'inherit',
    border: `${config.borderWidth.B300} solid ${color.SurfaceVariant.ContainerLine}`,
    borderRadius: config.radii.Pill,
    backgroundColor: color.SurfaceVariant.Container,
    color: color.SurfaceVariant.OnContainer,
    cursor: 'pointer',
    selectors: {
      '&[aria-selected=true]': {
        borderColor: color.Primary.Main,
        backgroundColor: color.Primary.Container,
        color: color.Primary.OnContainer,
        fontWeight: config.fontWeight.W600,
        boxShadow: `inset 0 -2px 0 ${color.Primary.Main}`,
      },
      '&:focus-visible': { outline: `2px solid ${color.Primary.Main}`, outlineOffset: 2 },
    },
    '@media': {
      '(forced-colors: active)': {
        selectors: {
          '&[aria-selected=true]': {
            borderColor: 'Highlight',
            borderBlockEndWidth: config.borderWidth.B500,
            boxShadow: 'none',
          },
          '&:focus-visible': { outlineColor: 'Highlight' },
        },
      },
    },
  },
]);

export const SenderList = style({ maxBlockSize: 'min(55svh, 24rem)' });
