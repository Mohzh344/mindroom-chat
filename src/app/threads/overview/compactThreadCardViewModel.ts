import { useMemo, useRef } from 'react';
import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';
import type { MatrixClient, MatrixEvent } from 'matrix-js-sdk';
import {
  getBundledThreadReplyRevision,
  getThreadPreviewRevisionTs,
} from '../../event-store/threads/threadBundledPreviews';
import { peekRetainedThreadSummaryReply } from '../../matrix/client/unopenedThreadEdits';
import { THREAD_MODEL_KEY } from '../../matrix/protocol/threadModel';
import {
  canTrackSignals,
  getThreadChangeVersion,
  useThreadSignalsVersion,
} from '../cross-room/threadSignalsReader';
import { getThreadRootCandidate } from '../../event-store/threads/threadUtils';
import type { Room } from 'matrix-js-sdk/lib/models/room';
import { RoomStateEvent, type RoomState } from 'matrix-js-sdk/lib/models/room-state';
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
  type ThreadWorkflowBucket,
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
import { dateTimeFormat } from '../../lib/time';
import { useRoomModels } from '../../models/useRoomModels';
import { resolveCompactThreadParticipantModels } from './compactThreadParticipantModel';

const PREVIEW_TEXT_LIMIT = 96;

const formatLastActivity = (ts: number | undefined, locale?: string) => {
  if (ts === undefined) return undefined;
  // Date#toLocaleString displays invalid dates; Intl.DateTimeFormat#format throws instead.
  if (Number.isNaN(ts) || Math.abs(ts) > 8.64e15) return 'Invalid Date';
  return dateTimeFormat(locale, {
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
    second: 'numeric',
  }).format(ts);
};

const memberVersions = new WeakMap<RoomState, number>();
const getMemberVersion = (state: RoomState | undefined) => {
  if (!state?.on) return undefined;
  const version = memberVersions.get(state);
  if (version !== undefined) return version;
  // Subscribe once per state. The emitter holds only itself, not a room view or a React callback.
  const bump = () => memberVersions.set(state, memberVersions.get(state)! + 1);
  memberVersions.set(state, 0);
  state.on(RoomStateEvent.Members, bump);
  return 0;
};

type MemberSnapshot = [userId: string, rawDisplayName: string, avatarMxc: string | undefined][];
const readMemberSnapshot = (room: Room, previous?: MemberSnapshot | number): MemberSnapshot => {
  const members = room.getMembers();
  if (Array.isArray(previous) && previous.length === members.length) {
    let i = 0;
    for (; i < members.length; i += 1) {
      const member = members[i]!;
      const entry = previous[i]!;
      if (
        member.userId !== entry[0] ||
        member.rawDisplayName !== entry[1] ||
        member.getMxcAvatarUrl() !== entry[2]
      )
        break;
    }
    if (i === members.length) return previous;
  }
  return members.map((member) => [member.userId, member.rawDisplayName, member.getMxcAvatarUrl()]);
};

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
  participantModels,
}: {
  room: Room;
  mx: MatrixClient;
  useAuthentication: boolean;
  participantIds: string[];
  participantModels?: ReturnType<typeof resolveCompactThreadParticipantModels>;
}): ThreadParticipantViewModel[] =>
  participantIds.map((userId, index) => {
    const displayName = getMemberDisplayName(room, userId) ?? getMxIdLocalPart(userId) ?? userId;
    const avatarMxc = getMemberAvatarMxc(room, userId);
    const model = participantModels?.[index];

    return {
      userId,
      displayName,
      avatarUrl: avatarMxc
        ? (mxcUrlToHttp(mx, avatarMxc, useAuthentication, 32, 32, 'crop') ?? undefined)
        : undefined,
      ...(model && { model }),
    };
  });

/** The thread a fork was made from, read from its root when the room holds it. */
export const getForkedFrom = (
  room: Room,
  threadRootId: string,
  rootEvent = getThreadRootCandidate(room, threadRootId) ?? null
): ThreadForkRef | undefined =>
  rootEvent ? parseThreadForkRef(rootEvent.getOriginalContent()) : undefined;

type BuildCompactThreadCardViewModelFromRecordOptions = {
  record: ThreadRecord;
  room: Room;
  /** The thread it was forked from (`getForkedFrom`), for a fork. */
  forkedFrom?: ThreadForkRef;
  /** Null when the caller already looked for the root and the SDK does not have it. */
  rootEvent?: MatrixEvent | null;
  participantModels?: ReturnType<typeof resolveCompactThreadParticipantModels>;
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
  rootEvent,
  participantModels,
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
  const previewsRoot = !replyPreviewText && !!rootPreviewText;
  const previewSenderId = previewsRoot
    ? (rootEvent === undefined
        ? getThreadRootCandidate(room, record.threadRootId)
        : rootEvent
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
      participantModels,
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
    lastActivityTitle: formatLastActivity(status.lastActivityTs, locale),
    forkedFrom,
  };
};

type UseCompactThreadCardViewModelsOptions = {
  room?: Room;
  threadRootIds: string[];
  threadRecordMap: ReadonlyMap<string, ThreadRecord>;
};

type CachedCardViewModel = {
  record: ThreadRecord;
  workflow: ThreadWorkflowBucket;
  threadVersion: number;
  eventsLength: number;
  lastEventId: string | undefined;
  summaryReply: MatrixEvent | undefined;
  retainedReply: MatrixEvent | undefined;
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
  const timezoneOffset = new Date().getTimezoneOffset();
  const useAuthentication = useMediaAuthentication();
  const currentUserId = room ? (mx.getUserId() ?? undefined) : undefined;
  const roomModels = useRoomModels(mx, room);
  const signalsVersion = useThreadSignalsVersion(mx, room?.roomId);
  const roomState = room?.currentState;
  const memberVersion = getMemberVersion(roomState);
  const now = useSnoozeNow(
    room ? threadRootIds.map((id) => threadRecordMap.get(id)?.status.snoozedUntilTs) : []
  );
  // Cache both stable records and their value signatures across index refreshes.
  const viewModelCacheRef = useRef<{
    mx: MatrixClient;
    room: Room;
    t: TFunction;
    contextSignature: string;
    roomState: RoomState | undefined;
    roomModels: typeof roomModels;
    members: MemberSnapshot | number;
    signalsVersion: number;
    models: Map<string, CachedCardViewModel>;
    viewModels: CompactThreadCardViewModel[];
  }>(undefined);

  return useMemo(() => {
    if (!room) return EMPTY_VIEW_MODELS;
    const previousCache = viewModelCacheRef.current;
    // SDK member objects mutate in place, including people only named in the preview text.
    const members =
      memberVersion ??
      readMemberSnapshot(room, previousCache?.room === room ? previousCache.members : undefined);
    const contextSignature = JSON.stringify([
      currentUserId,
      language,
      useAuthentication,
      mx.getHomeserverUrl(),
      timezoneOffset,
    ]);
    const canReuseInputs =
      previousCache?.mx === mx &&
      previousCache.room === room &&
      previousCache.t === t &&
      previousCache.contextSignature === contextSignature &&
      previousCache.roomState === roomState &&
      previousCache.roomModels === roomModels &&
      previousCache.members === members;
    // Keep signature reads for ordinary refreshes, which can expose in-place SDK changes.
    const canReuseRevisions =
      canReuseInputs && canTrackSignals(mx) && previousCache.signalsVersion !== signalsVersion;
    const nextCache = new Map<string, CachedCardViewModel>();
    const previousViewModels = previousCache?.viewModels ?? EMPTY_VIEW_MODELS;
    let viewModels = previousViewModels;
    let count = 0;
    const append = (viewModel: CompactThreadCardViewModel) => {
      // Keep the previous array until the first change in item identity or order.
      if (viewModels === previousViewModels && previousViewModels[count] !== viewModel)
        viewModels = previousViewModels.slice(0, count);
      if (viewModels !== previousViewModels) viewModels.push(viewModel);
      count += 1;
    };

    threadRootIds.forEach((threadRootId) => {
      const record = threadRecordMap.get(threadRootId);
      if (!record) return;

      const thread = room.getThread(threadRootId);
      const events = thread?.events;
      const eventsLength = events?.length ?? 0;
      const lastEventId = events?.at(-1)?.getId();
      const summaryReply = thread?.replyToEvent ?? undefined;
      const retainedReply = peekRetainedThreadSummaryReply(thread);
      const threadVersion = getThreadChangeVersion(mx, room.roomId, threadRootId);
      const workflow = classifyThreadWorkflow(record.status, now);
      const cached = previousCache?.models.get(threadRootId);
      // Scheduled labels read the clock; keep their existing refresh cadence.
      const canReuseCard = canReuseInputs && record.status.nextScheduledTs === undefined;
      if (
        canReuseCard &&
        canReuseRevisions &&
        cached?.record === record &&
        cached.workflow === workflow &&
        cached.threadVersion === threadVersion &&
        cached.eventsLength === eventsLength &&
        cached.lastEventId === lastEventId &&
        cached.summaryReply === summaryReply &&
        cached.retainedReply === retainedReply
      ) {
        nextCache.set(threadRootId, cached);
        append(cached.viewModel);
        return;
      }

      const revision = {
        record,
        workflow,
        threadVersion,
        eventsLength,
        lastEventId,
        summaryReply,
        retainedReply,
      };
      const rootEvent = getThreadRootCandidate(room, threadRootId, thread);
      const forkedFrom = getForkedFrom(room, threadRootId, rootEvent ?? null);
      const pinnedModel = rootEvent?.getOriginalContent()[THREAD_MODEL_KEY];
      const inputSignature = JSON.stringify([
        record.roomId,
        record.threadRootId,
        record.presentation,
        record.status,
        workflow,
        // Read from the SDK room, which may not hold the root yet when the record is built.
        forkedFrom,
        pinnedModel && [rootEvent?.getSender(), pinnedModel],
        rootEvent?.getTs && getThreadPreviewRevisionTs(rootEvent),
        threadVersion,
        eventsLength,
        lastEventId,
        getBundledThreadReplyRevision(rootEvent),
        summaryReply && [summaryReply.getId(), getThreadPreviewRevisionTs(summaryReply)],
        retainedReply && [retainedReply.getId(), getThreadPreviewRevisionTs(retainedReply)],
      ]);
      if (canReuseCard && cached?.inputSignature === inputSignature) {
        nextCache.set(threadRootId, { ...cached, ...revision });
        append(cached.viewModel);
        return;
      }

      const freshViewModel = buildCompactThreadCardViewModelFromRecord({
        record,
        room,
        forkedFrom,
        rootEvent: rootEvent ?? null,
        participantModels: resolveCompactThreadParticipantModels(
          room,
          threadRootId,
          rootEvent,
          record.presentation.participantIds,
          currentUserId,
          roomModels
        ),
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
      nextCache.set(threadRootId, { ...revision, inputSignature, outputSignature, viewModel });
      append(viewModel);
    });

    if (viewModels.length !== count) viewModels = viewModels.slice(0, count);
    viewModelCacheRef.current = {
      mx,
      room,
      t,
      contextSignature,
      roomState,
      roomModels,
      members,
      signalsVersion,
      models: nextCache,
      viewModels,
    };
    return viewModels;
  }, [
    currentUserId,
    language,
    memberVersion,
    mx,
    now,
    room,
    roomModels,
    roomState,
    signalsVersion,
    t,
    threadRecordMap,
    threadRootIds,
    timezoneOffset,
    useAuthentication,
  ]);
};
