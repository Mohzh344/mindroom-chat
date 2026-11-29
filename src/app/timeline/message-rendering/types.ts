import type { MouseEventHandler } from 'react';
import type { EventTimelineSet, MatrixEvent } from 'matrix-js-sdk';
import type { ThreadRecord } from '../../event-store/threads/types';
import type { useThreadApprovalTimeline } from '../../approvals/useThreadApprovalTimeline';
import type { ThreadSummaryTimelinePlan } from '../../event-store/threads/threadSummaryTimeline';
import type { PasteAttachmentPlan } from '../../messages/pasteAttachments';
import type { VoiceTranscriptPlan } from '../../messages/voiceTranscripts';
import type { ReplyCardPlan } from '../replyCards';
import type { ModelChangePlan } from '../../messages/modelChanges';

export type TimelineMessageRow = Readonly<{
  eventId: string;
  event: MatrixEvent;
  index: number;
  timelineSet: EventTimelineSet;
  collapse: boolean;
  highlighted: boolean;
  previousEventId?: string;
  /** A quiet marker row's earlier markers of its run, shown beside it in one row (timelineRowFold). */
  quietRun?: readonly TimelineMessageRow[];
}>;

export type TimelineMessageData = {
  threadRecordMap: ReadonlyMap<string, ThreadRecord>;
  approvalTimeline: ReturnType<typeof useThreadApprovalTimeline>;
  threadSummaryTimeline: ThreadSummaryTimelinePlan;
  /** Secret request cards whose line a reply of the thread has mounted, so their own rows hide. */
  secretRequestTimeline: { hiddenEventIds: ReadonlySet<string> };
  /** Folded voice echoes and local transcribing indicators for the drawn rows. */
  voiceTranscripts: VoiceTranscriptPlan;
  pasteAttachments?: PasteAttachmentPlan;
  /** The open thread's canvases and reminders drawn as cards under their replies; rows hide. */
  replyCards?: ReplyCardPlan;
  /** Applied model changes: one line at the acknowledgement, the command's row hidden. */
  modelChanges: ModelChangePlan;
  handleOpenReply: MouseEventHandler;
  /** In a fork, the IDs of its parent's messages shown before its own: rows read-only here. */
  forkPrefixEventIds?: ReadonlySet<string>;
};

/** What reading a row as a quiet marker needs of the timeline's data. */
export type QuietMarkerData = Pick<
  TimelineMessageData,
  'threadSummaryTimeline' | 'modelChanges' | 'forkPrefixEventIds'
>;

export type { TimelineMessageKind } from '../../event-store/timeline/timelineRowTypes';
