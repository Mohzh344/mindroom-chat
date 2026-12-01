import { style } from '@vanilla-extract/css';
import { config, toRem } from 'folds';
import { floatingCardSurface } from '../../ui/glass/Surface.css';

export const HoverCard = style([
  floatingCardSurface,
  {
    maxWidth: toRem(320),
    padding: config.space.S300,
    selectors: {
      '&:not(:has([data-thread-detail]:not(:empty)))': { display: 'none' },
    },
  },
]);
