import { globalStyle, keyframes, style, type CSSProperties } from '@vanilla-extract/css';
import { config, color } from 'folds';
import { glassDenseOverBackdrop, glassFloating, glassSurface } from '../ui/styles/Glass.css';
import { shortViewport } from '../ui/styles/shortViewport';
import { roomArea } from '../ui/styles/roomArea.css';
import { THREAD_BANNER_BOTTOM_MARGIN } from '../ui/styles/threadHeaderSpacing';
import { toolbarButtonRestFill } from '../messages/styles.css';

// Collapsed, the banner shrinks to a pill with back and Show details at the
// start of the row, so the messages show beside it.
export const Collapsed = style({});

// Short screens keep one row: back, title and the actions menu, which already
// offers tags, pinning and resolving. Doubled to beat single-class rules
// regardless of stylesheet order. Spread it only into styles without media
// queries of their own.
const whenCompact = (compact: CSSProperties) => ({
  '@media': { [shortViewport]: { selectors: { '&&': compact } } },
});

// No top margin: under the room header, a strip between them would show the scrolled messages, cut
// in half. Beside the messages, with no room header, its header draws the gap (`GapAbove`).
const BannerLayout = style({
  margin: `0 ${config.space.S300} ${THREAD_BANNER_BOTTOM_MARGIN}`,
  padding: config.space.S300,
  borderRadius: config.radii.R500,
  position: 'relative',
  pointerEvents: 'auto',
  selectors: { [`&${Collapsed}`]: { width: 'fit-content', padding: config.space.S100 } },
  '@media': { [shortViewport]: { padding: config.space.S200 } },
});

export const CompactHidden = style(whenCompact({ display: 'none' }));

export const Banner = style([
  BannerLayout,
  glassSurface({ level: 'control', variant: 'SurfaceVariant' }),
  glassFloating,
  glassDenseOverBackdrop,
]);

// Back, title and actions.
export const TitleRow = style({
  display: 'grid',
  gridTemplateColumns: 'auto minmax(0, 1fr) auto',
  alignItems: 'center',
  columnGap: config.space.S300,
  minHeight: '1.5rem',
});

// The compact layout's row: a phone's, or any banner narrower than the one of a desktop's
// conversation (the banner measures it).
export const PhoneTitleRow = style({ rowGap: config.space.S100 });

// A compact banner's row too narrow to hold the whole title beside its buttons (a small phone, a
// narrow pane, Page Zoom; the banner measures it) gives the title the banner's full width under
// them. The title follows the buttons in the DOM there, so the tab order reads as the screen does.
export const NarrowPhoneTitleRow = style({});

// Beside a title that, next to them side by side, is at least as tall as them one above the other
// (the banner measures it), a compact banner's buttons stack at the row's end, in their order, and
// the title takes the width they leave.
export const StackedPhoneTitleRow = style({});

// The buttons keep the row's end, also while the title takes the row under them.
export const RowActions = style({
  gridColumn: 3,
  selectors: {
    // A compact banner's buttons stay on the first line whatever their order in the DOM.
    [`${PhoneTitleRow} > &`]: { gridRow: 1 },
    // Packed, 4 px apart, in the middle of the row.
    [`${StackedPhoneTitleRow} > &`]: { flexDirection: 'column' },
  },
});

// Stacked, a button's hit area (44 px, touchTarget) stops halfway across the gap to the next one,
// so neighbours meet and never share a point; the first and the last still reach out to 44 px
// above and below the column. Each stays 44 px wide.
const stackedButtons = `[data-thread-context-banner] ${StackedPhoneTitleRow} > ${RowActions}`;
const halfGap = `calc(-0.5 * ${config.space.S100})`;
const outward = 'min(0px, calc((100% - 44px) / 2))';
const coarse = (rule: CSSProperties) => ({ '@media': { '(pointer: coarse)': rule } });
globalStyle(`${stackedButtons} button::after`, coarse({ insetBlock: halfGap }));
globalStyle(
  `${stackedButtons} > button:first-child::after, ${stackedButtons} > :first-child button::after`,
  coarse({ insetBlockStart: outward })
);
globalStyle(
  `${stackedButtons} > button:last-child::after, ${stackedButtons} > :last-child button::after`,
  coarse({ insetBlockEnd: outward })
);

// Holds the eyebrow, the approvals chip and the tags; often none of them.
export const EyebrowRow = style({
  flexShrink: 0,
  selectors: { '&:empty': { display: 'none' } },
  '@media': {
    // A compact banner shows no tags here, so only status chips take another line; a short
    // screen keeps them on the title's one row.
    [`not all and ${shortViewport}`]: {
      selectors: { [`${PhoneTitleRow} &`]: { flexWrap: 'wrap' } },
    },
    [shortViewport]: {
      // Beside the title, the status chips keep to the room left of the thread actions.
      flexShrink: 1,
      minWidth: 0,
      selectors: { [`&:not(:has(> :not(${CompactHidden})))`]: { display: 'none' } },
    },
  },
});

// "Thread View" is chrome, not content: it says the same thing on every
// thread the user opens, so it shows only while the thread has no title and
// gives way to a status chip. It uses the same uppercase/12px/W500 treatment
// the sidebar category headers and the SHOW MORE pill already use for that role.
export const ViewLabel = style({
  textTransform: 'uppercase',
  letterSpacing: '0.04em',
  fontWeight: config.fontWeight.W500,
  whiteSpace: 'nowrap',
  selectors: { [`${EyebrowRow}:has(> [data-thread-status-chip]) > &`]: { display: 'none' } },
});

// On short screens the approvals chip that stays in view sits beside the title.
// A size container, so the byline can wrap by the room the title has: a tablet
// with the room list open leaves as little as a phone.
export const TitleColumn = style({
  containerType: 'inline-size',
  display: 'flex',
  flexDirection: 'column',
  minWidth: 0,
  gap: 0,
  ...whenCompact({ flexDirection: 'row', alignItems: 'center', columnGap: config.space.S200 }),
  selectors: {
    // Placed, so the banner can lay the row out as it would be and measure it.
    [`${PhoneTitleRow} > &`]: { gridColumn: 2, gridRow: 1 },
    [`${NarrowPhoneTitleRow} > &`]: { gridColumn: '1 / -1', gridRow: 2 },
  },
});

// The tags take the room the status chips leave, and wrap onto another line where they do not
// fit (a tablet with the members panel), so "+ tag" and the count stay beside the actions.
export const TagsRow = style({
  display: 'flex',
  alignItems: 'center',
  minWidth: 0,
  gap: '0.3rem',
  flexWrap: 'wrap',
  overflow: 'hidden',
});

// On short screens the title and a scheduled task share one line and truncate together; they take the room the
// status chips leave, down to a short stub.
export const SubtitleRow = style({
  display: 'flex',
  alignItems: 'center',
  gap: config.space.S100,
  marginTop: config.space.S100,
  minWidth: 0,
  flexWrap: 'wrap',
  selectors: {
    [`${EyebrowRow}:empty + &`]: { marginTop: 0 },
  },
  '@media': {
    [shortViewport]: { marginTop: 0, flexWrap: 'nowrap', flex: '1 1 0', minWidth: '4rem' },
  },
});

// Who resolved the thread follows the title like the schedule does; below
// the chip it made that column taller than the buttons beside it. Where the
// title column is narrow (phones, tablets with the room list) the byline would
// squeeze the title to an ellipsis, so it takes a line of its own there.
const narrowTitle = '(max-width: 26rem)';
export const ResolutionByline = style({
  display: 'inline-flex',
  minWidth: 0,
  flexShrink: 0,
  '@container': { [narrowTitle]: { flexBasis: '100%' } },
});

// The separator only makes sense beside the title.
export const ResolutionBylineDot = style({
  '@container': { [narrowTitle]: { display: 'none' } },
});

export const ResolverName = style({
  minWidth: 0,
  maxWidth: '10rem',
  '@container': { [narrowTitle]: { maxWidth: 'none' } },
});

// Resolved, the check fills like a set pin: solid green, as the chip was.
export const ResolvedButton = style({
  vars: { [toolbarButtonRestFill]: color.Success.Main },
  backgroundColor: color.Success.Main,
  color: color.Success.OnMain,
  selectors: {
    '&:hover, &:focus-visible': { backgroundColor: color.Success.MainHover },
    '&:active': { backgroundColor: color.Success.MainActive },
  },
});

// The grey this used to hardcode (rgba(128,128,128,0.2)) is the same slab in
// every theme, so it read as a hole in butter and as a smudge in midnight.
// On the container tokens it tracks the tag pills it sits next to.
export const OverflowChip = style({
  display: 'inline-flex',
  alignItems: 'center',
  fontSize: '0.65rem',
  fontWeight: config.fontWeight.W500,
  padding: '0.1rem 0.4rem',
  borderRadius: config.radii.Pill,
  border: `solid ${config.borderWidth.B300} ${color.SurfaceVariant.ContainerLine}`,
  backgroundColor: color.SurfaceVariant.Container,
  color: color.SurfaceVariant.OnContainer,
  userSelect: 'none',
  lineHeight: 1.4,
  whiteSpace: 'nowrap',
  verticalAlign: 'middle',
});

// A compact banner's title in full, on a line of its own: it wraps onto as many lines as it needs.
// Taller than three lines or 38% of the room area, it scrolls in itself, so the conversation keeps
// its room; a keyboard's short area keeps one line of it (in rem for Page Zoom, as the row).
export const PhoneTitle = style({
  display: 'block',
  minWidth: 0,
  flex: '1 1 100%',
  fontWeight: config.fontWeight.W500,
  whiteSpace: 'normal',
  overflowWrap: 'anywhere',
  maxBlockSize: `max(calc(3 * ${config.lineHeight.T300}), 38cqh)`,
  overflowY: 'auto',
  overscrollBehavior: 'contain',
  selectors: {
    // Under the buttons, the row's 2rem and its gap count toward the 38%.
    [`${NarrowPhoneTitleRow} &`]: {
      maxBlockSize: `max(calc(3 * ${config.lineHeight.T300}), calc(38cqh - 2rem - ${config.space.S100}))`,
    },
  },
  '@container': {
    [`${roomArea} (max-height: 15rem)`]: {
      maxBlockSize: config.lineHeight.T300,
      selectors: { [`${NarrowPhoneTitleRow} &`]: { maxBlockSize: config.lineHeight.T300 } },
    },
  },
});

// An unsummarized thread falls back to its first message, which is already in the timeline right
// below the banner: clamp it to two lines on compact banners (one in a keyboard's short area).
export const PhoneRootTitle = style({
  display: '-webkit-box',
  WebkitBoxOrient: 'vertical',
  WebkitLineClamp: 2,
  overflow: 'hidden',
  minWidth: 0,
  flex: '1 1 100%',
  fontWeight: config.fontWeight.W500,
  whiteSpace: 'normal',
  overflowWrap: 'anywhere',
  '@container': {
    [`${roomArea} (max-height: 15rem)`]: {
      WebkitLineClamp: 1,
    },
  },
});

// The thread title is the one thing in this bar that differs per thread, so
// it carries the weight the "Thread View" eyebrow used to take.
export const SummaryText = style({
  display: 'block',
  fontWeight: config.fontWeight.W500,
  minWidth: 0,
  // Fills the row only as far as the title is long, so a schedule or a
  // byline follows it instead of the far end of the row.
  maxWidth: 'max-content',
  overflow: 'hidden',
  flex: '1 1 0px',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
  ...whenCompact({ flexBasis: 'auto' }),
});

const SummaryChangedTint = keyframes({
  from: {
    backgroundColor: color.Primary.Container,
    boxShadow: `0 0 0 ${config.space.S100} ${color.Primary.Container}`,
  },
  to: {
    backgroundColor: 'transparent',
    boxShadow: `0 0 0 ${config.space.S100} transparent`,
  },
});

export const SummaryTextChanged = style({
  borderRadius: config.radii.R300,
  animation: `${SummaryChangedTint} 2.4s ease-out`,
  '@media': {
    '(prefers-reduced-motion: reduce)': {
      animation: 'none',
    },
  },
});

// The title while it is renamed in place: the title's own type and line, so the row keeps its
// height, on a tint whose ring stays out of the layout.
export const TitleInput = style({
  flex: '1 1 0px',
  minWidth: '8rem',
  margin: 0,
  padding: 0,
  border: 'none',
  borderRadius: config.radii.R300,
  font: 'inherit',
  fontSize: config.fontSize.T300,
  lineHeight: config.lineHeight.T300,
  letterSpacing: config.letterSpacing.T300,
  fontWeight: config.fontWeight.W500,
  color: 'inherit',
  backgroundColor: color.SurfaceVariant.Container,
  boxShadow: `0 0 0 ${config.space.S100} ${color.SurfaceVariant.Container}`,
  outline: 'none',
  selectors: {
    '&:focus-visible': {
      boxShadow: `0 0 0 ${config.space.S100} ${color.SurfaceVariant.Container}, 0 0 0 calc(${config.space.S100} + 0.125rem) ${color.Primary.Main}`,
    },
    '&:disabled': { opacity: config.opacity.Disabled },
  },
});

// A narrow title column gives the schedule a line of its own, as it does the byline: beside the
// title it took all but a letter of the title's room. Short screens keep the one line.
export const ScheduledWrap = style({
  display: 'inline-flex',
  alignItems: 'center',
  minInlineSize: 0,
  flexShrink: 0,
  whiteSpace: 'nowrap',
  '@container': { [narrowTitle]: { flexBasis: '100%' } },
  ...whenCompact({ flexShrink: 1, flexBasis: 'auto' }),
});

export const ScheduledDot = style({
  '@container': { [narrowTitle]: { display: 'none' } },
  ...whenCompact({ display: 'inline' }),
});

// Unsnooze after the snooze's time: a text button in the subtitle's size, underlined as a link.
export const SnoozeAction = style({
  flexShrink: 0,
  padding: 0,
  border: 'none',
  background: 'none',
  color: 'inherit',
  font: 'inherit',
  fontSize: '0.75rem',
  textDecoration: 'underline',
  textUnderlineOffset: '0.15em',
  cursor: 'pointer',
  selectors: {
    '&:disabled': { cursor: 'default', opacity: 0.6 },
  },
});

export const MetadataDot = style({
  flexShrink: 0,
});

export const ScheduledIndicator = style({
  minWidth: 0,
  flexShrink: 0,
  overflow: 'hidden',
  whiteSpace: 'nowrap',
  selectors: {
    // Outranks threadIndicatorCss.ThreadScheduledIndicator regardless of lazy stylesheet order.
    '&&': {
      maxWidth: '14rem',
      color: 'currentColor',
    },
  },
  ...whenCompact({ flexShrink: 1 }),
});

export const BannerResolved = style([
  BannerLayout,
  glassSurface({ level: 'control', variant: 'Success' }),
  glassFloating,
  glassDenseOverBackdrop,
  { color: color.Success.OnContainer },
]);

// Snoozed, the banner goes amber the way resolved goes green: the thread is set aside until then.
export const BannerSnoozed = style([
  BannerLayout,
  glassSurface({ level: 'control', variant: 'Warning' }),
  glassFloating,
  glassDenseOverBackdrop,
  { color: color.Warning.OnContainer },
]);

export const BannerLater = style([
  BannerLayout,
  glassSurface({ level: 'control', variant: 'Primary' }),
  glassFloating,
  glassDenseOverBackdrop,
  { color: color.Primary.OnContainer },
]);
globalStyle(
  `${BannerLater} ${ScheduledIndicator} > span, ${BannerLater} ${MetadataDot}, ${BannerLater} ${ViewLabel}`,
  {
    opacity: config.opacity.P400,
  }
);

export const TriggerChip = style({
  display: 'inline-flex',
  alignItems: 'center',
  minWidth: 0,
  maxWidth: '14rem',
  gap: config.space.S100,
  padding: `0 ${config.space.S100}`,
  borderRadius: config.radii.R300,
  border: 'none',
  background: 'none',
  color: 'inherit',
  font: 'inherit',
  cursor: 'pointer',
  ':hover': { backgroundColor: 'color-mix(in srgb, currentColor 10%, transparent)' },
  ':focus-visible': { outline: `2px solid currentColor`, outlineOffset: '2px' },
});

// Unsent fork drafts share the Warning glass surface with a dashed edge in place of the solid rim.
export const BannerForkDraft = style([
  BannerSnoozed,
  {
    border: `1px dashed ${color.Warning.Main}`,
    selectors: { '&&&::before': { display: 'none' } },
  },
]);

export const ForkDraftBadge = style({
  flexShrink: 0,
  paddingBlock: '0.125rem',
  paddingInline: config.space.S200,
  borderRadius: config.radii.Pill,
  backgroundColor: color.Warning.Main,
  color: color.Warning.OnMain,
  fontSize: '0.6875rem',
  lineHeight: 1.3,
  fontWeight: 700,
  letterSpacing: '0.04em',
  textTransform: 'uppercase',
  whiteSpace: 'nowrap',
});

export const ForkDraftHint = style({
  opacity: 0.85,
  minWidth: 0,
  overflowWrap: 'anywhere',
});

export const BannerDisabled = style({
  opacity: 0.6,
  pointerEvents: 'none',
});

export const TagPickerInputContainer = style({
  borderBottom: `${config.borderWidth.B300} solid ${color.SurfaceVariant.ContainerLine}`,
  padding: `0 ${config.space.S100}`,
});

export const TagPickerInput = style({
  width: '100%',
  display: 'block',
  padding: `${config.space.S200} ${config.space.S300}`,
  border: 'none',
  outline: 'none',
  font: 'inherit',
  fontSize: '0.8rem',
  lineHeight: 1.4,
  background: 'transparent',
  color: color.SurfaceVariant.OnContainer,
  caretColor: color.SurfaceVariant.OnContainer,
  selectors: {
    '&::placeholder': {
      color: color.SurfaceVariant.OnContainer,
      opacity: '0.5',
    },
    '&:focus::placeholder': {
      opacity: '0',
    },
  },
});
