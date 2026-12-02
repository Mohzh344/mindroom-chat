import { globalStyle, style } from '@vanilla-extract/css';

export const ImagePlaceholder = style({});
// Spans need a box, but an image class may deliberately use display: block.
globalStyle(`:where(.${ImagePlaceholder})`, { display: 'inline-block' });
