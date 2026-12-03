import { globalStyle, style, type GlobalStyleRule } from '@vanilla-extract/css';
import { color } from 'folds';

// Keep the inset override and click targets in the lazy stylesheet with the signed-in controls.
globalStyle(
  "html[data-shell='desktop'][data-custom-titlebar][data-fullscreen]:has(#root [data-titlebar-controls])",
  { vars: { '--app-inset-top': '36px' } }
);
globalStyle('#root [data-titlebar-controls], #root [data-titlebar-controls] *', {
  WebkitAppRegion: 'no-drag',
} as unknown as GlobalStyleRule);

export const Controls = style({
  position: 'fixed',
  top: 0,
  // eslint-disable-next-line no-restricted-syntax -- native traffic lights are always at the physical left
  left: 'var(--app-titlebar-controls-left, 78px)',
  height: 'var(--app-inset-top, 36px)',
  display: 'flex',
  alignItems: 'center',
  gap: 4,
  zIndex: 1,
  selectors: {
    'html[data-fullscreen] &': {
      // eslint-disable-next-line no-restricted-syntax -- keep the macOS toolbar at the physical left
      left: 12,
    },
  },
});

export const Button = style({
  display: 'grid',
  placeItems: 'center',
  width: 26,
  height: 26,
  padding: 0,
  border: 0,
  borderRadius: 7,
  color: color.Background.OnContainer,
  cursor: 'pointer',
  selectors: {
    '&:enabled:hover': { backgroundColor: color.Background.ContainerHover },
    '&:enabled:active': { backgroundColor: color.Background.ContainerActive },
    '&:focus-visible': { outline: `2px solid ${color.Primary.Main}`, outlineOffset: -2 },
    '&:disabled': { opacity: 0.32, cursor: 'default' },
  },
});
