import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { EventTimelineSet, MatrixEvent, Room } from 'matrix-js-sdk';
import type { Virtualizer } from '@tanstack/react-virtual';
import { useThreadApprovals } from '../approvals/ThreadApprovalProvider';
import { isEventStreaming } from '../event-store/threads/useThreadStreamingState';
import type { ThreadBackgroundState } from '../matrix/protocol/threadBackgroundJobs';
import { getEventReactions, reactionOrEditEvent } from '../matrix/room';
import { CHAT_UI_ACTION_KEY } from '../matrix/protocol/chatUiProtocol';
import { readTriggerHealth } from '../matrix/protocol/triggerHealth';
import type { ClientConfig } from '../config/useClientConfig';
import { pickRenderer } from '../plugins/messageRenderers';
import { usePluginClientConfig } from '../plugins/pluginConfig';
import { getAiRunInfo } from '../matrix/protocol/aiRun';
import {
  readInteractiveQuestion,
  readRoomQuestionAnswer,
} from '../matrix/protocol/interactiveQuestion';
import {
  MINDROOM_SECRET_REQUEST_KEY,
  effectiveSecretRequestStatus,
  parseSecretRequestContent,
} from '../matrix/protocol/secretRequest';
import {
  planThreadTurnFolds,
  threadRowAuthor,
  viewThreadTurnFolds,
  type ThreadTurnFold,
  type ThreadTurnFoldView,
} from './threadTurnFolds';
import { isRowlessTimelineEvent } from '../event-store/timeline/timelineRowTypes';

type TurnRowContext = {
  room: Room;
  timelineSet: EventTimelineSet;
  getContent: (event: MatrixEvent) => Record<string, unknown>;
  /** The thread's approvals that wait for a decision (ThreadApprovalProvider). */
  pendingApprovalIds: ReadonlySet<string> | undefined;
  viewerId: string | undefined;
  now: number;
};

/**
 * Whether a thread row keeps its turn unfolded (`ThreadTurnRules.holdsTurn`): it cannot tell who
 * wrote it, it is an approval or a secret request that waits for the reader, an agent's reply
 * that says it streams, or an agent's question no reaction answered.
 */
export const turnRowWaits = (
  event: MatrixEvent,
  { room, timelineSet, getContent, pendingApprovalIds, viewerId, now }: TurnRowContext
): boolean => {
  const eventId = event.getId() ?? '';
  const author = threadRowAuthor(event);
  if (author === 'unknown') return true;
  if (pendingApprovalIds?.has(eventId)) return true;
  if (MINDROOM_SECRET_REQUEST_KEY in event.getOriginalContent()) {
    const request = parseSecretRequestContent(getContent(event));
    if (request && effectiveSecretRequestStatus(request, now) === 'pending') return true;
  }
  if (author !== 'agent') return false;
  // A reply that says it streams has not finished: its turn folds once it says it ended.
  // One whose writer died mid-stream keeps holding: its turn shows whole, as without folds.
  if (isEventStreaming(event, getEventReactions(timelineSet, eventId), timelineSet)) return true;
  // A question waits until a reaction answers it, as its card reads it (QuestionCard), whatever
  // the person wrote since.
  const question = readInteractiveQuestion(getContent(event), event.getOriginalContent());
  return !!question && !readRoomQuestionAnswer(room, eventId, question, viewerId);
};

/**
 * Whether a row can answer its turn (`ThreadTurnRules.isAnswer`): an agent's message, as it shows
 * now, that is not redacted, not a notice and not a quiet marker.
 */
export const isTurnAnswer = (
  event: MatrixEvent,
  getContent: (event: MatrixEvent) => Record<string, unknown>,
  isQuietMarker: (event: MatrixEvent) => boolean
): boolean =>
  threadRowAuthor(event) === 'agent' &&
  !event.isRedacted() &&
  !isQuietMarker(event) &&
  getContent(event).msgtype !== 'm.notice';

const ATTACHMENT_MSGTYPES: readonly unknown[] = ['m.image', 'm.file', 'm.video', 'm.audio'];

/**
 * How well a row answers its turn (`ThreadTurnRules.answerRank`), as it shows now: 0 a reply
 * that carries its run's metadata, 1 another message, 2 an attachment.
 */
export const turnAnswerRank = (
  event: MatrixEvent,
  getContent: (event: MatrixEvent) => Record<string, unknown>
): 0 | 1 | 2 => {
  const content = getContent(event);
  if (getAiRunInfo(content)) return 0;
  return ATTACHMENT_MSGTYPES.includes(content.msgtype) ? 2 : 1;
};

/** How MindRoom marks a message that wakes an agent from outside the thread. */
const WAKE_UP_KINDS =
  /^(scheduled|silent_scheduled|external_trigger|reactive_trigger|hook_dispatch)$/;

/**
 * Whether a row starts its turn (`ThreadTurnRules.startsTurn`): a person's message, or MindRoom's
 * wake-up, rowless or hidden too: a schedule, an external trigger, a hook's dispatch, a plugin's
 * relay for a person (a comment on a document). A job's follow-up posts nothing: it stays in turn.
 */
export const startsTurn = (event: MatrixEvent): boolean => {
  // As sent: an edit does not move a turn's start, nor start one.
  if (reactionOrEditEvent(event)) return false;
  const content = event.getOriginalContent();
  const kind = content['com.mindroom.source_kind'];
  if (typeof kind === 'string') {
    const relay = kind === 'hook' && 'com.mindroom.original_sender' in content;
    if (relay || WAKE_UP_KINDS.test(kind)) return true;
  }
  return !isRowlessTimelineEvent(event) && threadRowAuthor(event) === 'person';
};

/**
 * Whether a row stays visible in a folded turn (`ThreadTurnRules.keepsRow`): plugin cards,
 * notices with buttons, and agent trigger health notices.
 */
export const isTurnCard = (
  event: MatrixEvent,
  content: Record<string, unknown>,
  config: ClientConfig | undefined,
  viewerId: string | undefined
): boolean => {
  // As RenderMessageContent hands the row to its renderers.
  const row = {
    eventId: event.getId(),
    roomId: event.getRoomId(),
    type: event.getType(),
    sender: event.getSender() ?? '',
    content,
  };
  // As renderAgentMessageContent draws a notice's action as a button. It keeps an edited one too,
  // whose action may no longer draw: a row in view that need not be beats a card folded away.
  const action = content.msgtype === 'm.notice' && !!content[CHAT_UI_ACTION_KEY];
  return (
    action ||
    (readTriggerHealth(content) !== null && threadRowAuthor(event) === 'agent') ||
    !!pickRenderer(config, row, viewerId)
  );
};

type UseThreadTurnFoldsOptions = {
  room: Room;
  /** Only an open thread folds its turns. */
  threadId: string | undefined;
  /** The thread's rows, in order. */
  events: readonly MatrixEvent[];
  viewerId: string | undefined;
  /** What a row shows, its latest edit included. */
  getContent: (event: MatrixEvent) => Record<string, unknown>;
  timelineSet: EventTimelineSet;
  /** A row hidden by timeline visibility rules or the title plan, before folding turns. */
  isSkipped: (event: MatrixEvent) => boolean;
  /** As the renderer reads a quiet marker row (`isQuietMarkerRow`). */
  isQuietMarker: (event: MatrixEvent) => boolean;
  /** Rows that must stay in view (`ThreadTurnRules.pinnedIds`). */
  pinnedIds: ReadonlySet<string>;
  /** The thread's live background jobs, which work on its newest turn (`threadBackgroundJobs`). */
  backgroundState: ThreadBackgroundState | undefined;
};

/**
 * The open thread's finished turns folded behind their breaks, each open where the reader opened
 * it. The choice lives with the timeline, so it lasts while the rows remount.
 */
export const useThreadTurnFolds = ({
  room,
  threadId,
  events,
  viewerId,
  getContent,
  timelineSet,
  isSkipped,
  isQuietMarker,
  pinnedIds,
  backgroundState,
}: UseThreadTurnFoldsOptions): {
  view: ThreadTurnFoldView;
  toggle: (fold: ThreadTurnFold) => void;
  openForEvent: (eventId: string) => void;
} => {
  const pendingApprovalIds = useThreadApprovals()?.pendingEventIds;
  const config = usePluginClientConfig();
  // A reply streaming in the newest turn holds it from its own row (`holdsTurn`).
  const lastTurnBusy =
    !!backgroundState?.hasBackgroundJob || !!backgroundState?.hasBackgroundApproval;
  const folds = useMemo(() => {
    if (!threadId) return [];
    const now = Date.now();
    return planThreadTurnFolds(events, {
      startsTurn,
      keepsRow: (event) => isTurnCard(event, getContent(event), config, viewerId),
      isSkipped,
      isAnswer: (event) => isTurnAnswer(event, getContent, isQuietMarker),
      answerRank: (event) => turnAnswerRank(event, getContent),
      isQuietMarker,
      holdsTurn: (event) =>
        turnRowWaits(event, { room, timelineSet, getContent, pendingApprovalIds, viewerId, now }),
      pinnedIds,
      lastTurnBusy,
    });
  }, [
    config,
    events,
    getContent,
    isQuietMarker,
    isSkipped,
    lastTurnBusy,
    pendingApprovalIds,
    pinnedIds,
    room,
    threadId,
    timelineSet,
    viewerId,
  ]);
  // The turns the reader opened, by `ThreadTurnFold.key`.
  const [openKeys, setOpenKeys] = useState<ReadonlySet<string>>(() => new Set());
  const view = useMemo(
    () => viewThreadTurnFolds(folds, (fold) => openKeys.has(fold.key)),
    [folds, openKeys]
  );
  const toggle = useCallback((fold: ThreadTurnFold) => {
    setOpenKeys((keys) => {
      const next = new Set(keys);
      if (!next.delete(fold.key)) next.add(fold.key);
      return next;
    });
  }, []);
  const openForEvent = useCallback(
    (eventId: string) => {
      setOpenKeys((keys) => {
        const containing = folds.filter(
          ({ key, hiddenIds }) => !keys.has(key) && hiddenIds.includes(eventId)
        );
        return containing.length ? new Set([...keys, ...containing.map(({ key }) => key)]) : keys;
      });
    },
    [folds]
  );
  return { view, toggle, openForEvent };
};

/**
 * Gives the row that draws a turn's break its estimate again whenever the turn opens or folds, or
 * the row starts or stops drawing one, while the row is not mounted: the size measured before
 * would otherwise last (a long first reply, folded, kept its height off screen). A mounted row
 * measures itself.
 */
export const useTurnBreakRowMeasurements = (
  virtualizer: Virtualizer<HTMLDivElement, Element>,
  events: readonly MatrixEvent[],
  view: ThreadTurnFoldView,
  estimate: (index: number) => number,
  indexOffset = 0
) => {
  const estimateRef = useRef(estimate);
  estimateRef.current = estimate;
  const previous = useRef<ThreadTurnFoldView['breaks']>(new Map());
  useLayoutEffect(() => {
    const before = previous.current;
    previous.current = view.breaks;
    if (before.size === 0 && view.breaks.size === 0) return;
    events.forEach((event, index) => {
      const id = event.getId();
      const changed = id && view.breaks.get(id)?.open !== before.get(id)?.open;
      // A row unmounted in this commit can still be in the cache, detached.
      if (changed && !virtualizer.elementsCache.get(id)?.isConnected) {
        const itemIndex = index + indexOffset;
        virtualizer.resizeItem(itemIndex, estimateRef.current(itemIndex));
      }
    });
  }, [virtualizer, events, view, indexOffset]);
};
