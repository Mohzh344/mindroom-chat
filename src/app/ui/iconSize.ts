import { toRem } from 'folds';

/** `size` px at 100 % Page Zoom, drawn in rem so the icon scales with the root font size. */
export const iconSizeStyle = (size: number) => ({ width: toRem(size), height: toRem(size) });
