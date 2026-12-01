import { createVar, globalStyle, style, styleVariants } from '@vanilla-extract/css';
import { color, config } from 'folds';
import * as approvals from '../approvals/ThreadApprovals.css';
import { logoRing as rowBackground, logoSize } from '../subagents/RunLogo.css';
import { compactJumpArea, roomArea } from '../ui/styles/roomArea.css';
import { touchTarget } from '../ui/styles/touchTarget';
import { InlineTyping } from './InlineTyping.css';

// The bar's place in the dock's row, nearly all the room beside the typing strip; it goes above
// the strip when it would get less than 20rem. Given a fixed height while the jobs are listed, it lets the
// bar grow upward over the timeline instead of growing the footer.
export const Anchor = style({
  position: 'relative',
  zIndex: 1,
  flex: '1000 1 20rem',
  minWidth: 0,
  display: 'flex',
  flexFlow: 'column nowrap',
  justifyContent: 'flex-end',
  marginBlockEnd: config.space.S200,
});

// The bar's own width, not the screen's, decides what gives way: beside the Sub-agents panel the
// thread chips shrink to their icons, and on a phone only the time, Open and Stop stay on the right.
const panel = '(max-width: 46rem)';
const phone = '(max-width: 30rem)';
const hiddenOnPhone = { '@container': { [phone]: { display: 'none' } } };

// The columns every row shares: logo | text | calls | tokens | cost | time | Open and Stop.
const gap = createVar();
const calls = createVar();
const tokens = createVar();
const cost = createVar();
const time = createVar();
const foldedTitle = createVar();
const foldedColumns = createVar();
const typing = createVar();
// The logo tile of a nested job, of several jobs' stacked sub-agents and of one job's title.
const smallLogo = '1.25rem';
const button = config.size.X500;
// The title line keeps the typing strip's height beside it: its controls are a line tall.
const lineHeight = '1.5rem';
// A row's buttons, each in its own slot: Thread, Stop. Thread's slot is there only while a job of
// another thread lists (WithThreads).
const actionSlots = createVar();
// Between them, to a finger, twice the 8 px each button's hit area reaches out, so no two share a
// point.
const actionReach = '8px';
const actionGap = createVar();
const actions = `calc(${actionSlots} * ${button} + (${actionSlots} - 1) * ${actionGap})`;
const narrowRows = `${logoSize} minmax(0, 1fr) ${time} ${actions}`;
const narrowFolded = `${logoSize} ${foldedTitle}`;

// The typing bar's size and material; the rows inside take no surface of their own. Listed jobs
// sit above the title line, though they follow the title in reading and focus order.
export const Bar = style([
  approvals.Bar,
  {
    display: 'grid',
    gridTemplateColumns: 'minmax(0, 1fr) auto',
    gridTemplateAreas: '"jobs jobs" "status action" "alert alert"',
    alignItems: 'center',
    columnGap: config.space.S300,
    rowGap: 0,
    margin: 0,
    padding: `${config.space.S100} ${config.space.S300}`,
    containerType: 'inline-size',
    fontSize: config.fontSize.T200,
    lineHeight: config.lineHeight.T200,
    fontVariantNumeric: 'tabular-nums',
    vars: {
      [logoSize]: config.size.X500,
      [rowBackground]: color.SurfaceVariant.Container,
      [gap]: config.space.S300,
      [calls]: '2.5rem',
      [tokens]: '3.25rem',
      [cost]: '3.5rem',
      [time]: '3.5rem',
      [actionSlots]: '1',
      [actionGap]: config.space.S100,
    },
    '@media': { '(pointer: coarse)': { vars: { [actionGap]: `calc(2 * ${actionReach})` } } },
    '@container': {
      [panel]: {
        vars: { [gap]: config.space.S200, [calls]: '2rem', [tokens]: '3rem', [cost]: '3.25rem' },
      },
    },
  },
]);

export const WithThreads = style({ vars: { [actionSlots]: '2' } });

// Listed, the bar spans the dock's whole line (DockBars, in RoomOverlay.css, holds it), over the
// typing strip beside it, which keeps its place, so the dock keeps its rows whatever changes while
// the jobs are listed. The bar's foot stays at the anchor's: placed as the anchor's only flex item.
export const Listed = style({ position: 'static' });
globalStyle(`${Listed} > ${Bar}`, { position: 'absolute', insetInline: 0, zIndex: 1 });

const grid = {
  display: 'grid',
  alignItems: 'center',
  columnGap: gap,
  gridTemplateColumns: `${logoSize} minmax(0, 1fr) ${calls} ${tokens} ${cost} ${time} ${actions}`,
  '@container': {
    [phone]: { gridTemplateColumns: narrowRows },
  },
} as const;

export const Status = style([
  approvals.BarStatus,
  // The title line is the rows' size, not the approval bar's.
  { gridArea: 'status', gap: config.space.S100, minHeight: lineHeight, fontSize: 'inherit' },
]);

export const Action = style({ gridArea: 'action', display: 'flex', alignItems: 'center' });

// A button that reads as the bar's own text, ringed when the keyboard is on it.
const textButton = {
  padding: 0,
  border: 0,
  borderRadius: config.radii.R300,
  background: 'none',
  color: 'inherit',
  font: 'inherit',
  textAlign: 'start',
  cursor: 'pointer',
} as const;
const keyboardRing = { outline: `2px solid ${color.Primary.Main}`, outlineOffset: 2 };

// Several jobs' title lists them when pressed: its icon in the logos' column, the count, the
// sub-agents' logos and what runs, then the chevron at its end.
export const Toggle = style({
  position: 'relative',
  display: 'flex',
  alignItems: 'center',
  gap: gap,
  flex: '1 1 auto',
  minWidth: 0,
  minHeight: lineHeight,
  ...textButton,
  selectors: {
    '&:focus-visible': keyboardRing,
    // As tall as the bar to a finger, without growing the line; on a phone it is the way to the Stops.
    '&::after': {
      content: '""',
      position: 'absolute',
      insetBlock: `calc(-1 * ${config.space.S200})`,
      insetInline: 0,
    },
  },
  '@container': { [phone]: { gap: config.space.S200 } },
  // A finger gets 44 px.
  '@media': {
    '(pointer: coarse)': {
      selectors: {
        '&::after': {
          insetBlock: `min(calc(-1 * ${config.space.S200}), calc((100% - 44px) / 2))`,
        },
      },
    },
  },
});

// The title's icon sits in the logos' column; a phone leaves it out.
export const TitleIcon = style([
  { display: 'grid', placeItems: 'center', flex: 'none', inlineSize: logoSize },
  hiddenOnPhone,
]);

export const Title = style({
  flex: '0 1 auto',
  minWidth: '4rem',
  fontWeight: config.fontWeight.W600,
});

export const Chevron = style({
  display: 'grid',
  placeItems: 'center',
  flex: 'none',
  marginInlineStart: 'auto',
  inlineSize: button,
  blockSize: lineHeight,
  opacity: config.opacity.P300,
  selectors: { '[aria-expanded="true"] > &': { transform: 'rotate(180deg)' } },
});

// The room a focus ring needs inside the scrolling list, which clips what overflows it.
const ring = '3px';
// How far a row reaches out past the list's content, its hover background behind its padding.
const reach = config.space.S200;
// The list reaches out at least as far as its rows and as a finger's area of a row's last button
// (8 px past it, at the row's padding), so neither ever scrolls it sideways, at any root size.
const listReach = `max(${reach}, 8px)`;

// Several jobs list above the title, sub-agents then tools; many scroll inside the bar. A line
// sets the list off the title.
export const Jobs = style({
  gridArea: 'jobs',
  marginBlock: `-${ring} ${config.space.S100}`,
  marginInline: `calc(-1 * ${listReach})`,
  paddingBlock: `${ring} ${config.space.S100}`,
  paddingInline: listReach,
  borderBlockEnd: `1px solid ${color.SurfaceVariant.ContainerLine}`,
  maxHeight: 'min(45vh, 22rem)',
  // Up and down only: a finger never drags it sideways, whatever reaches past the rows.
  overflowX: 'hidden',
  overflowY: 'auto',
});

export const JobList = style({ listStyle: 'none', margin: 0, padding: 0 });

// Over each group, its name and the names of the number columns, on the rows' grid.
export const GroupHeading = style([
  grid,
  {
    paddingBlock: `${config.space.S300} ${config.space.S100}`,
    selectors: { '&:first-child': { paddingBlockStart: config.space.S200 } },
  },
]);

export const GroupName = style({
  gridColumn: '1 / span 2',
  margin: 0,
  font: 'inherit',
  fontWeight: config.fontWeight.W600,
  opacity: config.opacity.P300,
});

export const ColumnName = style({ textAlign: 'end', opacity: config.opacity.P300 });

export const StatColumn = style([ColumnName, hiddenOnPhone]);

// One step of nesting: a nested job's logo and text move in by it; its columns stay.
const step = '1.75rem';

// One job on the shared grid, two lines high; a hairline sets each top-level job off the one
// before, while a nested job stays with its parent. On touch, rows stand apart for their Stops.
export const Job = style([
  grid,
  {
    position: 'relative',
    minHeight: '2.875rem',
    paddingBlock: config.space.S100,
    marginInline: `calc(-1 * ${reach})`,
    paddingInline: reach,
    borderRadius: config.radii.R300,
    selectors: {
      '&:hover': {
        background: color.SurfaceVariant.ContainerHover,
        vars: { [rowBackground]: color.SurfaceVariant.ContainerHover },
      },
      '&[data-job-depth="0"] + &[data-job-depth="0"]::after': {
        content: '""',
        position: 'absolute',
        insetBlockStart: 0,
        insetInline: config.space.S200,
        borderBlockStart: `1px solid ${color.SurfaceVariant.ContainerLine}`,
      },
      '&:hover::after, &:hover + &::after': { display: 'none' },
    },
    '@media': { '(pointer: coarse)': { minHeight: '3rem' } },
  },
]);

// A nested job: smaller logo, moved in by its depth, with an elbow from its parent's logo.
export const Nested = style({
  vars: { [logoSize]: smallLogo },
  paddingInlineStart: `calc(${config.space.S200} + var(--job-depth) * ${step})`,
  selectors: {
    '&::before': {
      content: '""',
      position: 'absolute',
      insetBlockStart: 0,
      blockSize: '50%',
      insetInlineStart: `calc(${config.space.S200} + (var(--job-depth) - 1) * ${step} + 0.875rem)`,
      inlineSize: '0.625rem',
      borderInlineStart: `1px solid ${color.Secondary.ContainerLine}`,
      borderBlockEnd: `1px solid ${color.Secondary.ContainerLine}`,
      borderEndStartRadius: '6px',
    },
  },
});

// Several jobs' title stacks the first sub-agents' logos, each over the one before; on a phone,
// what needs approval takes their place.
export const Stack = style({
  display: 'inline-flex',
  flex: 'none',
  vars: { [logoSize]: smallLogo },
  '@container': {
    [phone]: { selectors: { [`${Toggle}:has([data-needs-approval]) &`]: { display: 'none' } } },
  },
});

export const StackedLogo = style({
  boxShadow: `inset 0 0 0 1px ${color.SurfaceVariant.ContainerLine}, 0 0 0 2px ${color.SurfaceVariant.Container}`,
  selectors: { '& + &': { marginInlineStart: '-0.375rem' } },
});

// The text column: the task as the headline, then who, on what, doing what, on one muted line.
export const JobText = style({
  display: 'grid',
  minWidth: 0,
  overflow: 'clip',
  overflowClipMargin: 4,
});

const line = {
  display: 'flex',
  alignItems: 'center',
  gap: config.space.S200,
  minWidth: 0,
  whiteSpace: 'nowrap',
} as const;

export const Headline = style({
  ...line,
  fontSize: config.fontSize.T300,
  lineHeight: config.lineHeight.T300,
  '@container': {
    [phone]: { selectors: { [`${Job} &`]: { flexWrap: 'wrap', rowGap: config.space.S100 } } },
  },
});

export const Detail = style(line);

const truncate = {
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
  minWidth: 0,
} as const;

// The task (or the tool's name) is the row's one bold text; it gives way after nothing else.
export const Task = style({
  ...truncate,
  flex: '1 1 0',
  fontWeight: config.fontWeight.W600,
  // Listed on a phone, the name gets a full line before the pill.
  '@container': { [phone]: { selectors: { [`${Job} &`]: { flex: '1 0 100%' } } } },
});

// A sub-agent job's title opens its run, and reaches over its whole row: a press anywhere on the
// row but its buttons is one on the title. It lies over the row's muted text, whose opacity
// stacks it as a positioned box would. Under the pointer its title is underlined; to the keyboard
// the row is ringed.
export const RowOpen = style({
  ...textButton,
  // The button's inherited font would undo the title's weight.
  fontWeight: config.fontWeight.W600,
  selectors: {
    '&::before': {
      content: '""',
      position: 'absolute',
      inset: 0,
      zIndex: 1,
      borderRadius: 'inherit',
    },
    [`${Job}:hover &`]: { textDecoration: 'underline' },
    '&:focus-visible': { outline: 'none' },
    '&:focus-visible::before': { ...keyboardRing, outlineOffset: -2 },
  },
});

// The agent's name gives way only once what it does is gone.
export const Name = style({
  ...truncate,
  flex: '0 1 auto',
  minWidth: '3rem',
  maxWidth: '11rem',
  opacity: config.opacity.P300,
  '@container': { [panel]: { maxWidth: '7rem' } },
});

export const Model = style([{ flex: 'none', opacity: config.opacity.P300 }, hiddenOnPhone]);

// What it does now: the tool's name, then its arguments, muted, in the app's code font.
export const Activity = style({ ...truncate, flex: '1 1 0' });

export const Preview = style({ fontFamily: 'var(--font-mono)', opacity: config.opacity.P300 });

// At most one pill a row, at the end of its headline.
const pill = {
  display: 'inline-flex',
  alignItems: 'center',
  gap: config.space.S100,
  flex: 'none',
  marginInlineStart: 'auto',
  blockSize: config.lineHeight.T200,
  paddingInline: config.space.S200,
  borderRadius: config.radii.Pill,
  fontSize: config.fontSize.T200,
  lineHeight: config.lineHeight.T200,
  fontWeight: config.fontWeight.W400,
  '@container': {
    [phone]: {
      selectors: {
        [`${Job} &`]: {
          marginInlineStart: 0,
          maxInlineSize: '100%',
          blockSize: 'auto',
          minBlockSize: config.lineHeight.T200,
          whiteSpace: 'normal',
          overflowWrap: 'anywhere',
        },
      },
    },
  },
} as const;

export const Pill = styleVariants({
  waiting: [
    pill,
    {
      background: color.Warning.Container,
      color: color.Warning.OnContainer,
      selectors: {
        [`${Job}[data-job-actionable] &`]: {
          boxShadow: `inset 0 0 0 1px ${color.Warning.ContainerLine}`,
        },
        [`${Job}[data-job-actionable]:hover &`]: {
          background: color.Warning.ContainerHover,
        },
      },
    },
  ],
  stopping: [
    pill,
    { background: color.Critical.Container, color: color.Critical.OnContainer },
    hiddenOnPhone,
  ],
  // A held job's word, at every width: its time has stopped and it has no Stop.
  done: [pill, { background: color.Secondary.Container, color: color.Secondary.OnContainer }],
});

// A waiting pill that acts as its own button (on the folded bar or an openable row), above the row's reach.
export const PillButton = style({
  position: 'relative',
  zIndex: 2,
  border: 0,
  paddingBlock: 0,
  font: 'inherit',
  fontSize: config.fontSize.T200,
  lineHeight: config.lineHeight.T200,
  fontWeight: config.fontWeight.W400,
  cursor: 'pointer',
  boxShadow: `inset 0 0 0 1px ${color.Warning.ContainerLine}`,
  selectors: {
    '&:hover': { background: color.Warning.ContainerHover },
    '&:active': { background: color.Warning.ContainerActive },
    '&:focus-visible': keyboardRing,
  },
});

// The desktop hint needs the pointer, even above a title button that covers the row.
export const PillHint = style({ position: 'relative', zIndex: 2 });

export const PillText = style({});

export const PillIcon = style({ display: 'none' });

// The number columns: bare numbers, end-aligned on the row's middle with its time and buttons.
export const Num = style({ textAlign: 'end', whiteSpace: 'nowrap', opacity: config.opacity.P300 });

export const Stat = style([Num, hiddenOnPhone]);

export const Actions = style({
  display: 'grid',
  gridTemplateColumns: `repeat(${actionSlots}, ${button})`,
  justifyContent: 'end',
  alignItems: 'center',
  gap: actionGap,
  // Over the reach of the row's title, so its buttons keep their own presses; between and beside
  // them a press goes through to the row.
  position: 'relative',
  zIndex: 2,
  pointerEvents: 'none',
});

// Each button keeps its slot, so a row without Thread lines its Stop up with the rows that have
// one: Stop (or its Stopping) last, Thread before it.
globalStyle(`${Actions} > *`, { gridColumn: '-2 / -1', gridRow: 1 });
globalStyle(`${Actions} > button`, { pointerEvents: 'auto' });
globalStyle(`${Actions} > [data-job-thread]`, { gridColumn: '-3 / -2' });

// Open, Stop and Stop all: one family of 28 px icon buttons on the bar's own material, Stop
// turning red under the pointer. To a finger each reaches 44 px.
const iconButton = {
  display: 'grid',
  placeItems: 'center',
  flex: 'none',
  inlineSize: button,
  blockSize: button,
  ...textButton,
  selectors: {
    '&:hover': { background: color.SurfaceVariant.ContainerActive },
    '&:focus-visible': keyboardRing,
  },
} as const;

// In the title line, a button is a line tall, so the bar keeps the typing strip's height.
const inTitleLine = { blockSize: lineHeight };

export const IconButton = style([
  touchTarget(actionReach),
  {
    ...iconButton,
    selectors: { ...iconButton.selectors, [`${Status} &, ${Action} &`]: inTitleLine },
  },
]);

const stopHover = { background: color.Critical.Container, color: color.Critical.Main };
// In forced colors, where the hover tint is gone, a Stop keeps an edge.
const stopEdge = {
  '(forced-colors: active)': { outline: '1px solid CanvasText', outlineOffset: '-1px' },
};

export const StopButton = style([
  touchTarget(actionReach),
  {
    ...iconButton,
    selectors: {
      ...iconButton.selectors,
      '&:hover': stopHover,
      [`${Status} &, ${Action} &`]: inTitleLine,
    },
    '@media': stopEdge,
  },
]);

export const StopAll = style([
  touchTarget(actionReach),
  {
    ...textButton,
    display: 'inline-flex',
    alignItems: 'center',
    gap: config.space.S100,
    flex: 'none',
    blockSize: lineHeight,
    paddingInline: config.space.S200,
    whiteSpace: 'nowrap',
    selectors: { '&:hover': stopHover, '&:focus-visible': keyboardRing },
    '@media': stopEdge,
  },
]);

// A single job's "Stop task" beside its icon; on a phone the icon and its tooltip stay.
export const StopLabel = style(hiddenOnPhone);

// "Stopping…" in Stop's place: a spinner in its slot, its words for screen readers.
export const Stopping = style({
  display: 'grid',
  placeItems: 'center',
  flex: 'none',
  inlineSize: button,
  blockSize: button,
});

// After several jobs' title: what runs, muted, then what needs approval at full contrast. On a
// phone only the latter stays.
export const Summary = style([
  { ...truncate, flex: '0 1000 auto', opacity: config.opacity.P300 },
  hiddenOnPhone,
]);

export const SummaryWaiting = style({
  ...truncate,
  flex: '0 1000 auto',
  color: color.Warning.Main,
});
export const SummarySeparator = style(hiddenOnPhone);

const warningIcon = `${SummaryWaiting} > svg`;
globalStyle(warningIcon, { display: 'none', flex: 'none' });

// The time keeps its width as it ticks.
export const Elapsed = style({
  textAlign: 'end',
  whiteSpace: 'nowrap',
  opacity: config.opacity.P300,
});

// Long names give way to the title and the approval warning, not to the right-hand controls.
globalStyle(`${Status} > ${InlineTyping}:not([data-typing-count])`, {
  '@container': { [compactJumpArea]: { maxInlineSize: '40%' } },
});
const inlineStatus = `${Status}:has(> ${InlineTyping})`;
// The toggle takes its name from the heading that is shown.
globalStyle(`${inlineStatus} ${Title}`, {
  '@container': { [compactJumpArea]: { display: 'none' } },
});
globalStyle(`${inlineStatus} ${Stack}, ${Bar}:has(${InlineTyping}) ${StopAll} > span`, {
  '@container': { [compactJumpArea]: { display: 'none' } },
});
// Let the warning's words give way, but reserve the icon alongside the job and typing counts.
globalStyle(`${inlineStatus} ${SummaryWaiting}`, {
  '@container': {
    [compactJumpArea]: {
      display: 'flex',
      alignItems: 'center',
      gap: config.space.S100,
      minInlineSize: '1em',
    },
  },
});
globalStyle(`${inlineStatus} ${SummarySeparator}`, {
  '@container': { [compactJumpArea]: { display: 'none' } },
});
globalStyle(`${inlineStatus} ${warningIcon}`, {
  '@container': { [compactJumpArea]: { display: 'block' } },
});
globalStyle(`${inlineStatus} ${SummaryWaiting} > span`, {
  '@container': { [compactJumpArea]: truncate },
});

export const Alert = style({ gridArea: 'alert', paddingBlock: config.space.S100 });

// A sub-agent's tool, before its arguments: the code font at the row's own contrast.
export const ToolName = style({
  fontFamily: 'var(--font-mono)',
  fontWeight: config.fontWeight.W600,
});

// The folded bar's one job: the rows' grid on the title line, a line tall, its buttons as many as
// it has. Its logo is the title line's small tile.
export const Folded = style({
  ...grid,
  gridRow: 2,
  gridColumn: '1 / -1',
  position: 'relative',
  minHeight: lineHeight,
  gridTemplateColumns: `${foldedColumns} ${time} auto`,
  vars: {
    [logoSize]: smallLogo,
    [foldedTitle]: 'minmax(0, 1fr)',
    [foldedColumns]: `${narrowFolded} ${calls} ${tokens} ${cost}`,
  },
  '@container': {
    [phone]: { vars: { [foldedColumns]: narrowFolded } },
  },
});

// Only the folded row needs the icon-only pill on narrow screens. Its words stay for readers.
globalStyle(`${Folded} ${Pill.waiting}`, {
  '@container': {
    [phone]: { paddingInline: 0, inlineSize: config.lineHeight.T200, justifyContent: 'center' },
  },
});
globalStyle(`${Folded} ${PillText}`, {
  '@container': {
    [phone]: {
      position: 'absolute',
      width: 1,
      height: 1,
      overflow: 'hidden',
      clipPath: 'inset(50%)',
      whiteSpace: 'nowrap',
    },
  },
});
globalStyle(`${Folded} ${PillIcon}`, { '@container': { [phone]: { display: 'grid' } } });

// Without the usage details (`showUsageDetails`) the rows have no calls, tokens or cost, so their
// grid has no columns for them, as on a phone: the time and the buttons keep their places.
export const Quiet = style({});
globalStyle(`${Quiet} ${GroupHeading}, ${Quiet} ${Job}`, {
  gridTemplateColumns: narrowRows,
});
globalStyle(`${Quiet} ${Folded}`, {
  vars: { [foldedColumns]: narrowFolded },
});

// Its headline, then who and what it does on the same line, in the room the headline leaves, so it
// gives way first; beside the Sub-agents panel it goes. The chevron at the end.
export const FoldedText = style({
  position: 'relative',
  display: 'flex',
  alignItems: 'center',
  gap: config.space.S200,
  minWidth: 0,
  whiteSpace: 'nowrap',
});
globalStyle(`${FoldedText} > ${Headline}`, { flex: '0 1 auto', minWidth: '4rem' });
globalStyle(`${FoldedText} > ${Headline} > ${Task}`, { flex: '0 1 auto' });
globalStyle(`${FoldedText} > ${Detail}`, {
  flex: '1 1 0',
  '@container': { [panel]: { display: 'none' } },
});
// Without the usage details the headline is the line's only text: it may shrink to nothing, cut
// short, since with Open, Thread and Stop a narrow phone's text column is under 5rem, and it may
// not reach into the time beside it.
globalStyle(`${Quiet} ${FoldedText} > ${Headline}`, { minWidth: 0, overflow: 'hidden' });

// Share the width left by the fixed columns between the title and a typing name.
// A count instead gets its full intrinsic width, with the title taking what it leaves.
const inlineFolded = `${Folded}:has(> ${InlineTyping})`;
globalStyle(inlineFolded, {
  '@container': {
    [compactJumpArea]: {
      gridTemplateColumns: `${typing} ${foldedColumns} auto`,
      vars: {
        [gap]: config.space.S100,
        [foldedTitle]: 'minmax(0, 2fr)',
        [typing]: 'minmax(auto, 1fr)',
      },
    },
  },
});
globalStyle(`${Folded}:has(> ${InlineTyping}[data-typing-count])`, {
  '@container': { [compactJumpArea]: { vars: { [typing]: 'max-content' } } },
});
globalStyle(`${inlineFolded} > ${Elapsed}`, {
  '@container': { [compactJumpArea]: { display: 'none' } },
});
globalStyle(`${inlineFolded} ${Headline}`, {
  '@container': { [compactJumpArea]: { minWidth: 0, overflow: 'hidden', gap: config.space.S100 } },
});
globalStyle(`${inlineFolded} ${FoldedText}, ${inlineStatus} ${Toggle}`, {
  '@container': { [compactJumpArea]: { gap: config.space.S100 } },
});
globalStyle(`${inlineFolded} ${Chevron}, ${inlineStatus} ${Chevron}`, {
  '@container': { [compactJumpArea]: { inlineSize: '1rem' } },
});

// Its title lists the job, from anywhere on its text; to the keyboard the text is ringed.
export const FoldedToggle = style({
  ...textButton,
  fontWeight: config.fontWeight.W600,
  selectors: {
    '&::before': {
      content: '""',
      position: 'absolute',
      insetBlock: `calc(-1 * ${config.space.S100})`,
      insetInline: 0,
      zIndex: 1,
      borderRadius: config.radii.R300,
    },
    [`${FoldedText}:hover > ${Headline} > &`]: { textDecoration: 'underline' },
    '&:focus-visible': { outline: 'none' },
    '&:focus-visible::before': keyboardRing,
  },
  // A finger gets 44 px.
  '@media': {
    '(pointer: coarse)': {
      selectors: {
        '&::before': {
          insetBlock: `min(calc(-1 * ${config.space.S100}), calc((100% - 44px) / 2))`,
        },
      },
    },
  },
});

export const FoldedActions = style({
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'end',
  gap: actionGap,
  position: 'relative',
  zIndex: 2,
});

// On the title line its buttons and Stopping are a line tall, as the title line's are, so the bar
// keeps the typing strip's height with Stop or without it.
globalStyle(`${FoldedActions} > *`, { blockSize: lineHeight });
// Leave the first action's hit extension outside the title's hit area across the compact grid gap.
globalStyle(`${inlineFolded} > ${FoldedActions}`, {
  '@container': {
    [compactJumpArea]: {
      '@media': { '(pointer: coarse)': { marginInlineStart: `max(0px, ${actionReach} - ${gap})` } },
    },
  },
});

// With all three actions in a narrow room, keep the Stop at the same edge with or without typing.
// While typing shares the line, give the tile and chevron's room to the title and its approval pill.
const threeActions = `> ${FoldedActions} > :nth-child(3)`;
const tightFolded = `${inlineFolded}:has(${threeActions})`;
const tightRoom = `${roomArea} (width < 26rem)`;
globalStyle(tightFolded, {
  '@container': { [tightRoom]: { vars: { [foldedColumns]: foldedTitle } } },
});
globalStyle(`${Bar}:has(${Folded} ${threeActions})`, {
  '@container': {
    [tightRoom]: { '@media': { '(pointer: coarse)': { paddingInline: config.space.S100 } } },
  },
});
globalStyle(`${tightFolded} > [data-job-logo], ${tightFolded} ${Chevron}`, {
  '@container': { [tightRoom]: { display: 'none' } },
});

// Hovering the pill button highlights only the pill, not the row or folded toggle underneath.
globalStyle(
  `${Job}:has(${PillButton}:hover) ${RowOpen}, ${FoldedText}:has(${PillButton}:hover) > ${Headline} > ${FoldedToggle}`,
  { textDecoration: 'none' }
);
