import { useMemo, useRef } from 'react';
import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';
import type { MatrixClient } from 'matrix-js-sdk';
import type { Room } from 'matrix-js-sdk/lib/models/room';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { useMediaAuthentication } from '../../matrix/hooks/useMediaAuthentication';
import { getMxIdLocalPart, mxcUrlToHttp } from '../../matrix/matrix';
import { getMemberAvatarMxc, getMemberDisplayName } from '../../matrix/room';
import {
  COMPACT_THREAD_TITLE_LIMIT,
  getCompactThreadTitleText,
  getThreadScheduledDisplayText,
  getThreadScheduledLabel,
  getThreadTriggerDisplayText,
  getThreadTriggerLabel,
  truncateCompactThreadText,
} from './compactThreadCardUtils';
import {
  classifyThreadWorkflow,
  type ThreadWorkflowStatus,
} from '../../event-store/threads/threadWorkflow';
import { useSnoozeNow } from '../tags/useSnoozeNow';
import { getThreadPrimarySummaryText } from '../../event-store/threads/threadPresentation';
import {
  localizeThreadPreview,
  replaceMatrixUserIdsWithDisplayNames,
} from '../../event-store/threads/threadMessagePreview';
import type {
  CompactThreadAttentionState,
  CompactThreadCardViewModel,
  ThreadRecord,
  ThreadParticipantViewModel,
} from '../../event-store/threads/types';
import { parseThreadForkRef, type ThreadForkRef } from '../../event-store/threads/threadFork';
import { getThreadResolverDisplayName } from '../threadResolutionAttribution';
import { useAppLanguageCode } from '../../i18n/useAppLanguageCode';

const PREVIEW_TEXT_LIMIT = 96;

// Share the active locale's formatter across new cards and changed message counts.
let countFormatter: { locale: string | undefined; value: Intl.NumberFormat } | undefined;

export const formatCompactThreadMessageCount = (messageCount: number, locale?: string): string => {
  if (!countFormatter || countFormatter.locale !== locale) {
    countFormatter = { locale, value: new Intl.NumberFormat(locale) };
  }
  return countFormatter.value.format(messageCount);
};

export const getCompactThreadMessageCountLabel = (
  messageCount: number,
  t?: TFunction,
  locale?: string
): string => {
  if (messageCount === 0)
    return t?.('mindroomUi.threads.compactThreadCardViewModel.noReplies') ?? '0 replies';

  const formattedCount = formatCompactThreadMessageCount(messageCount, locale);
  return (
    t?.('mindroomUi.threads.compactThreadCardViewModel.messageCount', {
      count: messageCount,
      formattedCount,
    }) ?? `${formattedCount} ${messageCount === 1 ? 'msg' : 'msgs'}`
  );
};

export const getCompactThreadAttentionState = ({
  lastSenderId,
  currentUserId,
  now = Date.now(),
  ...status
}: ThreadWorkflowStatus & {
  now?: number;
  lastSenderId: string | undefined;
  currentUserId: string | undefined;
}): CompactThreadAttentionState => {
  const bucket = classifyThreadWorkflow(status, now);
  if (bucket === 'working') return 'streaming';
  if (bucket === 'done') return 'resolved';
  if (bucket !== 'needsYou') return 'idle';
  if (status.hasBackgroundApproval) return 'needs-attention';
  if (!lastSenderId) return 'idle';
  if (currentUserId && lastSenderId === currentUserId) return 'waiting';
  return 'needs-attention';
};

export const getCompactThreadAttentionStatusText = (
  attentionState: CompactThreadAttentionState,
  t?: TFunction
): string => {
  switch (attentionState) {
    case 'needs-attention':
      return (
        t?.('mindroomUi.threads.compactThreadCardViewModel.needsAttention') ?? 'Needs attention'
      );
    case 'waiting':
      return (
        t?.('mindroomUi.threads.compactThreadCardViewModel.waitingOnResponse') ??
        'Waiting on response'
      );
    case 'streaming':
      return (
        t?.('mindroomUi.threads.compactThreadCardViewModel.agentStreaming') ?? 'Agent streaming'
      );
    case 'resolved':
      return t?.('mindroomUi.threads.compactThreadCardViewModel.resolved') ?? 'Resolved';
    case 'idle':
    default:
      return t?.('mindroomUi.threads.compactThreadCardViewModel.idle') ?? 'Idle';
  }
};

const getCompactThreadParticipants = ({
  room,
  mx,
  useAuthentication,
  participantIds,
}: {
  room: Room;
  mx: MatrixClient;
  useAuthentication: boolean;
  participantIds: string[];
}): ThreadParticipantViewModel[] =>
  participantIds.map((userId) => {
    const displayName = getMemberDisplayName(room, userId) ?? getMxIdLocalPart(userId) ?? userId;
    const avatarMxc = getMemberAvatarMxc(room, userId);

    return {
      userId,
      displayName,
      avatarUrl: avatarMxc
        ? (mxcUrlToHttp(mx, avatarMxc, useAuthentication, 32, 32, 'crop') ?? undefined)
        : undefined,
    };
  });

/**
 * The thread a fork was made from, read from its root when the room holds it. A thread root is in
 * the room's main timeline, which is searched alone (`room.findEventById` searches every thread).
 */
export const getForkedFrom = (room: Room, threadRootId: string): ThreadForkRef | undefined => {
  const rootEvent =
    room.getThread(threadRootId)?.rootEvent ??
    room.getUnfilteredTimelineSet().findEventById(threadRootId);
  return rootEvent ? parseThreadForkRef(rootEvent.getOriginalContent()) : undefined;
};

type BuildCompactThreadCardViewModelFromRecordOptions = {
  record: ThreadRecord;
  room: Room;
  /** The thread it was forked from (`getForkedFrom`), for a fork. */
  forkedFrom?: ThreadForkRef;
  now?: number;
  currentUserId?: string;
  mx: MatrixClient;
  useAuthentication: boolean;
  t?: TFunction;
  locale?: string;
};

export const buildCompactThreadCardViewModelFromRecord = ({
  record,
  room,
  forkedFrom,
  now,
  currentUserId,
  mx,
  useAuthentication,
  t,
  locale,
}: BuildCompactThreadCardViewModelFromRecordOptions): CompactThreadCardViewModel => {
  const { presentation, status } = record;
  const titleText = getCompactThreadTitleText(room, presentation, t);
  const replyPreviewText = localizeThreadPreview(
    presentation.latestReplyPreviewText,
    presentation.latestReplyPreviewLocalization,
    t
  );
  const rootPreviewText = localizeThreadPreview(
    presentation.rootPreviewText,
    presentation.rootPreviewLocalization,
    t
  );
  const latestPreviewText = replaceMatrixUserIdsWithDisplayNames(
    room,
    replyPreviewText ??
      rootPreviewText ??
      (presentation.messageCount > 0
        ? titleText
        : (t?.('mindroomUi.threads.compactThreadCardViewModel.noRepliesYet') ?? 'No replies yet'))
  );
  const lastSenderId = presentation.lastSenderId;
  // Without a known reply the card previews the root, so it names the root's sender.
  const previewsRoot = !replyPreviewText && !!rootPreviewText && !!lastSenderId;
  const previewSenderId = previewsRoot
    ? (
        room.getThread(record.threadRootId)?.rootEvent ?? room.findEventById(record.threadRootId)
      )?.getSender()
    : lastSenderId;
  const lastSenderName =
    (previewSenderId ? getMemberDisplayName(room, previewSenderId) : undefined) ??
    (presentation.lastSenderDisplayName && !previewsRoot
      ? lastSenderId
        ? presentation.lastSenderDisplayName
        : replaceMatrixUserIdsWithDisplayNames(room, presentation.lastSenderDisplayName)
      : undefined) ??
    (previewSenderId ? (getMxIdLocalPart(previewSenderId) ?? previewSenderId) : undefined);
  // A root nobody answered, which the card titles with its own text, says so rather than repeat it.
  const repeatsTitle =
    presentation.messageCount === 0 && !replyPreviewText && !presentation.summaryText;
  const previewText = repeatsTitle
    ? (t?.('mindroomUi.threads.compactThreadCardViewModel.noRepliesYet') ?? 'No replies yet')
    : lastSenderName
      ? `${lastSenderName}: ${truncateCompactThreadText(latestPreviewText, PREVIEW_TEXT_LIMIT)}`
      : truncateCompactThreadText(latestPreviewText, PREVIEW_TEXT_LIMIT);
  const attentionState = getCompactThreadAttentionState({
    ...status,
    now,
    lastSenderId,
    currentUserId,
  });
  const scheduledDisplayText = getThreadScheduledDisplayText(
    status.scheduledTaskCount,
    status.nextScheduledTs,
    status.cronDescription,
    t,
    locale
  );
  const scheduledTaskLabel = getThreadScheduledLabel(
    status.scheduledTaskCount,
    status.nextScheduledTs,
    status.cronDescription,
    scheduledDisplayText,
    t
  );
  const resolvedByDisplayName = getThreadResolverDisplayName(room, status.resolvedByUserId);

  return {
    id: {
      roomId: record.roomId,
      threadRootId: record.threadRootId,
    },
    titleText,
    displayTitleText: truncateCompactThreadText(titleText, COMPACT_THREAD_TITLE_LIMIT),
    previewText,
    primarySummaryText: getThreadPrimarySummaryText(presentation),
    recentThreadSummaryText: presentation.recentThreadSummaryText,
    messageCount: presentation.messageCount,
    messageCountLabel: getCompactThreadMessageCountLabel(presentation.messageCount, t, locale),
    messageCountText: formatCompactThreadMessageCount(presentation.messageCount, locale),
    attentionState,
    attentionStatusText: getCompactThreadAttentionStatusText(attentionState, t),
    participants: getCompactThreadParticipants({
      room,
      mx,
      useAuthentication,
      participantIds: presentation.participantIds,
    }),
    tags: status.tags,
    isResolved: status.isResolved,
    resolvedByDisplayName,
    isUnread: status.isUnread,
    ...(status.isIgnored ? { isIgnored: true } : {}),
    isStreaming: status.isStreaming,
    hasPendingSend: status.hasPendingSend === true,
    hasFailedSend: status.hasFailedSend === true,
    // A resolved thread shows as resolved only.
    snoozedUntilTs: status.isResolved ? undefined : status.snoozedUntilTs,
    scheduledDisplayText,
    scheduledTaskLabel,
    triggerDisplayText: getThreadTriggerDisplayText(
      status.activeTriggerCount,
      status.activeTriggerDescriptions,
      t
    ),
    triggerLabel: getThreadTriggerLabel(
      status.activeTriggerCount,
      status.activeTriggerDescriptions,
      t,
      locale
    ),
    hasBackgroundWork: status.hasBackgroundJob === true,
    hasBackgroundApproval: status.hasBackgroundApproval === true,
    hasWaitingSignal: status.hasWaitingSignal,
    lastActivityTs: status.lastActivityTs,
    lastActivityTitle:
      status.lastActivityTs !== undefined
        ? new Date(status.lastActivityTs).toLocaleString(locale)
        : undefined,
    forkedFrom,
  };
};

type UseCompactThreadCardViewModelsOptions = {
  room?: Room;
  threadRootIds: string[];
  threadRecordMap: ReadonlyMap<string, ThreadRecord>;
};

type CachedCardViewModel = {
  inputSignature: string;
  outputSignature: string;
  viewModel: CompactThreadCardViewModel;
};

const EMPTY_VIEW_MODELS: CompactThreadCardViewModel[] = [];

export const useCompactThreadCardViewModels = ({
  room,
  threadRootIds,
  threadRecordMap,
}: UseCompactThreadCardViewModelsOptions): CompactThreadCardViewModel[] => {
  const mx = useMatrixClient();
  const { t } = useTranslation();
  const language = useAppLanguageCode();
  const useAuthentication = useMediaAuthentication();
  const currentUserId = room ? (mx.getUserId() ?? undefined) : undefined;
  const now = useSnoozeNow(
    room ? threadRootIds.map((id) => threadRecordMap.get(id)?.status.snoozedUntilTs) : []
  );
  // Records are rebuilt on every index refresh. Snapshot their values before
  // formatting so an unrelated streaming edit does not rebuild every card.
  const viewModelCacheRef = useRef<{
    mx: MatrixClient;
    room: Room;
    t: TFunction;
    contextSignature: string;
    models: Map<string, CachedCardViewModel>;
  }>(undefined);

  return useMemo(() => {
    if (!room) return EMPTY_VIEW_MODELS;
    const previousCache = viewModelCacheRef.current;
    // SDK member objects mutate in place. Include all members because titles
    // and previews can mention people outside the thread's participant list.
    const contextSignature = JSON.stringify([
      currentUserId,
      language,
      useAuthentication,
      mx.getHomeserverUrl(),
      new Intl.DateTimeFormat().resolvedOptions().timeZone,
      room
        .getMembers()
        .map((member) => [member.userId, member.rawDisplayName, member.getMxcAvatarUrl()]),
    ]);
    const canReuseInputs =
      previousCache?.mx === mx &&
      previousCache.room === room &&
      previousCache.t === t &&
      previousCache.contextSignature === contextSignature;
    const nextCache = new Map<string, CachedCardViewModel>();
    const viewModels: CompactThreadCardViewModel[] = [];

    threadRootIds.forEach((threadRootId) => {
      const record = threadRecordMap.get(threadRootId);
      if (!record) return;

      const forkedFrom = getForkedFrom(room, threadRootId);
      const inputSignature = JSON.stringify([
        record.roomId,
        record.threadRootId,
        record.presentation,
        record.status,
        classifyThreadWorkflow(record.status, now),
        // Read from the SDK room, which may not hold the root yet when the record is built.
        forkedFrom,
      ]);
      const cached = previousCache?.models.get(threadRootId);
      // Scheduled labels read the clock; keep their existing refresh cadence.
      if (
        canReuseInputs &&
        cached?.inputSignature === inputSignature &&
        record.status.nextScheduledTs === undefined
      ) {
        nextCache.set(threadRootId, cached);
        viewModels.push(cached.viewModel);
        return;
      }

      const freshViewModel = buildCompactThreadCardViewModelFromRecord({
        record,
        room,
        forkedFrom,
        now,
        currentUserId,
        mx,
        useAuthentication,
        t,
        locale: language,
      });
      const outputSignature = JSON.stringify(freshViewModel);
      const viewModel =
        cached?.outputSignature === outputSignature ? cached.viewModel : freshViewModel;
      nextCache.set(threadRootId, { inputSignature, outputSignature, viewModel });
      viewModels.push(viewModel);
    });

    viewModelCacheRef.current = { mx, room, t, contextSignature, models: nextCache };
    return viewModels;
  }, [
    currentUserId,
    language,
    mx,
    now,
    room,
    t,
    threadRecordMap,
    threadRootIds,
    useAuthentication,
  ]);
};
