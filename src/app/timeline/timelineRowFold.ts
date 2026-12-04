import { RelationType, type MatrixEvent } from 'matrix-js-sdk';
import { inSameDay, minuteDifference } from '../lib/time';
import { shouldRenderUnreadDividerAt } from '../event-store/timeline/timelineScrollUtils';
import {
  getTimelineMessageKind,
  isRowlessTimelineEvent,
} from '../event-store/timeline/timelineRowTypes';

/** How one mounted row relates to the rows before it. */
type TimelineRowContext = {
  /** Shown under the row above it without its own author line. */
  collapse: boolean;
  /**
   * A reply to this event needs no quote on this row, because it shows right above: the row
   * above, or the message that every row between it and this one replies to (see `ReplyRun`).
   */
  inPlaceReplyEventId?: string;
  /** The day changed since the last row with output: a date divider goes above this row. */
  dayDivider: boolean;
  /** The first row after the reader's read marker. */
  unreadDivider: boolean;
  /**
   * The first row of a run of quiet marker rows, which shows the whole run side by side: the
   * indexes of the run's later markers, in order. Each of those has `inQuietRun` and renders
   * nothing. The first row owns the dividers above the run, and a marker that joins the run
   * adds to that row without moving the markers already in it.
   */
  quietRunIndexes?: readonly number[];
  inQuietRun?: boolean;
};

/** Messages from one sender within this many minutes share one author line. */
const GROUP_MINUTES = 2;

/**
 * Message rows are parts of one turn: an agent's reply, the tool approval card it sends between
 * the reply's parts, and the summary notice after it all sit under one author line. Other events
 * group only with events of their own type.
 */
const groupKind = (event: MatrixEvent): string => {
  const type = event.getType();
  return getTimelineMessageKind(type) ? 'turn' : type;
};

/**
 * The event `event` replies to, if it is a genuine reply. A thread message with an MSC3440
 * fallback (`is_falling_back: true`) names the thread's latest event only for clients without
 * threads, so it replies to nothing.
 */
export const genuineReplyEventId = (event: MatrixEvent): string | undefined => {
  const replyEventId = event.replyEventId;
  if (!replyEventId) return undefined;
  const relation = event.getWireContent?.()?.['m.relates_to'];
  if (relation?.rel_type === RelationType.Thread && relation.is_falling_back) return undefined;
  return replyEventId;
};

/** Whether `event` continues the group of the row above it: same sender, kind, day, and soon after. */
const continuesGroup = (above: MatrixEvent, event: MatrixEvent): boolean =>
  inSameDay(above.getTs(), event.getTs()) &&
  above.getSender() === event.getSender() &&
  groupKind(above) === groupKind(event) &&
  minuteDifference(above.getTs(), event.getTs()) < GROUP_MINUTES;

/**
 * Whether a message right after `above` shows its own author line. An event without a row above
 * ends the group, as it does in the fold below.
 */
export const startsAuthorGroup = (above: MatrixEvent | undefined, event: MatrixEvent): boolean =>
  !above || isRowlessTimelineEvent(above) || !continuesGroup(above, event);

/** Whether `event` is a row with output: not skipped, and with a row of its own. */
const showsRow = (
  event: MatrixEvent | undefined,
  isSkipped: (event: MatrixEvent) => boolean
): event is MatrixEvent => !!event?.getId() && !isSkipped(event) && !isRowlessTimelineEvent(event);

/** A closed membership break leaves the date to the next row with output. */
export const rowOwnsDate = (
  event: MatrixEvent | undefined,
  undatedBreak: boolean
): event is MatrixEvent => !undatedBreak && !!event?.getId() && !isRowlessTimelineEvent(event);

/**
 * The reply quote state after a row. `targetId` is set while the rows down to `rowId` all reply
 * to it, starting right below it: a message, the router's transcript of it, and the agent's
 * answer to it, or two agents answering one question. A reply to `targetId` from the next row
 * continues that run, so its quote would repeat the message right above the run. `markerIds` are
 * the quiet marker rows below `rowId`: they show right above the next row too, but are no message
 * between it and the rows above them.
 */
type ReplyRun = { rowId?: string; targetId?: string; markerIds?: readonly string[] };

/** Whether a reply to `replyId` shows its target right above, past the run's `rowId`. */
const showsAbove = (run: ReplyRun, replyId: string): boolean =>
  replyId === run.targetId || !!run.markerIds?.includes(replyId);

/** The message a reply on `event` needs no quote for, given the run of rows above it. */
const inPlaceReplyEventId = (run: ReplyRun, event: MatrixEvent): string | undefined => {
  const replyId = genuineReplyEventId(event);
  return replyId !== undefined && showsAbove(run, replyId) ? replyId : run.rowId;
};

const continueReplyRun = (run: ReplyRun, event: MatrixEvent): ReplyRun => {
  const replyId = genuineReplyEventId(event);
  const continues = replyId !== undefined && (showsAbove(run, replyId) || replyId === run.rowId);
  return { rowId: event.getId(), targetId: continues ? replyId : undefined };
};

const passMarker = (run: ReplyRun, event: MatrixEvent): ReplyRun => ({
  ...run,
  markerIds: [...(run.markerIds ?? []), event.getId() ?? ''],
});

/**
 * The reply run above `index`, read backwards: the quiet markers below the nearest other row, that
 * row, and the message it and the rows above it all reply to, if that message sits right above
 * them past quiet markers. A closed fold's break ends the run, and is no row of it: the rows
 * above it, and the event that draws it, are not right above a reply below it. Matches folding
 * from the top.
 */
const primeReplyRun = (
  getEvent: (index: number) => MatrixEvent | undefined,
  index: number,
  isSkipped: (event: MatrixEvent) => boolean,
  isQuietMarker: (event: MatrixEvent) => boolean,
  isBreakRow: (index: number) => boolean
): ReplyRun => {
  const markerIds: string[] = [];
  let rowId: string | undefined;
  let targetId: string | undefined;
  for (let above = index - 1; above >= 0 && !isBreakRow(above); above -= 1) {
    const event = getEvent(above);
    if (showsRow(event, isSkipped)) {
      if (rowId !== undefined && event.getId() === targetId) {
        return { rowId, targetId, markerIds: markerIds.reverse() };
      }
      if (isQuietMarker(event)) {
        if (rowId === undefined) markerIds.push(event.getId() ?? '');
      } else if (rowId === undefined) {
        rowId = event.getId();
        targetId = genuineReplyEventId(event);
        if (targetId === undefined) break;
      } else if (genuineReplyEventId(event) !== targetId) {
        break;
      }
    }
  }
  return { rowId, markerIds: markerIds.reverse() };
};

type FoldOptions = {
  /** The virtual indexes that render, ascending. */
  indexes: readonly number[];
  getEvent: (index: number) => MatrixEvent | undefined;
  /** Events that render nothing and do not count as the row above the next one. */
  isSkipped: (event: MatrixEvent) => boolean;
  /** Position of a row's event in the loaded timeline, for the unread divider. */
  getAbsoluteIndex?: (index: number) => number | undefined;
  readUptoAbsoluteIndex?: number;
  /** A row that starts a group whatever is above it: a fork's first own row, under its divider. */
  groupStartIndex?: number;
  /**
   * A row that renders as a quiet marker line, such as a thread's title: no message between a
   * message and a reply to it, so the reply's quote looks past it.
   */
  isQuietMarker?: (event: MatrixEvent) => boolean;
  /** Of the quiet marker rows, those that show beside others (`quietRunIndexes`). */
  joinsQuietRun?: (event: MatrixEvent) => boolean;
  /**
   * A row that draws the break of a closed fold in place of the fold's rows (the room's
   * membership events): `getAbsoluteIndex` gives the place of the fold's last event.
   */
  isFoldBreak?: (index: number) => boolean;
  /** Silent audit folds display their own date, unlike membership breaks. */
  isDatedFold?: (index: number) => boolean;
  getDatedRowBeforeWindow?: () => MatrixEvent | undefined;
};

/** The next row with output after `index`, or undefined past the loaded events. */
const nextRowIndex = (
  getEvent: (index: number) => MatrixEvent | undefined,
  index: number,
  isSkipped: (event: MatrixEvent) => boolean
): number | undefined => {
  for (let next = index + 1; ; next += 1) {
    const event = getEvent(next);
    if (!event) return undefined;
    if (showsRow(event, isSkipped)) return next;
  }
};

/**
 * Walks the rows of a virtual window in order and decides, for each, whether it groups with the
 * row above it, whether a date or unread divider goes above it, and which reply needs no quote
 * there. The walk starts at the last row with output above the window, so a row looks the same
 * whether or not the rows above it are mounted. An event without a row (an edit,
 * a reaction, or an event of a type the timeline draws nothing for) counts as the row above (it
 * ends a group) but renders nothing, so a day change or the read marker at it shows above the
 * next row with output instead, and a reply quote looks past it, as past a quiet marker row.
 *
 * Quiet marker rows with no other row between them, and no divider or group start above one of
 * them, show as one row: the run's first marker shows them all side by side. A run that crosses an
 * edge of the window is read from the loaded rows past it, so a row shows or folds the same
 * wherever the window starts or ends.
 *
 * A closed break does not join an author group or reply run. Membership breaks leave the date
 * divider to the next row; silent audit breaks can display the date themselves. The unread
 * divider goes above a break only if it has a loaded timeline position for the read marker.
 */
export const foldTimelineRowContexts = ({
  indexes,
  getEvent,
  isSkipped,
  getAbsoluteIndex,
  readUptoAbsoluteIndex,
  groupStartIndex,
  isQuietMarker: readsAsQuietMarker = () => false,
  joinsQuietRun = () => true,
  isFoldBreak = () => false,
  isDatedFold = () => false,
  getDatedRowBeforeWindow,
}: FoldOptions): Map<number, TimelineRowContext> => {
  const contexts = new Map<number, TimelineRowContext>();
  const firstIndex = indexes[0];
  const windowLastIndex = indexes.at(-1);
  if (firstIndex === undefined || windowLastIndex === undefined) return contexts;
  const quietMarkers = new Map<MatrixEvent, boolean>();
  const isQuietMarker = (event: MatrixEvent): boolean => {
    let quiet = quietMarkers.get(event);
    if (quiet === undefined) {
      quiet = readsAsQuietMarker(event);
      quietMarkers.set(event, quiet);
    }
    return quiet;
  };
  const runMarkers = new Map<MatrixEvent, boolean>();
  const isRunMarker = (event: MatrixEvent): boolean => {
    let joins = runMarkers.get(event);
    if (joins === undefined) {
      joins = isQuietMarker(event) && joinsQuietRun(event);
      runMarkers.set(event, joins);
    }
    return joins;
  };
  const isMarkerRow = (index: number): boolean => {
    const event = getEvent(index);
    return showsRow(event, isSkipped) && isRunMarker(event);
  };
  const previousRowIndex = (index: number): number => {
    let above = index - 1;
    while (above >= 0 && !showsRow(getEvent(above), isSkipped)) above -= 1;
    return above;
  };
  const isBreakRow = (index: number): boolean =>
    showsRow(getEvent(index), isSkipped) && isFoldBreak(index);
  const isUndatedBreak = (index: number) => isFoldBreak(index) && !isDatedFold(index);
  const previousDatedRow = (index: number) => {
    for (let i = index - 1; i >= 0; i -= 1) {
      const event = getEvent(i);
      if (rowOwnsDate(event, isUndatedBreak(i)) && !isSkipped(event)) return event;
    }
    return getDatedRowBeforeWindow?.();
  };
  // The last row with output above the window, above the run of markers the window starts in,
  // and above a closed fold's break right over the window, which keeps that row as the row above
  // the next. Without one (-1), the row before these rows stands for it: a read marker above that
  // row puts no unread divider over the first row here.
  let before = previousRowIndex(firstIndex);
  while (before >= 0 && (isUndatedBreak(before) || isMarkerRow(before))) {
    before = previousRowIndex(before);
  }
  // The window's last row, or the last marker of the run it ends in.
  let lastIndex = windowLastIndex;
  for (
    let next = nextRowIndex(getEvent, lastIndex, isSkipped);
    next !== undefined && isMarkerRow(next);
    next = nextRowIndex(getEvent, next, isSkipped)
  ) {
    lastIndex = next;
  }
  let lastRowAbsoluteIndex = getAbsoluteIndex?.(before);
  // A dated audit can seed the day without standing at an unread position. Seed unread from
  // the nearest earlier row with a position; the walk below replays any rows after `before`.
  if (getAbsoluteIndex) {
    for (let i = before; i >= 0 && lastRowAbsoluteIndex === undefined;) {
      i = previousRowIndex(i);
      lastRowAbsoluteIndex = getAbsoluteIndex(i);
    }
  }
  let above: MatrixEvent | undefined;
  let aboveHasRow = false;
  let dayChanged = false;
  let replyRun = primeReplyRun(getEvent, before, isSkipped, isQuietMarker, isBreakRow);
  let quietRun: number[] = [];
  const endQuietRun = () => {
    const [shownIndex, ...folded] = quietRun;
    const shown = shownIndex === undefined ? undefined : contexts.get(shownIndex);
    if (shown && folded.length > 0) {
      shown.quietRunIndexes = folded;
      folded.forEach((index) => {
        const context = contexts.get(index);
        if (context) context.inQuietRun = true;
      });
    }
    quietRun = [];
  };

  for (let index = Math.max(before, 0); index <= lastIndex; index += 1) {
    const event = getEvent(index);
    if (event?.getId() && !isSkipped(event) && isFoldBreak(index)) {
      endQuietRun();
      const absoluteIndex = getAbsoluteIndex?.(index);
      const dated = isDatedFold(index);
      const previous = dated ? previousDatedRow(index) : undefined;
      contexts.set(index, {
        collapse: false,
        dayDivider: !!previous && !inSameDay(previous.getTs(), event.getTs()),
        unreadDivider: shouldRenderUnreadDividerAt({
          readUptoAbsoluteIndex,
          eventAbsoluteIndex: absoluteIndex,
          prevRenderedEventAbsoluteIndex: lastRowAbsoluteIndex,
        }),
      });
      if (absoluteIndex !== undefined) lastRowAbsoluteIndex = absoluteIndex;
      if (dated) {
        above = event;
        dayChanged = false;
      } else above ??= event;
      aboveHasRow = false;
      replyRun = {};
    } else if (event?.getId() && !isSkipped(event)) {
      if (above && !inSameDay(above.getTs(), event.getTs())) dayChanged = true;
      const hasRow = !isRowlessTimelineEvent(event);
      const absoluteIndex = getAbsoluteIndex?.(index);
      const groupsWithAbove =
        hasRow &&
        aboveHasRow &&
        !dayChanged &&
        index !== groupStartIndex &&
        !!above &&
        continuesGroup(above, event);
      const unreadDivider =
        hasRow &&
        shouldRenderUnreadDividerAt({
          readUptoAbsoluteIndex,
          eventAbsoluteIndex: absoluteIndex,
          prevRenderedEventAbsoluteIndex: lastRowAbsoluteIndex,
        });
      const context: TimelineRowContext = {
        collapse: groupsWithAbove && !unreadDivider,
        inPlaceReplyEventId: hasRow ? inPlaceReplyEventId(replyRun, event) : undefined,
        dayDivider: hasRow && dayChanged,
        unreadDivider,
      };
      contexts.set(index, context);
      if (hasRow) {
        const marker = isRunMarker(event);
        const joinsRun =
          marker &&
          quietRun.length > 0 &&
          !context.dayDivider &&
          !unreadDivider &&
          index !== groupStartIndex;
        if (!joinsRun) endQuietRun();
        if (marker) quietRun.push(index);
        dayChanged = false;
        if (absoluteIndex !== undefined) lastRowAbsoluteIndex = absoluteIndex;
        replyRun = isQuietMarker(event)
          ? passMarker(replyRun, event)
          : continueReplyRun(replyRun, event);
      }
      above = event;
      aboveHasRow = hasRow;
    }
  }
  endQuietRun();
  return contexts;
};
