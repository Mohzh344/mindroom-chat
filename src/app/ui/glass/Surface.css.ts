import { createVar, fallbackVar, style } from '@vanilla-extract/css';
import { config, toRem } from 'folds';

export const menuRadius = toRem(14);
// Concentric with the surface at the S100 (4px) row inset.
export const menuItemRadius = toRem(10);
const menuRowRadius = createVar();

export const menuSurface = style({
  selectors: {
    '&&': { borderRadius: menuRadius, vars: { [menuRowRadius]: menuItemRadius } },
  },
});

// Only rows opt into the menu radius; controls inside them keep their normal corners.
export const menuItemSurface = style({
  selectors: {
    '&&': { borderRadius: fallbackVar(menuRowRadius, config.radii.R300) },
  },
});

// Preview cards reuse Menu for its material and interaction, but keep their non-menu corners.
export const floatingCardSurface = style({
  selectors: {
    '&&&': { borderRadius: config.radii.R400, vars: { [menuRowRadius]: config.radii.R300 } },
  },
});

// Keep icon buttons at their intrinsic size beside truncating text in flex rows.
export const iconButtonSurface = style({ selectors: { ':where(&)': { flexShrink: 0 } } });

export const inheritSurface = style({
  selectors: {
    '&&': {
      backgroundColor: 'transparent',
      backgroundImage: 'none',
      boxShadow: 'none',
      backdropFilter: 'none',
      WebkitBackdropFilter: 'none',
    },
  },
});
