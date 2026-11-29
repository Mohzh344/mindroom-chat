import { style } from '@vanilla-extract/css';
import { config, toRem } from 'folds';
import { noticeCard, noticeCardOnPage } from '../../ui/noticeSlots.css';

export const Card = style({
  ...noticeCard,
  ...noticeCardOnPage,
  display: 'flex',
  alignItems: 'center',
  gap: config.space.S200,
  maxInlineSize: toRem(640),
});

export const Message = style({
  flex: '1 1 auto',
  minInlineSize: 0,
  overflowWrap: 'anywhere',
});

export const Control = style({ flexShrink: 0 });
