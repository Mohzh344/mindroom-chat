import { style } from '@vanilla-extract/css';
import { recipe } from '@vanilla-extract/recipes';
import { DefaultReset, color, config } from 'folds';

const FADE_Z_INDEX = 1;

export const UrlPreviewHolderTrack = style({});
export const UrlPreviewHolderRoot = style({
  position: 'relative',
  maxInlineSize: '100%',
  selectors: { [`&:has(${UrlPreviewHolderTrack}:not(:empty))`]: { marginTop: config.space.S200 } },
});

// Override the page-wide scrollbar-width; folds' size="0" handles older WebKit.
export const UrlPreviewHolderScroll = style({ scrollbarWidth: 'none' });

/** Fades the cards into the background at an edge that has more cards beyond it. */
export const UrlPreviewHolderGradient = recipe({
  base: [
    DefaultReset,
    {
      position: 'absolute',
      top: 0,
      bottom: 0,
      width: config.space.S600,
      zIndex: FADE_Z_INDEX,
      pointerEvents: 'none',
    },
  ],
  variants: {
    position: {
      Left: {
        insetInlineStart: 0,
        background: `linear-gradient(to right, ${color.Surface.Container}, transparent)`,
      },
      Right: {
        insetInlineEnd: 0,
        background: `linear-gradient(to left, ${color.Surface.Container}, transparent)`,
      },
    },
  },
});

/** The arrow button over an edge, centered vertically on the cards and above the fade. */
export const UrlPreviewHolderBtn = recipe({
  base: [
    DefaultReset,
    {
      position: 'absolute',
      insetBlockStart: '50%',
      translate: '0 -50%',
      zIndex: FADE_Z_INDEX + 1,
    },
  ],
  variants: {
    position: {
      Left: { insetInlineStart: config.space.S100 },
      Right: { insetInlineEnd: config.space.S100 },
    },
  },
});

const mediaLayout = {
  position: 'relative',
  isolation: 'isolate',
  alignSelf: 'start',
  overflow: 'hidden',
  inlineSize: '100%',
  minInlineSize: 0,
  minBlockSize: 0,
  background: color.Surface.ContainerActive,
  color: color.Surface.OnContainer,
} as const;
export const Media = style({ ...mediaLayout, aspectRatio: '16 / 9' });
export const Tile = style({ ...mediaLayout, alignSelf: 'stretch' });
export const Square = style({
  ...mediaLayout,
  alignSelf: 'stretch',
  flex: 'none',
  width: '6rem',
  minHeight: '6rem',
});
export const Single = style({ maxHeight: '20rem', borderRadius: config.radii.R300 });
export const Grid = recipe({
  base: {
    display: 'grid',
    inlineSize: '100%',
    gridTemplateColumns: 'repeat(2, minmax(0, 1fr))',
    gap: config.space.S100,
    overflow: 'hidden',
    borderRadius: config.radii.R300,
    selectors: { '&:empty': { display: 'none' } },
  },
  variants: {
    count: {
      2: { aspectRatio: '16 / 6', gridTemplateRows: 'minmax(0, 1fr)' },
      3: {
        aspectRatio: '16 / 10',
        gridTemplateRows: 'repeat(2, minmax(0, 1fr))',
      },
      4: { aspectRatio: '16 / 10', gridTemplateRows: 'repeat(2, minmax(0, 1fr))' },
    },
  },
});
export const TallTile = style({ gridRow: 'span 2' });
export const Picture = style({
  position: 'absolute',
  inset: 0,
  display: 'block',
  width: '100%',
  height: '100%',
  objectFit: 'cover',
});
export const Player = style([Picture, { border: 0, objectFit: 'contain' }]);
export const Zoom = style([
  DefaultReset,
  Picture,
  {
    cursor: 'zoom-in',
    background: 'none',
    border: 0,
    selectors: {
      '&:focus-visible': { outline: `2px solid ${color.Primary.Main}`, outlineOffset: '-2px' },
    },
  },
]);
export const PlayBadge = style({
  position: 'absolute',
  insetBlockEnd: config.space.S200,
  insetInlineStart: config.space.S200,
  padding: `${config.space.S100} ${config.space.S200}`,
  borderRadius: config.radii.R300,
  background: color.Surface.Container,
  color: color.Surface.OnContainer,
  pointerEvents: 'none',
});
export const PlayControl = style({
  position: 'absolute',
  insetBlockStart: '50%',
  insetInline: 0,
  marginInline: 'auto',
  translate: '0 -50%',
});
export const PlayButton = style([PlayControl, { inlineSize: 'fit-content', aspectRatio: '1' }]);
