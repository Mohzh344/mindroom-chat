import type { IEvent, MatrixEvent } from 'matrix-js-sdk';
import type { ThreadForkRef } from './threadFork';
import type { ThreadSummaryInfo } from '../../matrix/protocol/threadSummary';
import type { ThreadPreviewLocalization } from './threadMessagePreview';

export type ThreadId = {
  roomId: string;
  threadRootId: string;
};

export type ThreadPresentationSnapshot = {
  summaryInfo: ThreadSummaryInfo | undefined;
  summaryText: string | undefined;
  rootPreviewText: string | undefined;
  latestReplyPreviewText: string | undefined;
  latestReplyTs?: number;
  rootPreviewLocalization?: ThreadPreviewLocalization;
  latestReplyPreviewLocalization?: ThreadPreviewLocalization;
  lastSenderId: string | undefined;
  lastSenderDisplayName: string | undefined;
  messageCount: number;
  participantIds: string[];
  replyParticipantIds: string[];
  /** Everyone the client saw take part, for the People filter (`threadPeopleFilter.ts`). */
  peopleIds?: string[];
  primarySummaryText: string | undefined;
  recentThreadSummaryText: string | undefined;
};

export type ThreadStatusSnapshot = {
  isKnownThreadRoot: boolean;
  replyCount: number;
  isResolved: boolean;
  resolvedByUserId?: string;
  isUnread: boolean;
  isIgnored?: boolean;
  isStreaming: boolean;
  hasBackgroundJob?: boolean;
  hasBackgroundApproval?: boolean;
  hasWaitingSignal?: boolean;
  hasPendingSend?: boolean;
  hasFailedSend?: boolean;
  scheduledTaskCount: number;
  activeTriggerCount?: number;
  activeTriggerDescriptions?: readonly string[];
  nextScheduledTs?: number;
  cronDescription?: string;
  lastActivityTs?: number;
  tags: string[];
  /** Set whenever the snoozed tag parses, also after its time. */
  snoozedUntilTs?: number;
  /** The snoozed tag's `set_at`. */
  snoozedAtTs?: number;
};

export type ThreadCacheCoverage = {
  eventCount: number;
  oldestTs?: number;
  newestTs?: number;
  backwardToken?: string | null;
  hasMoreBackward?: boolean;
  snapshotComplete?: boolean;
  relationSnapshotComplete: boolean;
  tailLoaded: boolean;
  expectedReplyCount?: number;
};

/**
 * The result of hydrating a thread's page from the MindRoom cache.
 *
 * Defined here (a pure, React-free types module) rather than in the
 * `threadOpenCacheController` hook that produces it: the engine
 * reconciler is an authoritative consumer, and the engine must not
 * import from the React adapter layer (`threads/*Controller*`) —
 * enforced by `engine/__tests__/engine.architecture.test.ts`.
 */
export type HydratedThreadCachePage = {
  beforeToken?: string | null;
  cacheCoverage: ThreadCacheCoverage;
  events: Partial<IEvent>[];
  /**
   * ISSUE-207 P5-GATE-FIX v2 (AC2 instance-race): the SAME MatrixEvent
   * instances that were handed to `setSupplementalThreadEvents` on cache
   * hydrate — i.e. the objects the render layer is holding via
   * `fallbackThreadEventsState.events`. The reconciler needs identity
   * with these to make `applyCachedReplaceRelations`/`makeRedacted`
   * mutations actually visible in the render, instead of mutating a
   * fresh clone nobody reads. Undefined on the empty-cache branch.
   */
  hydratedEvents?: MatrixEvent[];
  /**
   * Companion to `hydratedEvents` for the root event. Same identity
   * contract: this is the instance the render will pick up when
   * `thread?.rootEvent` is unavailable (e.g. cold cache-first reopen
   * with an empty SDK thread model).
   */
  hydratedRootEvent?: MatrixEvent;
  expectedReplyCount?: number;
  hasMoreBefore: boolean;
  relationSnapshotComplete: boolean;
  rootEvent?: Partial<IEvent>;
  snapshotComplete: boolean;
  tailLoaded: boolean;
};

export type ThreadRecord = ThreadId & {
  rootEventId?: string;
  presentation: ThreadPresentationSnapshot;
  status: ThreadStatusSnapshot;
  cache: ThreadCacheCoverage;
  absoluteIndex: number;
};

export type ThreadParticipantViewModel = {
  userId: string;
  displayName: string;
  avatarUrl?: string;
  model?: { provider?: string; id?: string };
};

export type CompactThreadAttentionState =
  'needs-attention' | 'waiting' | 'streaming' | 'resolved' | 'idle';

export type CompactThreadCardViewModel = {
  id: ThreadId;
  titleText: string;
  displayTitleText: string;
  previewText: string;
  primarySummaryText?: string;
  recentThreadSummaryText?: string;
  messageCount: number;
  messageCountLabel: string;
  /** Locale-formatted count alone, for the compact card's icon + number. */
  messageCountText: string;
  attentionState: CompactThreadAttentionState;
  attentionStatusText: string;
  participants: ThreadParticipantViewModel[];
  tags: string[];
  isResolved: boolean;
  resolvedByDisplayName?: string;
  isUnread: boolean;
  isIgnored?: boolean;
  isStreaming: boolean;
  hasPendingSend?: boolean;
  hasFailedSend?: boolean;
  /** When the snooze ends; absent once resolved. The card shows it only while it is ahead. */
  snoozedUntilTs?: number;
  scheduledDisplayText?: string;
  scheduledTaskLabel?: string;
  triggerDisplayText?: string;
  triggerLabel?: string;
  hasBackgroundWork?: boolean;
  hasBackgroundApproval?: boolean;
  hasWaitingSignal?: boolean;
  lastActivityTs?: number;
  lastActivityTitle?: string;
  /** The thread and message this thread was forked at, when its root says so. */
  forkedFrom?: ThreadForkRef;
};

export type ThreadBadgeViewModel = {
  id: ThreadId;
  summaryInfo?: ThreadSummaryInfo;
  recentThreadSummaryText?: string;
  replyCount: number;
  participantIds?: string[];
  isResolved: boolean;
  isUnread: boolean;
};

export type ThreadHeaderViewModel = {
  summaryText?: string;
  displayTags: string[];
  isResolved: boolean;
  canEdit: boolean;
  availableTags: string[];
  pickerDisabled: boolean;
  /** When the snooze ends; absent once resolved. The banner shows it only while it is ahead. */
  snoozedUntilTs?: number;
  scheduledTaskCount: number;
  nextScheduledTs?: number;
  scheduledDisplayText?: string;
  scheduledLabel?: string;
  bannerScheduledText?: string;
};

export type RecentThreadViewModel = {
  id: ThreadId;
  storedThreadId: string;
  openedAt: number;
  roomName: string;
  summaryText: string;
  persistableSummaryText?: string;
  shouldRekey: boolean;
};
