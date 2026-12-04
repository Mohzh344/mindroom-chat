import {
  useEffect,
  useLayoutEffect,
  useRef,
  type Dispatch,
  type MutableRefObject,
  type RefObject,
  type SetStateAction,
} from 'react';
import {
  EventStatus,
  MatrixEventEvent,
  RelationType,
  type EventTimeline,
  type MatrixClient,
  type MatrixEvent,
  type Room,
} from 'matrix-js-sdk';
import { isZeroReplyStandaloneThreadRootEvent } from '../event-store/threads/compactThreadRootData';
import type { ThreadFilterState } from '../event-store/threads/roomThreadOverviewModel';
import { DIRECT_ROOM_TIMELINE_FILTER_STATE } from '../event-store/timeline/roomTimelineViewState';
import { isThreadOnlyRoomActivity } from '../event-store/threads/threadRenderUtils';
import type { ThreadSummaryWriter } from '../event-store/threads/threadSummaryState';
import { eventBelongsToThread } from '../event-store/threads/threadUtils';
import type { ThreadRecord } from '../event-store/threads/types';
import { useLiveEventArrive } from '../event-store/timeline/roomLiveEventArrive';
import {
  isSilentScheduledContent,
  isSilentScheduledEvent,
  SILENT_SCHEDULE_RUN_EVENT_TYPE,
} from '../matrix/protocol/silentScheduleRun';
import { isRenderableEvent } from '../event-store/timeline/roomTimelineEvents';
import {
  getRoomUnreadInfo,
  type RoomUnreadInfo,
  type Timeline,
} from '../event-store/timeline/timelinePagination';
import {
  isScrollNearBottom,
  shouldAutoScrollThreadOnLiveEvent,
} from '../event-store/timeline/timelineScrollUtils';
import {
  getLatestThreadSummaryInfoFromEventSources,
  getThreadSummaryInfosFromEventSources,
  isThreadSummaryEvent,
} from '../matrix/protocol/threadSummary';
import { useLatestRef } from '../lib/hooks/useLatestRef';
import { usePanePaused } from '../lib/hooks/usePaneCollapsed';
import { hasOwnTerminalStreamMetadata } from '../matrix/protocol/aiRun';
import {
  markMainTimelineAsRead,
  markShownThreadRepliesAsRead,
} from '../notifications/readReceipts';
import type { ScrollToBottomState } from './roomFocusScrollController';
import { useRoomLocalEchoRefresh } from './roomLocalEchoRefresh';
import { isNearLatestEnd } from './roomTimelineScroll';
import { getLiveCollapsibleMessageExpandId } from './threadCollapsibleMessages';
import { useReaderSees } from './useReaderSees';

type LiveRenderOptions = {
  /** The newest "at bottom" state (Jump to Latest hidden); it follows the scroll with a delay. */
  atBottomRef: MutableRefObject<boolean>;
  /** The newest answer to whether the mounted window reaches the live end. */
  atLiveEndRef: MutableRefObject<boolean>;
  effectiveThreadFilterState?: ThreadFilterState;
  /** The reader sends private read receipts. */
  readonly hideActivity: boolean;
  /**
   * Whether a message arriving where the reader watches reads the room's main timeline. Compact
   * never does, also while a room without a thread shows its timeline under the bar. Default true.
   */
  readonly readsMainTimeline?: boolean;
  readonly hideMembershipEvents: boolean;
  readonly hideNickAvatarEvents: boolean;
  ignoredUsersSet: Set<string>;
  /** A long message marked here opens expanded once. */
  markLiveExpansionCandidate: (eventId: string) => void;
  /** Whether the room's newest row is its first, so a live row is followed at the top. */
  latestAtTopRef?: MutableRefObject<boolean>;
  /**
   * Brings the view to a room row the reader just sent, from wherever they are (Jump to Latest
   * when the window has left the live end).
   */
  onOwnSend?: () => void;
  mx: MatrixClient;
  normalThreadRecordMap?: ReadonlyMap<string, ThreadRecord>;
  onStoreThreadSummary: ThreadSummaryWriter;
  paginatingBackRef?: RefObject<boolean>;
  room: Room;
  /** The displayed room chain, including a detached historical window. */
  roomTimelines?: readonly EventTimeline[];
  roomThreadFilterActive?: boolean;
  scrollRef: RefObject<HTMLDivElement | null>;
  /** The shared bottom-pin request, applied by the scroll controller at its next commit. */
  scrollToBottomRef: MutableRefObject<ScrollToBottomState>;
  /** Adds events to the open thread's rows. */
  setSupplementalThreadEvents?: (expectedThreadId: string, events: MatrixEvent[]) => void;
  observeLiveTail?: (threadId: string) => void;
  notifyThreadEventsChanged?: () => void;
  setTimeline: Dispatch<SetStateAction<Timeline>>;
  setUnreadInfo?: Dispatch<SetStateAction<RoomUnreadInfo | undefined>>;
  showHiddenEvents: boolean;
  /** The room's mounted rows, when they hold its threads' replies (the classic view). */
  classicRows?: () => MatrixEvent[];
  /** Event ID to row index for the open thread's own rows, excluding the fork prefix. */
  threadEventIndexMapRef?: MutableRefObject<Map<string, number>>;
  /** The open thread's root, or `undefined` in the room view. */
  threadId?: string;
  threadResolutionMap?: Map<string, { isResolved: boolean }>;
  /**
   * This render's value of `atLiveEndRef`. The handlers below always run as of the newest render,
   * so the two never differ there; they read the ref.
   */
  timelineAtLiveEnd: boolean;
  unreadInfo?: RoomUnreadInfo;
};

/** An edit changes a row that is already there; it never becomes a row of its own. */
const isEdit = (event: MatrixEvent): boolean =>
  event.getRelation()?.rel_type === RelationType.Replace;

/** Measured now, not taken from the "at bottom" state, which lags behind the reader's scroll. */
const isNearBottomNow = (area: HTMLElement): boolean =>
  isScrollNearBottom({
    scrollHeight: area.scrollHeight,
    scrollTop: area.scrollTop,
    clientHeight: area.clientHeight,
  });

/** Calls `onClear` once the event's content can be read: now, or when it is decrypted. */
const whenDecrypted = (event: MatrixEvent, onClear: () => void): void => {
  if (event.isEncrypted() && event.getClearContent() === null) {
    event.once(MatrixEventEvent.Decrypted, () => {
      if (!event.isDecryptionFailure()) onClear();
    });
    return;
  }
  onClear();
};

/**
 * Whether `event` changes what the open thread shows: its root, a reply in it, or an event
 * related to one of its rows (a reaction or an edit).
 */
const touchesOpenThread = (
  event: MatrixEvent,
  threadId: string,
  rowIndexById: ReadonlyMap<string, number>
): boolean => {
  if (eventBelongsToThread(event, threadId)) return true;
  const relation = event.getRelation();
  if (relation?.rel_type === RelationType.Thread) return false;
  const targetId = relation?.event_id;
  return !!targetId && rowIndexById.has(targetId);
};

/**
 * Paints what arrives while a room or one of its threads is open: local echoes of the reader's
 * sends, synced messages, edits, reactions, redactions, thread replies and thread summaries.
 * Each arrival may repaint the room window or grow it by the new row, add a pending reply to
 * the open thread, ask for a bottom pin when the reader follows the live end, open a long
 * message expanded once, store a thread summary, and send a read receipt or record where the
 * unread part starts. Storing events is the sync engine's job; nothing here writes them.
 *
 * RoomTimeline calls it after every other hook that listens to the room, so that its timeline
 * listener is the room's last one. The two shared listener hooks register once per room and
 * always call the handlers of the newest render.
 */
const EMPTY_MAP = new Map<never, never>();

const needsAuditDecryption = (event: MatrixEvent) =>
  isSilentScheduledContent(event.getWireContent?.()) &&
  event.isEncrypted() &&
  !event.getClearContent();

export const useRoomLiveRenderController = (o: LiveRenderOptions): void => {
  const {
    atBottomRef,
    atLiveEndRef,
    hideActivity,
    mx,
    room,
    roomTimelines,
    scrollRef,
    scrollToBottomRef,
    threadId,
  } = o;
  // Automatic read receipts wait until the reader sees the timeline (`useReaderSees`).
  const readerSees = useReaderSees();
  const paused = usePanePaused();
  const pausedRef = useRef(paused);
  pausedRef.current = paused;
  const dirtyRepaintRef = useRef(false);
  const dirtyGrowRef = useRef(0);
  const { setTimeline } = o;
  const connectedRoom = useRef<Room>(undefined);
  useLayoutEffect(() => {
    if (threadId) return;
    // SDK rows can change while Activity has disconnected the live listeners.
    if (connectedRoom.current === room) setTimeline((current) => ({ ...current }));
    connectedRoom.current = room;
  }, [room, setTimeline, threadId]);

  // A reply decrypted after the reader left its thread was not watched there.
  const openThreadIdRef = useLatestRef(threadId);

  // Same rows, same range, new object: whatever derives from the window computes again. A
  // repaint never touches the range, which another hook may have just changed (a removed row).
  const repaint = () => {
    if (pausedRef.current) {
      dirtyRepaintRef.current = true;
      return;
    }
    setTimeline((current) => ({ ...current }));
  };

  useLayoutEffect(() => {
    if (paused || (!dirtyRepaintRef.current && dirtyGrowRef.current === 0)) return;
    const growth = dirtyGrowRef.current;
    dirtyRepaintRef.current = false;
    dirtyGrowRef.current = 0;
    setTimeline((current) =>
      growth > 0
        ? { ...current, range: { start: current.range.start, end: current.range.end + growth } }
        : { ...current }
    );
  }, [paused, setTimeline]);

  // The window takes in rows that arrived at its end.
  const grow = (count = 1) => {
    if (pausedRef.current) {
      dirtyGrowRef.current += count;
      return;
    }
    o.setTimeline((current) => ({
      ...current,
      range: { start: current.range.start, end: current.range.end + count },
    }));
  };

  const requestBottomPin = (smooth: boolean) => {
    const request = scrollToBottomRef.current;
    request.count += 1;
    request.smooth = smooth;
  };

  const isThreadActivity = (event: MatrixEvent, openThreadId: string): boolean =>
    touchesOpenThread(event, openThreadId, o.threadEventIndexMapRef?.current ?? EMPTY_MAP);

  // Open-time backfill must never get here: a row mounted expanded and folded later would move
  // the reader's scroll position.
  const markExpandOnce = (event: MatrixEvent) => {
    const expandId = getLiveCollapsibleMessageExpandId({
      mEvent: event,
      room,
      threadId,
      threadFilterState: o.effectiveThreadFilterState ?? DIRECT_ROOM_TIMELINE_FILTER_STATE,
      threadResolutionMap: o.threadResolutionMap ?? EMPTY_MAP,
      threadRecordMap: o.normalThreadRecordMap ?? EMPTY_MAP,
      ignoredUsersSet: o.ignoredUsersSet,
      showHiddenEvents: o.showHiddenEvents,
      hideMembershipEvents: o.hideMembershipEvents,
      hideNickAvatarEvents: o.hideNickAvatarEvents,
    });
    if (expandId) o.markLiveExpansionCandidate(expandId);
  };

  // Not live: history pages, cache restores, roots a thread list adds and pending local echoes.
  // Only a send still on its way is painted, so that it shows before the server confirms it.
  const paintPendingSend = (event: MatrixEvent) => {
    if (!event.isSending()) return;
    if (threadId) {
      if (!isThreadActivity(event, threadId)) return;
      if (!isEdit(event)) o.setSupplementalThreadEvents?.(threadId, [event]);
      o.notifyThreadEventsChanged?.();
      return;
    }
    // A new top-level message shows as a thread card at once in the compact view.
    if (isZeroReplyStandaloneThreadRootEvent(event)) repaint();
  };

  const paintThreadArrival = (event: MatrixEvent, openThreadId: string) => {
    if (!isThreadActivity(event, openThreadId)) return;
    const atLiveEnd = atLiveEndRef.current;
    if (!isEdit(event)) o.setSupplementalThreadEvents?.(openThreadId, [event]);
    if (atLiveEnd && eventBelongsToThread(event, openThreadId)) o.observeLiveTail?.(openThreadId);
    o.notifyThreadEventsChanged?.();

    const area = scrollRef.current;
    if (!area) return;
    const nearBottom = isNearBottomNow(area);
    const relationType = event.getRelation()?.rel_type;
    if (
      shouldAutoScrollThreadOnLiveEvent({
        relationType,
        isNearBottom: nearBottom,
        isTimelineAtLiveEnd: atLiveEnd,
      })
    ) {
      requestBottomPin(true);
    } else if (atLiveEnd && nearBottom) {
      // A reply streams in as edits: hold the reader at the bottom without an animation.
      requestBottomPin(false);
    }
  };

  // The SDK redacts its own copy of a thread's row and moves it out of the thread, but the rows
  // can hold another copy of it (a page the open fetched again, with its edit applied), which
  // kept its text. The redacted copy replaces it.
  const showThreadRedaction = (redaction: MatrixEvent, openThreadId: string) => {
    const targetId = redaction.getAssociatedId();
    if (!targetId || !o.threadEventIndexMapRef?.current.has(targetId)) return;
    const target = room.findEventById(targetId);
    if (target?.isRedacted()) o.setSupplementalThreadEvents?.(openThreadId, [target]);
  };

  const storeThreadSummary = (event: MatrixEvent) => {
    const rootId = event.threadRootId;
    if (!rootId || !isThreadSummaryEvent(event)) return;
    const summary = getLatestThreadSummaryInfoFromEventSources([event]);
    if (!summary?.summaryText) return;
    const thread = room.getThread(rootId);
    o.onStoreThreadSummary(
      rootId,
      summary,
      ...getThreadSummaryInfosFromEventSources(thread?.events, thread?.timeline)
    );
  };

  // The classic view shows a thread's replies among the room's rows: a reader who follows its
  // live end there reads a reply that arrives, or one whose stream finishes, as they would in the
  // open thread, measured when the reply can be read.
  const readClassicReply = (reply: MatrixEvent) => {
    if (!o.classicRows) return;
    whenDecrypted(reply, () => {
      const area = scrollRef.current;
      if (!reply.threadRootId || openThreadIdRef.current || !area || !atLiveEndRef.current) return;
      if (!atBottomRef.current || !readerSees()) return;
      if (!isNearLatestEnd(area, !!o.latestAtTopRef?.current)) return;
      const shown = isRenderableEvent(
        reply,
        room,
        undefined,
        o.ignoredUsersSet,
        o.showHiddenEvents,
        o.hideMembershipEvents,
        o.hideNickAvatarEvents,
        true
      );
      if (shown) void markShownThreadRepliesAsRead(mx, room.roomId, [reply], hideActivity);
    });
  };

  // A thread nobody opened keeps its replies' edits out of its timeline until it loads, so no
  // edit arrives here: the SDK only applies it to the reply. A mounted reply whose stream it
  // finishes is read up to that edit.
  const readClassicFinishedReply = useLatestRef((reply: MatrixEvent) => {
    const edit = reply.replacingEvent();
    if (reply.getRoomId() !== room.roomId || !edit) return;
    if (!hasOwnTerminalStreamMetadata(edit.getContent())) return;
    if (o.classicRows?.().includes(reply)) readClassicReply(reply);
  });
  const { classicRows } = o;
  useEffect(() => {
    if (!classicRows) return undefined;
    const onReplaced = (reply: MatrixEvent) => readClassicFinishedReply.current(reply);
    mx.on(MatrixEventEvent.Replaced, onReplaced);
    return () => {
      mx.removeListener(MatrixEventEvent.Replaced, onReplaced);
    };
  }, [classicRows, mx, readClassicFinishedReply]);

  const paintRoomArrival = (event: MatrixEvent, timeline: EventTimeline | undefined) => {
    if (isThreadOnlyRoomActivity(room, event)) {
      // A thread's card changes, but no room row comes in (the classic view's thread reply rows
      // enter the window through the hook that keeps the newest row).
      storeThreadSummary(event);
      repaint();
      if (atBottomRef.current && atLiveEndRef.current) requestBottomPin(true);
      if (!isEdit(event)) readClassicReply(event);
      return;
    }

    const atLiveEnd = atLiveEndRef.current;
    // A thread's own timeline takes its root too, when a thread list or a sync gap's catch-up
    // loads the thread: the root's row came with the room's timeline, if at all, and must not
    // count twice, or the window would end past the rows and fall back to the newest ones.
    const onThreadTimeline =
      !!timeline && timeline.getTimelineSet() !== room.getUnfilteredTimelineSet();
    const isRoomRow =
      !onThreadTimeline &&
      isRenderableEvent(
        event,
        room,
        threadId,
        o.ignoredUsersSet,
        o.showHiddenEvents,
        o.hideMembershipEvents,
        o.hideNickAvatarEvents
      );
    // Measured at this moment, so that a streamed edit cannot hold a reader at the bottom who
    // has just scrolled away.
    const area = scrollRef.current;
    const followsLiveEnd =
      atLiveEnd && !!area && isNearLatestEnd(area, !!o.latestAtTopRef?.current);
    if (followsLiveEnd && atBottomRef.current && readerSees()) {
      if (o.readsMainTimeline !== false) void markMainTimelineAsRead(mx, room.roomId, hideActivity);
    } else if (isRoomRow) {
      const marker = getRoomUnreadInfo(room);
      if (marker && marker.readUptoEventId !== o.unreadInfo?.readUptoEventId) {
        o.setUnreadInfo?.(marker);
      }
    }

    if (!atLiveEnd || !isRoomRow) {
      repaint();
      return;
    }
    // A filtered overview already holds every matching row, so its range stays.
    if (o.roomThreadFilterActive) repaint();
    else grow();
    if (followsLiveEnd) requestBottomPin(true);
  };

  const followedSendsRef = useRef(new WeakSet<MatrixEvent>());

  useRoomLocalEchoRefresh(room, (event, { initial }) => {
    if (isSilentScheduledEvent(event)) return;
    repaint();
    // A message the reader sends in the room shows at once, wherever they were in it: its first
    // report, before its row renders, takes the view there (`onOwnSend`), and the New Messages
    // line of what came while they were away goes, as that is now in view above it. Reactions,
    // edits and deletions are no rows of their own and leave the view where it is.
    const ownRoomRow =
      initial &&
      !threadId &&
      event.isSending() &&
      isRenderableEvent(
        event,
        room,
        undefined,
        o.ignoredUsersSet,
        o.showHiddenEvents,
        o.hideMembershipEvents,
        o.hideNickAvatarEvents
      );
    if (ownRoomRow && o.onOwnSend) {
      followedSendsRef.current.add(event);
      o.setUnreadInfo?.(undefined);
      o.onOwnSend();
      return;
    }
    // It also reads the room up to it. Its server echo replaces the pending row instead of
    // arriving live, so the arrival above never sends that receipt, and a message that came
    // while the reader then scrolled away would get the New Messages line above their own. A
    // send the view followed counts before the at-bottom state catches up.
    const sent = event.status === null || event.status === EventStatus.SENT;
    const followed = followedSendsRef.current.has(event);
    if (!initial && sent && !threadId && (followed || atBottomRef.current) && readerSees()) {
      void markMainTimelineAsRead(mx, room.roomId, hideActivity);
    }
    // Only the first report of a pending thread reply pins, before its row renders, so the pin
    // follows the growth. Status changes (sent, failed, cancelled) only repaint.
    if (!initial || !threadId || !event.isSending() || !isThreadActivity(event, threadId)) return;
    const area = scrollRef.current;
    if (!area) return;
    if (
      shouldAutoScrollThreadOnLiveEvent({
        relationType: event.getRelation()?.rel_type,
        isNearBottom: isNearBottomNow(area),
        isTimelineAtLiveEnd: atLiveEndRef.current,
      })
    ) {
      requestBottomPin(true);
    }
  });

  const pendingAuditRows = useRef(new WeakMap<MatrixEvent, 'tail' | 'backfill' | 'initial'>());
  const initialAuditScan = useRef<Room>(undefined);
  const requestAuditDecryption = useLatestRef((event: MatrixEvent, takeInAtTail: boolean) => {
    if (!needsAuditDecryption(event) || pendingAuditRows.current.get(event) === 'initial') return;
    if (takeInAtTail) pendingAuditRows.current.set(event, 'tail');
    void mx.decryptEventIfNeeded(event).catch(() => undefined);
  });
  const paintAudits = useLatestRef((events: MatrixEvent[], takeInAtTail: boolean) => {
    const count = events.filter(
      (event) =>
        event.getType() === SILENT_SCHEDULE_RUN_EVENT_TYPE &&
        isRenderableEvent(event, room, undefined, o.ignoredUsersSet, false, false, false)
    ).length;
    if (!count) return;
    // Take in the new row without following it or changing the unread marker.
    if (takeInAtTail && atLiveEndRef.current && !o.roomThreadFilterActive) grow(count);
    else repaint();
  });
  useEffect(() => {
    if (threadId) return undefined;
    const onDecrypted = (event: MatrixEvent) => {
      if (
        event.getType() === SILENT_SCHEDULE_RUN_EVENT_TYPE &&
        event.getRoomId() === room.roomId &&
        room.getUnfilteredTimelineSet().findEventById(event.getId() ?? '') === event
      ) {
        const placement = pendingAuditRows.current.get(event);
        if (placement === 'initial') return;
        pendingAuditRows.current.delete(event);
        // The pager will paint these rows when the entire page finishes decrypting. Painting
        // sooner can grow the window before the pager shifts it by the prepended rows.
        if (placement === 'backfill' && o.paginatingBackRef?.current) return;
        paintAudits.current([event], placement === 'tail');
      }
    };
    mx.on?.(MatrixEventEvent.Decrypted, onDecrypted);
    return () => {
      mx.removeListener?.(MatrixEventEvent.Decrypted, onDecrypted);
    };
  }, [mx, o.paginatingBackRef, paintAudits, room, threadId]);

  useEffect(() => {
    // These ciphertext events never reach a row that would ask for their decryption.
    if (threadId || !roomTimelines?.length) return undefined;
    const initial = initialAuditScan.current !== room && atLiveEndRef.current;
    initialAuditScan.current = room;
    const placements = pendingAuditRows.current;
    const batch = roomTimelines
      .flatMap((part) => part.getEvents())
      .filter((event) => needsAuditDecryption(event) && !placements.has(event));
    if (!batch.length) return undefined;
    batch.forEach((event) => placements.set(event, 'initial'));
    let cancelled = false;
    const releaseBatch = () =>
      batch.forEach((event) => {
        if (placements.get(event) !== 'initial') return;
        // A failed attempt has m.bad.encrypted clear content but still needs a later key.
        if (initial && (!event.getClearContent() || event.isDecryptionFailure())) {
          placements.set(event, 'tail');
        } else placements.delete(event);
      });
    void Promise.allSettled(batch.map((event) => mx.decryptEventIfNeeded(event))).then(() => {
      if (cancelled) return;
      releaseBatch();
      paintAudits.current(batch, initial);
    });
    return () => {
      cancelled = true;
      releaseBatch();
    };
  }, [atLiveEndRef, mx, paintAudits, room, roomTimelines, threadId]);

  useLiveEventArrive(room, (event, { liveEvent, timeline, toStartOfTimeline }) => {
    if (isSilentScheduledEvent(event)) {
      if (!threadId) {
        const inRoom = !timeline || timeline.getTimelineSet() === room.getUnfilteredTimelineSet();
        const atTail = inRoom && liveEvent && !toStartOfTimeline;
        if (inRoom && toStartOfTimeline && o.paginatingBackRef?.current)
          pendingAuditRows.current.set(event, 'backfill');
        if (atTail) paintAudits.current([event], true);
        requestAuditDecryption.current(event, atTail);
      }
      return;
    }
    if (!liveEvent) {
      paintPendingSend(event);
      return;
    }
    markExpandOnce(event);
    if (event.isRedaction()) {
      if (threadId) {
        showThreadRedaction(event, threadId);
        o.notifyThreadEventsChanged?.();
      } else repaint();
      return;
    }
    if (threadId) paintThreadArrival(event, threadId);
    else paintRoomArrival(event, timeline);
  });
};
