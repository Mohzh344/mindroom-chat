import { globalStyle, style } from '@vanilla-extract/css';
import { color, config } from 'folds';

// Match MenuGroup's spacing, but let each plugin row render independently. The divider belongs
// to the first rendered row, so a group with no visible pages leaves nothing behind.
export const HiddenPageRow = style({
  display: 'flex',
  flexDirection: 'column',
  paddingInline: config.space.S100,
  paddingBlockEnd: config.space.S100,
});

globalStyle(`.${HiddenPageRow}:not(.${HiddenPageRow} + .${HiddenPageRow})`, {
  borderBlockStart: `${config.borderWidth.B300} solid ${color.Surface.ContainerLine}`,
  paddingBlockStart: config.space.S100,
});
