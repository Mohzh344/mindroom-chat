import { style } from '@vanilla-extract/css';
import { recipe } from '@vanilla-extract/recipes';
import { DefaultReset, color, config } from 'folds';
import { glassOutline, glassSurface } from '../../ui/styles/Glass.css';

export const Card = style([
  DefaultReset,
  glassSurface({ level: 'panel', variant: 'SurfaceVariant' }),
  glassOutline,
  {
    width: '28rem',
    maxWidth: '100%',
    minHeight: '6rem',
    overflow: 'hidden',
    alignItems: 'stretch',
    borderRadius: config.radii.R400,
    color: color.SurfaceVariant.OnContainer,
  },
]);
export const Rich = style({ width: '100%', maxWidth: '30rem', flexDirection: 'column' });
export const Body = style({
  minInlineSize: 0,
  // A rich card stacks this body vertically; its media keeps its intrinsic height.
  flex: '1 1 auto',
  padding: `${config.space.S200} ${config.space.S300}`,
});
export const Clamp = recipe({
  base: {
    overflow: 'hidden',
    overflowWrap: 'anywhere',
    display: '-webkit-box',
    WebkitBoxOrient: 'vertical',
  },
  variants: {
    lines: {
      2: { WebkitLineClamp: 2 },
      3: { WebkitLineClamp: 3 },
      4: { WebkitLineClamp: 4 },
      8: { WebkitLineClamp: 8 },
    },
  },
});
export const Link = style({
  color: 'inherit',
  textDecoration: 'none',
  selectors: {
    '&:hover': { textDecoration: 'underline' },
    '&:focus-visible': { textDecoration: 'underline' },
  },
});
export const Title = style({ fontWeight: config.fontWeight.W600 });
export const Destination = style({ minInlineSize: 0, overflowWrap: 'anywhere' });
export const Publisher = style({
  display: 'inline-block',
  maxInlineSize: '100%',
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
  verticalAlign: 'bottom',
});
export const PostText = style({ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' });
export const Avatar = style({
  flex: 'none',
  position: 'relative',
  display: 'grid',
  placeItems: 'center',
  width: '2rem',
  height: '2rem',
  overflow: 'hidden',
  borderRadius: config.radii.Pill,
  background: color.Secondary.Container,
  color: color.Secondary.OnContainer,
});
export const SmallAvatar = style({ width: '1.5rem', height: '1.5rem' });
export const Badge = style({
  flex: 'none',
  borderRadius: config.radii.Pill,
  background: color.Secondary.Container,
  color: color.Secondary.OnContainer,
  padding: `${config.space.S100} ${config.space.S200}`,
});
export const Quote = style({
  minInlineSize: 0,
  border: `1px solid ${color.SurfaceVariant.ContainerLine}`,
  borderRadius: config.radii.R300,
  background: color.SurfaceVariant.ContainerHover,
  padding: config.space.S200,
});
export const QuoteThumb = style({
  alignSelf: 'start',
  width: '3rem',
  height: '3rem',
  position: 'relative',
  flexShrink: 0,
  overflow: 'hidden',
  borderRadius: config.radii.R300,
});
