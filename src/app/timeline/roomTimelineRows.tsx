import {
  memo,
  useContext,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type Dispatch,
  type MutableRefObject,
  type ReactNode,
  type Ref,
  type SetStateAction,
} from 'react';
import { captionShowsHiddenPaste } from '../messages/pasteAttachments';
import {
  InlineSecretRequestsContext,
  SecretRequestRowScopeContext,
  type SecretRequestRowScope,
} from '../messages/inlineSecretRequests';
import { useTranslation } from 'react-i18next';
import { RelationType, type EventTimelineSet, type MatrixEvent } from 'matrix-js-sdk';
import type { VirtualItem } from '@tanstack/react-virtual';
import { Text, color, config } from 'folds';
import { getEventReactions, reactionOrEditEvent } from '../matrix/room';
import { inSameDay, today, timeDayMonthYear, yesterday } from '../lib/time';
import { VirtualTile } from '../ui/VirtualTile';
import { MessageRowBoundary } from '../messages/content/MessageRowBoundary';
import type { TimelineMessageData, TimelineMessageRow } from './message-rendering/types';
import type { RowEventCapture } from './message-rendering/useDecryptionRepaint';
import { hasThreadReplies } from './message-rendering/useTimelineMessageFeature';
import type { ThreadRecord } from '../event-store/threads/types';
import {
  getRenderableEventEntries,
  type TimelineEventEntry,
} from '../event-store/timeline/roomTimelineEvents';
import {
  buildClassicRoomRowEntries,
  placeClassicWindow,
  type ClassicWindow,
} from './roomTimelineClassicRows';
import { getShownHistoryReplies } from '../event-store/timeline/classicHistoryReplies';
import type { RoomTimelineFocusItem } from './roomFocusScrollController';
import type { RecalibrateFilterOpts, Timeline } from '../event-store/timeline/timelinePagination';
import {
  columnWrapCharsForWidth,
  DAY_DIVIDER_ESTIMATE_PX,
  estimateRoomRowHeight,
  estimateThreadRowHeight,
  type MessageRowEstimateOptions,
} from './timelineRowEstimate';
import { replyNeedingNoQuote } from './pluginHiddenRows';
import { isRowlessTimelineEvent } from '../event-store/timeline/timelineRowTypes';
import { foldTimelineRowContexts, genuineReplyEventId, rowOwnsDate } from './timelineRowFold';
import type { ThreadTurnFold, ThreadTurnFoldView } from './threadTurnFolds';
import { TurnBreak } from './TurnBreak';
import {
  heldFoldHeight,
  type RenderedRoomRows,
  type MembershipFold,
  type MembershipFoldState,
  type MembershipFoldView,
  type SilentRunFold,
} from './membershipFolds';
import { SilentRunBreak } from './SilentRunAuditCard';
import { isSilentScheduledEvent } from '../matrix/protocol/silentScheduleRun';
import { MembershipBreak } from './MembershipBreak';

/**
 * The rows of the room timeline: which events the room shows, what each row is priced at until it
 * is measured, and the tiles the virtual list mounts, with their date and unread dividers.
 */

const EMPTY_EVENTS: MatrixEvent[] = [];
const NEVER_HIDDEN = () => false;

/**
 * The room's rows: the room timeline's own, plus in the classic view the thread replies, those its
 * threads hold and those its history pages brought, from the start of the history it holds on
 * (`placeClassicWindow` places its window). A thread shows none of them.
 */
export const useRoomRowEntries = (
  o: Omit<RecalibrateFilterOpts, 'showThreadRepliesInRoom' | 'threadId'> & {
    timeline: Timeline;
    setTimeline: Dispatch<SetStateAction<Timeline>>;
    showThreadRepliesInRoom: boolean;
  }
) => {
  const { room, timeline, setTimeline, showThreadRepliesInRoom: classic } = o;
  const { roomEntryCount, renderableEventEntries } = useMemo(() => {
    const entries = getRenderableEventEntries(
      timeline.linkedTimelines,
      room,
      undefined,
      o.ignoredUsersSet,
      o.showHiddenEvents,
      o.hideMembershipEvents,
      o.hideNickAvatarEvents,
      classic
    );
    if (!classic) return { roomEntryCount: entries.length, renderableEventEntries: entries };
    const filters = {
      ignoredUsersSet: o.ignoredUsersSet,
      showHiddenEvents: o.showHiddenEvents,
      hideMembershipEvents: o.hideMembershipEvents,
      hideNickAvatarEvents: o.hideNickAvatarEvents,
    };
    const historyReplies = getShownHistoryReplies(room, timeline.linkedTimelines, filters);
    const historyStart = timeline.linkedTimelines
      .find((part) => part.getEvents().length > 0)
      ?.getEvents()[0];
    return {
      roomEntryCount: entries.length,
      renderableEventEntries: buildClassicRoomRowEntries(
        room,
        entries,
        historyReplies,
        filters,
        historyStart
      ),
    };
  }, [
    classic,
    o.hideMembershipEvents,
    o.hideNickAvatarEvents,
    o.ignoredUsersSet,
    o.showHiddenEvents,
    room,
    timeline,
  ]);
  const classicWindowRef = useRef<ClassicWindow>(undefined);
  const previousWindow = classic ? classicWindowRef.current : undefined;
  const windowTimeline = useMemo(() => {
    const range = placeClassicWindow(
      previousWindow,
      timeline,
      renderableEventEntries,
      roomEntryCount
    );
    return range === timeline.range ? timeline : { ...timeline, range };
  }, [previousWindow, renderableEventEntries, roomEntryCount, timeline]);
  useLayoutEffect(() => {
    const { range } = windowTimeline;
    classicWindowRef.current = classic
      ? {
          source: timeline.range,
          chain: timeline.linkedTimelines,
          range,
          firstRowId: renderableEventEntries[range.start]?.event.getId(),
        }
      : undefined;
    // The state follows a window that kept its first row, so pages from it start where it is.
    if (classic && range !== timeline.range) {
      const shown = timeline.range;
      setTimeline((current) => (current.range === shown ? { ...current, range } : current));
    }
  }, [
    classic,
    renderableEventEntries,
    setTimeline,
    timeline.linkedTimelines,
    timeline.range,
    windowTimeline,
  ]);
  const renderableEvents = useMemo(
    () => renderableEventEntries.map(({ event }) => event),
    [renderableEventEntries]
  );
  return { renderableEventEntries, renderableEvents, windowTimeline };
};

/**
 * Rows are priced by their content until measured (timelineRowEstimate). The Compact layout
 * prices room rows at one height, and a row the window does not know takes the comfortable one.
 */
const ROOM_ROW_ESTIMATE_PX = { compact: 96, comfortable: 68 } as const;
/**
 * Added to content-based room estimates, which are whole pixels and often exact. virtual-core
 * records a measured size only when it differs from the estimate, and the automatic fill reveals
 * the rows only once every mounted row is recorded; a row of zero estimated height would not
 * even mount to be measured.
 */
const ROOM_ROW_UNMEASURED_PX = 0.5;
const THREAD_ONE_LINE_ESTIMATE_PX = { compact: 28, comfortable: 30 } as const;
/** A turn's break (`TurnBreak`): its pill and the padding around it. */
const TURN_BREAK_ESTIMATE_PX = 42;
const SILENT_BREAK_ESTIMATE_PX = 26 + ROOM_ROW_UNMEASURED_PX;
const estimateSilentBreak = (event: MatrixEvent, above: MatrixEvent | undefined) =>
  SILENT_BREAK_ESTIMATE_PX +
  (above && !inSameDay(above.getTs(), event.getTs()) ? DAY_DIVIDER_ESTIMATE_PX : 0);
const isDatedFold = (state: MembershipFoldState | undefined) => !!state && 'runs' in state.fold;
const isUndatedBreak = (state: MembershipFoldState | undefined) =>
  state?.open === false && !isDatedFold(state);

const previousVisible = (
  get: (index: number) => MatrixEvent | undefined,
  index: number,
  hidden: (event: MatrixEvent) => boolean
) => {
  for (let i = index - 1; i >= 0; i -= 1) {
    const event = get(i);
    if (event && !hidden(event)) return event;
  }
  return undefined;
};

/**
 * The virtual list's row sizes and keys for this render. Room indexes follow the leading room
 * intro item when present, then count from the window's first row. Estimates read the newest rows
 * and window through refs so a widened window is priced consistently with the rows laid out.
 */
export const THREAD_LOAD_OLDER_KEY = '__thread_load_older__';
const THREAD_LOAD_OLDER_ESTIMATE_PX = 40;
export const ROOM_INTRO_KEY = '__room_intro__';
/** Height of `ExpandAllLine` (`paddingBlockStart` 4 px + 18 px button) in item 0. */
export const EXPAND_ALL_LINE_ESTIMATE_PX = 22;
// Non-integer so virtual-core records the first DOM measurement on mount.
const ROOM_LEADING_ESTIMATE_PX = EXPAND_ALL_LINE_ESTIMATE_PX + ROOM_ROW_UNMEASURED_PX;

export const timelineRowSizing = (o: {
  threadId?: string;
  compactLayout: boolean;
  inlinePastesByCaption?: NonNullable<TimelineMessageData['pasteAttachments']>['byCaption'];
  showThreadRepliesInRoom?: boolean;
  threadEvents?: MatrixEvent[];
  /** Whether index 0 of the thread virtualizer is the Load Older chip. */
  hasThreadLoadOlder?: boolean;
  /** Whether index 0 of the room virtualizer is the room start intro. */
  hasRoomIntro?: boolean;
  roomWindowRows?: MatrixEvent[];
  windowStart?: number;
  roomRowsRef?: MutableRefObject<MatrixEvent[]>;
  activeRangeRef?: MutableRefObject<Timeline['range']>;
  threadRecordMapRef?: MutableRefObject<ReadonlyMap<string, ThreadRecord>>;
  /** The open thread's folded turns: a break adds its height to its row, which it alone fills. */
  turnFolds?: ThreadTurnFoldView;
  silentRuns?: MembershipFoldView;
  /** The open thread's rows that show nothing: priced as nothing, like the size they then get. */
  hiddenIds?: ReadonlySet<string>;
  /** The room's folded membership runs, read through refs as the rows are. */
  membershipFoldsRef?: MutableRefObject<MembershipFoldView>;
  /** The room's list as it last rendered (`useMembershipFoldRowSizes`). */
  renderedRoomRowsRef?: MutableRefObject<RenderedRoomRows>;
  columnWidth?: number;
  wrapChars?: number;
  coarsePointer?: boolean;
  timelineSet?: Pick<EventTimelineSet, 'relations'>;
  getRowTimelineSet?: (event: MatrixEvent) => Pick<EventTimelineSet, 'relations'> | undefined;
  showToolCalls?: boolean;
  expandAll?: boolean;
  longTextCacheOwner?: object;
  urlPreviewCacheOwner?: object;
  matchMessageLink?: MessageRowEstimateOptions['matchMessageLink'];
}) => {
  const threadLeadingOffset = o.threadId && o.hasThreadLoadOlder ? 1 : 0;
  const roomLeadingOffset = !o.threadId && o.hasRoomIntro ? 1 : 0;
  const wrapChars = o.wrapChars ?? columnWrapCharsForWidth(o.columnWidth);
  const pastePx = (id: string) => (o.inlinePastesByCaption?.get(id)?.size ?? 0) * 155;
  const estimateSize = (index?: number): number => {
    if (!o.threadId) {
      if (roomLeadingOffset && index === 0) return ROOM_LEADING_ESTIMATE_PX;
      const rows = o.roomRowsRef?.current ?? EMPTY_EVENTS;
      const rowIndex = index === undefined ? undefined : index - roomLeadingOffset;
      const position =
        rowIndex === undefined ? undefined : (o.activeRangeRef?.current.start ?? 0) + rowIndex;
      const event = position === undefined ? undefined : rows[position];
      const breaks = o.membershipFoldsRef?.current.breaks;
      const membershipFold = event && breaks?.get(event.getId() ?? '');
      if (event && position !== undefined && membershipFold?.open === false) {
        const heldPx = o.renderedRoomRowsRef
          ? heldFoldHeight(o.renderedRoomRowsRef.current.sizes, membershipFold.fold)
          : 0;
        return heldPx > 0
          ? heldPx
          : 'runs' in membershipFold.fold
            ? estimateSilentBreak(
                event,
                previousVisible(
                  (i) => rows[i],
                  position,
                  (candidate) =>
                    !rowOwnsDate(candidate, isUndatedBreak(breaks?.get(candidate.getId() ?? '')))
                )
              )
            : TURN_BREAK_ESTIMATE_PX + ROOM_ROW_UNMEASURED_PX;
      }
      const breakPx = membershipFold ? TURN_BREAK_ESTIMATE_PX : 0;
      if (o.compactLayout)
        return ROOM_ROW_ESTIMATE_PX.compact + breakPx + pastePx(event?.getId() ?? '');
      if (!event || position === undefined) {
        return ROOM_ROW_ESTIMATE_PX.comfortable + ROOM_ROW_UNMEASURED_PX;
      }
      const threadBadge =
        !o.showThreadRepliesInRoom &&
        hasThreadReplies(o.threadRecordMapRef?.current.get(event.getId() ?? ''));
      return (
        estimateRoomRowHeight(event, rows[position - 1], {
          threadBadge,
          wrapChars,
          coarsePointer: o.coarsePointer,
          showToolCalls: o.showToolCalls,
          expandAll: o.expandAll,
          timelineSet: o.timelineSet,
          longTextCacheOwner: o.longTextCacheOwner,
          urlPreviewCacheOwner: o.urlPreviewCacheOwner,
          matchMessageLink: o.matchMessageLink,
        }) +
        ROOM_ROW_UNMEASURED_PX +
        breakPx +
        pastePx(event.getId() ?? '')
      );
    }
    if (threadLeadingOffset && index === 0) return THREAD_LOAD_OLDER_ESTIMATE_PX;
    const eventIndex = index === undefined ? undefined : index - threadLeadingOffset;
    const event = eventIndex === undefined ? undefined : o.threadEvents?.[eventIndex];
    if (!event) {
      return o.compactLayout
        ? THREAD_ONE_LINE_ESTIMATE_PX.compact
        : THREAD_ONE_LINE_ESTIMATE_PX.comfortable;
    }
    const id = event.getId() ?? '';
    const silentFold = o.silentRuns?.breaks.has(id);
    if (o.hiddenIds?.has(id)) return 0;
    const open = o.turnFolds?.breaks.get(id)?.open;
    if (open === false) return TURN_BREAK_ESTIMATE_PX;
    if (!silentFold && (reactionOrEditEvent(event) || isRowlessTimelineEvent(event))) return 0;
    const above = previousVisible(
      (i) => o.threadEvents?.[i],
      eventIndex ?? 0,
      (candidate) => {
        const candidateId = candidate.getId() ?? '';
        return (
          !!o.hiddenIds?.has(candidateId) ||
          o.turnFolds?.breaks.get(candidateId)?.open === false ||
          (!!silentFold && isRowlessTimelineEvent(candidate))
        );
      }
    );
    if (silentFold) return estimateSilentBreak(event, above);
    const row = estimateThreadRowHeight(event, above, {
      compact: o.compactLayout,
      wrapChars,
      coarsePointer: o.coarsePointer,
      showToolCalls: o.showToolCalls,
      timelineSet: o.getRowTimelineSet ? o.getRowTimelineSet(event) : o.timelineSet,
      longTextCacheOwner: o.longTextCacheOwner,
      urlPreviewCacheOwner: o.urlPreviewCacheOwner,
      matchMessageLink: o.matchMessageLink,
    });
    return row + pastePx(id) + (open ? TURN_BREAK_ESTIMATE_PX : 0);
  };
  const getItemKey = (index: number): string | number => {
    if (threadLeadingOffset && index === 0) return THREAD_LOAD_OLDER_KEY;
    if (roomLeadingOffset && index === 0) return ROOM_INTRO_KEY;
    const event = o.threadId
      ? o.threadEvents?.[index - threadLeadingOffset]
      : o.roomWindowRows?.[index - roomLeadingOffset];
    return (
      event?.getId() ??
      (o.threadId ? index - threadLeadingOffset : (o.windowStart ?? 0) + index - roomLeadingOffset)
    );
  };
  return { estimateSize, getItemKey };
};

const dividerStyle: CSSProperties = {
  display: 'grid',
  gridTemplateColumns: '1fr auto 1fr',
  alignItems: 'center',
  columnGap: config.space.S200,
  padding: `${config.space.S200} ${config.space.S400}`,
};

/** A date or unread separator: a label between two hairlines. */
function DividerLabel({
  label,
  unread = false,
  separatorRef,
}: {
  label: string;
  unread?: boolean;
  separatorRef?: Ref<HTMLDivElement>;
}) {
  const lineColor = unread ? color.Success.ContainerLine : color.SurfaceVariant.ContainerLine;
  const rule = <span style={{ height: 1, background: lineColor }} />;
  const labelColor = unread ? color.Success.Main : color.SurfaceVariant.OnContainer;
  return (
    <div ref={separatorRef} role="separator" style={{ ...dividerStyle, color: labelColor }}>
      {rule}
      <Text size="L400">{label}</Text>
      {rule}
    </div>
  );
}

function DayDivider({ ts }: { ts: number }) {
  const { t } = useTranslation();
  let label = timeDayMonthYear(ts);
  if (today(ts)) label = t('mindroomUi.threads.mindroomRoomTimeline.today');
  else if (yesterday(ts)) label = t('mindroomUi.threads.mindroomRoomTimeline.yesterday');
  return <DividerLabel label={label} />;
}

/** The "New messages" line above the first row the reader has not read. */
function UnreadDivider({ separatorRef }: { separatorRef: Ref<HTMLDivElement> }) {
  const { t } = useTranslation();
  return (
    <DividerLabel
      unread
      separatorRef={separatorRef}
      label={t('mindroomUi.threads.mindroomRoomTimeline.newMessages')}
    />
  );
}

/** A caption replaces the file content, not anything else attached to its timeline row. */
export const pasteFileOwnsRow =
  (context: {
    pinnedIds: ReadonlySet<string>;
    forksByPoint: ReadonlyMap<string, unknown>;
    threadBadges?: ReadonlyMap<string, ThreadRecord>;
    timelineSetFor: (event: MatrixEvent) => Pick<EventTimelineSet, 'relations'> | undefined;
  }) =>
  (id: string, file: MatrixEvent, caption: MatrixEvent): boolean => {
    const reply = genuineReplyEventId(file);
    const relation = file.getRelation();
    if (
      context.pinnedIds.has(id) ||
      context.forksByPoint.has(id) ||
      hasThreadReplies(context.threadBadges?.get(id)) ||
      (reply !== undefined && reply !== genuineReplyEventId(caption)) ||
      (relation &&
        (relation.rel_type !== RelationType.Thread || relation.event_id !== caption.threadRootId))
    )
      return true;

    // A missing relation index does not tell us the row has no reactions.
    const timelineSet = context.timelineSetFor(file);
    return !timelineSet?.relations || !!getEventReactions(timelineSet, id)?.getRelations().length;
  };

/**
 * Whether the approval, voice echo, reply card or model change plan or a plugin hides the row,
 * its sender is ignored, or it is redacted and hidden events are not shown. Callers handle
 * hiding by the title, secret request and turn fold plans.
 */
export const isTimelineRowHidden = (
  event: MatrixEvent,
  {
    messageData: { approvalTimeline, voiceTranscripts, replyCards, modelChanges, pasteAttachments },
    ignoredUsersSet,
    showHiddenEvents,
    isHiddenByPlugin = NEVER_HIDDEN,
  }: {
    messageData: Pick<TimelineMessageData, 'approvalTimeline' | 'voiceTranscripts'> &
      Partial<Pick<TimelineMessageData, 'modelChanges' | 'replyCards' | 'pasteAttachments'>>;
    ignoredUsersSet: ReadonlySet<string>;
    showHiddenEvents: boolean;
    isHiddenByPlugin?: (event: MatrixEvent) => boolean;
  }
): boolean => {
  const id = event.getId() ?? '';
  if (
    approvalTimeline.hiddenEventIds.has(id) ||
    voiceTranscripts.hiddenEventIds.has(id) ||
    !!pasteAttachments?.hiddenEventIds.has(id) ||
    !!modelChanges?.hiddenEventIds.has(id) ||
    !!replyCards?.hiddenEventIds.has(id)
  ) {
    return true;
  }
  const sender = event.getSender();
  if (sender && ignoredUsersSet.has(sender)) return true;
  if (event.isRedacted()) return !showHiddenEvents;
  return isHiddenByPlugin(event);
};

type TimelineRowContentProps = {
  tileKey: VirtualItem['key'];
  eventId: string;
  roomRowIndex: number | undefined;
  row: TimelineMessageRow | undefined;
  localDay: string;
  dayDividerTs: number | undefined;
  unreadDivider: boolean | undefined;
  unreadMarkerRef: Ref<HTMLDivElement>;
  messageData: TimelineMessageData;
  renderEvent: (row: TimelineMessageRow, data: TimelineMessageData) => ReactNode | null;
  rowDataRevision?: unknown;
  captureRowEvents?: RowEventCapture;
  liveExpansionCandidate?: boolean;
  turnBreakFold: ThreadTurnFold | undefined;
  turnBreakOpen: boolean | undefined;
  onToggleTurnFold: ((fold: ThreadTurnFold) => void) | undefined;
  silentRunFold: SilentRunFold | undefined;
  silentRunViewerId?: string;
  membershipFold: MembershipFold | undefined;
  membershipFoldOpen: boolean | undefined;
  onToggleMembershipFold: ((fold: MembershipFold) => void) | undefined;
  forkDividerNode: ReactNode;
  forkingDividerNode: ReactNode;
  forkDraftPrefixClassName: string | undefined;
};

const sameRow = (a: TimelineMessageRow | undefined, b: TimelineMessageRow | undefined): boolean => {
  if (a === b) return true;
  if (!a || !b) return false;
  const quiet = a.quietRun;
  const nextQuiet = b.quietRun;
  return (
    a.event === b.event &&
    a.eventId === b.eventId &&
    a.index === b.index &&
    a.timelineSet === b.timelineSet &&
    a.collapse === b.collapse &&
    a.highlighted === b.highlighted &&
    a.previousEventId === b.previousEventId &&
    quiet?.length === nextQuiet?.length &&
    // Run markers share the parent's timelineSet and never collapse or highlight.
    !quiet?.some((marker, index) => {
      const next = nextQuiet?.[index];
      return (
        marker.event !== next?.event ||
        marker.eventId !== next?.eventId ||
        marker.index !== next?.index
      );
    })
  );
};

function TimelineRowContent(p: TimelineRowContentProps) {
  const { row, turnBreakFold, membershipFold, captureRowEvents, tileKey } = p;
  const [rowScope] = useState<SecretRequestRowScope>(() => ({ mounted: true }));
  useLayoutEffect(() => {
    rowScope.mounted = true;
    // React tears a deleted row down before its lines. Only a whole-row deletion detaches them.
    return () => {
      rowScope.mounted = false;
    };
  }, [rowScope]);
  const secretRequestPlan = useContext(InlineSecretRequestsContext);
  const plannedSecrets = secretRequestPlan.byReply.get(p.eventId);
  useLayoutEffect(() => {
    if (plannedSecrets) {
      secretRequestPlan.drawn.reconcile(
        Array.from(plannedSecrets.values(), ({ eventId }) => eventId)
      );
    }
  }, [secretRequestPlan.drawn, plannedSecrets, row, p.rowDataRevision, p.renderEvent]);
  const renderMessage = (message: TimelineMessageRow) => {
    const rendered = p.renderEvent(message, p.messageData);
    if (rendered === null) return null;
    return (
      <>
        {p.forkDividerNode}
        {p.unreadDivider && <UnreadDivider separatorRef={p.unreadMarkerRef} />}
        {p.dayDividerTs !== undefined && <DayDivider ts={p.dayDividerTs} />}
        {p.forkDraftPrefixClassName ? (
          <div className={p.forkDraftPrefixClassName} data-fork-draft-prefix="true">
            {rendered}
          </div>
        ) : (
          rendered
        )}
        {p.forkingDividerNode}
      </>
    );
  };
  // MessageRowBoundary calls render in its child, not while we build its JSX.
  const content = p.silentRunFold ? (
    <>
      {p.dayDividerTs !== undefined && <DayDivider ts={p.dayDividerTs} />}
      <SilentRunBreak runs={p.silentRunFold.runs} viewerId={p.silentRunViewerId} />
    </>
  ) : row ? (
    <MessageRowBoundary
      render={() =>
        captureRowEvents
          ? captureRowEvents.run(tileKey, () => renderMessage(row))
          : renderMessage(row)
      }
    />
  ) : (
    captureRowEvents?.run(tileKey, () => null)
  );
  return (
    <div data-room-row-index={p.roomRowIndex}>
      {p.membershipFoldOpen === false && p.unreadDivider && (
        <UnreadDivider separatorRef={p.unreadMarkerRef} />
      )}
      {turnBreakFold ? (
        <TurnBreak
          count={turnBreakFold.count}
          open={p.turnBreakOpen!}
          onToggle={() => p.onToggleTurnFold?.(turnBreakFold)}
        />
      ) : membershipFold ? (
        <MembershipBreak
          summary={membershipFold.summary}
          open={p.membershipFoldOpen!}
          onToggle={() => p.onToggleMembershipFold?.(membershipFold)}
        />
      ) : undefined}
      <SecretRequestRowScopeContext value={rowScope}>{content}</SecretRequestRowScopeContext>
    </div>
  );
}

const MemoizedTimelineRowContent = memo(TimelineRowContent, (prev, next) => {
  // The open thread's revision does not track its fork parents' encryption or relations.
  if (next.row && next.messageData.forkPrefixEventIds?.has(next.row.eventId)) return false;
  for (const key in next) {
    const prop = key as keyof TimelineRowContentProps;
    if (prop === 'row' ? !sameRow(prev.row, next.row) : !Object.is(prev[prop], next[prop]))
      return false;
  }
  return true;
});

/**
 * The tiles of the rows the virtual list mounts. A row groups with the one above it and gets its
 * date and unread dividers from the fold over the mounted window (timelineRowFold); rows the
 * thread's plans hide, replies a plugin hides, ignored senders and redactions take no place in
 * that walk. A fork's divider goes above the row it names, before that row's own dividers; a fork
 * draft's divider goes under the row it names. A thread's folded turn hides its middle rows, and
 * the first of them draws the turn's break, open or not, above its own dividers. A closed fold of
 * the room's membership events is one row (`RoomRowProjection`), which draws its break under the
 * unread divider; an open one draws its break above its first row.
 */
export const renderTimelineTiles = (p: {
  virtualItems: VirtualItem[];
  threadId?: string;
  threadEvents?: MatrixEvent[];
  /** When set in a thread, index 0 renders this Load Older chip as a virtual tile. */
  threadLoadOlderNode?: ReactNode;
  /** When set in a room, index 0 renders the room start intro as a virtual tile. */
  roomIntroNode?: ReactNode;
  roomWindowRows?: MatrixEvent[];
  roomRowEntries?: TimelineEventEntry[];
  windowStart?: number;
  readUptoAbsoluteIndex?: number;
  ignoredUsersSet: Set<string>;
  showHiddenEvents: boolean;
  timelineSet: EventTimelineSet;
  focusItem: RoomTimelineFocusItem | undefined;
  messageData: TimelineMessageData;
  rowDataRevision?: unknown;
  captureRowEvents?: RowEventCapture;
  isLiveExpansionCandidate?: (eventId: string) => boolean;
  /** Whether a plugin's message renderer leaves the event without a row (pluginHiddenRows). */
  isHiddenByPlugin?: (event: MatrixEvent) => boolean;
  /** The same, of a loaded event by its ID: no row quotes such a message. */
  isHiddenByPluginId?: (eventId: string) => boolean;
  renderEvent: (row: TimelineMessageRow, data: TimelineMessageData) => ReactNode | null;
  /** Whether a row renders as a quiet marker line, which reply quotes look past. */
  isQuietMarkerRow: (
    event: MatrixEvent,
    data: TimelineMessageData,
    timelineSet: EventTimelineSet
  ) => boolean;
  /** Of those, whether it shows beside the quiet markers next to it, in one row. */
  joinsQuietMarkerRun?: (
    event: MatrixEvent,
    data: TimelineMessageData,
    timelineSet: EventTimelineSet
  ) => boolean;
  /** In a fork, the line between its parent's messages and its first row of its own (`index`). */
  forkDivider?: { index: number; node: ReactNode };
  /** In a fork draft, the line under its fork point (`index`), the last row it shows. */
  forkingDivider?: { index: number; node: ReactNode };
  /** In a fork draft, class styling each read-only parent context row above the fork divider. */
  forkDraftPrefixClassName?: string;
  /** The open thread's folded turns (`threadTurnFolds.ts`) and what their breaks do on a click. */
  turnFolds?: { view: ThreadTurnFoldView; toggle: (fold: ThreadTurnFold) => void };
  /** The room's folded membership runs (`membershipFolds.ts`) and what their breaks do on a click. */
  membershipFolds?: { view: MembershipFoldView; toggle: (fold: MembershipFold) => void };
  silentRuns?: MembershipFoldView;
  /** Receives the "New messages" line, so the timeline knows when it is in view. */
  unreadMarkerRef?: Ref<HTMLDivElement>;
  measureElement: (node: Element | null) => void;
}): ReactNode[] => {
  const { threadId, timelineSet, messageData, turnFolds, membershipFolds } = p;
  const now = new Date();
  const localDayKey = `${now.getFullYear()}-${now.getMonth()}-${now.getDate()}`;
  const unreadMarkerRef = p.unreadMarkerRef ?? null;
  const leadingNode = threadId ? p.threadLoadOlderNode : p.roomIntroNode;
  const leadingOffset = leadingNode ? 1 : 0;
  const getRowEvent = (index: number): MatrixEvent | undefined =>
    threadId ? p.threadEvents?.[index] : p.roomWindowRows?.[index];
  const foldAt = (event: MatrixEvent | undefined) =>
    (threadId ? p.silentRuns : membershipFolds?.view)?.breaks.get(event?.getId() ?? '');
  const getRoomAbsoluteIndex = (index: number): number | undefined => {
    let position = (p.windowStart ?? 0) + index;
    while (position >= 0) {
      const entry = p.roomRowEntries?.[position];
      if (!entry || !isSilentScheduledEvent(entry.event)) return entry?.absoluteIndex;
      // The negative index seeds the fold walk from above the window. Unlike an in-window
      // audit, a fold above it must be looked past to find the previous unread position.
      if (index >= 0) return undefined;
      position -= 1;
    }
    return undefined;
  };
  const isRowHidden = (event: MatrixEvent): boolean => {
    const audit = foldAt(event)?.fold;
    if (audit && 'runs' in audit) return false;
    const id = event.getId() ?? '';
    return (
      !!turnFolds?.view.hiddenIds.has(id) ||
      turnFolds?.view.breaks.get(id)?.open === false ||
      messageData.threadSummaryTimeline.hiddenEventIds.has(id) ||
      messageData.secretRequestTimeline.hiddenEventIds.has(id) ||
      isTimelineRowHidden(event, {
        messageData,
        ignoredUsersSet: p.ignoredUsersSet,
        showHiddenEvents: p.showHiddenEvents,
        isHiddenByPlugin: p.isHiddenByPlugin ?? NEVER_HIDDEN,
      })
    );
  };
  const rowContexts = foldTimelineRowContexts({
    indexes: p.virtualItems
      .filter((item) => item.index >= leadingOffset)
      .map((item) => item.index - leadingOffset),
    getEvent: getRowEvent,
    isSkipped: isRowHidden,
    isFoldBreak: (index) => foldAt(getRowEvent(index))?.open === false,
    isDatedFold: (index) => isDatedFold(foldAt(getRowEvent(index))),
    getDatedRowBeforeWindow: threadId
      ? undefined
      : () =>
          previousVisible(
            (i) => p.roomRowEntries?.[i]?.event,
            p.windowStart ?? 0,
            (event) => isRowHidden(event) || !rowOwnsDate(event, isUndatedBreak(foldAt(event)))
          ),
    getAbsoluteIndex: threadId ? undefined : getRoomAbsoluteIndex,
    readUptoAbsoluteIndex: threadId ? undefined : p.readUptoAbsoluteIndex,
    groupStartIndex: p.forkDivider?.index,
    isQuietMarker: (event) => p.isQuietMarkerRow(event, messageData, timelineSet),
    joinsQuietRun: p.joinsQuietMarkerRun
      ? (event) => p.joinsQuietMarkerRun!(event, messageData, timelineSet)
      : undefined,
  });

  const renderTile = (item: VirtualItem): ReactNode => {
    if (leadingOffset && item.index === 0) {
      return (
        <VirtualTile key={item.key} ref={p.measureElement} virtualItem={item}>
          {leadingNode}
        </VirtualTile>
      );
    }
    const eventIndex = item.index - leadingOffset;
    const event = getRowEvent(eventIndex);
    const id = event?.getId() ?? '';
    if (
      !event ||
      (item.size === 0 && (reactionOrEditEvent(event) || turnFolds?.view.hiddenIds.has(id)))
    ) {
      return p.captureRowEvents?.run(item.key, () => null) ?? null;
    }
    const context = rowContexts.get(eventIndex);
    const turnBreak = turnFolds?.view.breaks.get(id);
    const fold = foldAt(event);
    const silentRunFold = fold && 'runs' in fold.fold ? fold.fold : undefined;
    const membershipFold = fold && 'summary' in fold.fold ? fold.fold : undefined;
    let row: TimelineMessageRow | undefined;
    if (fold?.open !== false && context && !context.inQuietRun && !isRowlessTimelineEvent(event)) {
      const quietRun = context.quietRunIndexes?.flatMap((index): TimelineMessageRow[] => {
        const marker = getRowEvent(index);
        const eventId = marker?.getId();
        return marker && eventId
          ? [{ eventId, event: marker, index, timelineSet, collapse: false, highlighted: false }]
          : [];
      });
      row = {
        eventId: id,
        event,
        index: eventIndex,
        timelineSet,
        collapse: context.collapse,
        highlighted: p.focusItem?.eventId === id && p.focusItem.highlight,
        previousEventId: replyNeedingNoQuote(
          event,
          context.inPlaceReplyEventId,
          (replyId) =>
            (p.isHiddenByPluginId ?? NEVER_HIDDEN)(replyId) ||
            messageData.voiceTranscripts.hiddenEventIds.has(replyId) ||
            captionShowsHiddenPaste(messageData.pasteAttachments, id, replyId)
        ),
        quietRun,
      };
    }
    const forkingHere =
      p.forkingDivider !== undefined &&
      (p.forkingDivider.index === eventIndex ||
        !!context?.quietRunIndexes?.includes(p.forkingDivider.index));
    return (
      <VirtualTile key={item.key} ref={p.measureElement} virtualItem={item}>
        <MemoizedTimelineRowContent
          tileKey={item.key}
          eventId={id}
          roomRowIndex={threadId ? undefined : eventIndex}
          row={row}
          messageData={messageData}
          renderEvent={p.renderEvent}
          rowDataRevision={p.rowDataRevision}
          captureRowEvents={p.captureRowEvents}
          liveExpansionCandidate={row && p.isLiveExpansionCandidate?.(id)}
          unreadMarkerRef={unreadMarkerRef}
          unreadDivider={context?.unreadDivider}
          localDay={localDayKey}
          dayDividerTs={context?.dayDivider ? event.getTs() : undefined}
          turnBreakFold={turnBreak?.fold}
          turnBreakOpen={turnBreak?.open}
          onToggleTurnFold={turnBreak ? turnFolds?.toggle : undefined}
          silentRunFold={silentRunFold}
          silentRunViewerId={silentRunFold ? timelineSet.room?.myUserId : undefined}
          membershipFold={membershipFold}
          membershipFoldOpen={membershipFold ? fold?.open : undefined}
          onToggleMembershipFold={membershipFold ? membershipFolds?.toggle : undefined}
          forkDividerNode={p.forkDivider?.index === eventIndex ? p.forkDivider.node : undefined}
          forkingDividerNode={forkingHere ? p.forkingDivider?.node : undefined}
          forkDraftPrefixClassName={p.forkDraftPrefixClassName}
        />
      </VirtualTile>
    );
  };
  return p.virtualItems.map(renderTile);
};
