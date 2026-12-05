import { createContext, useContext, useId, useLayoutEffect, type ReactNode } from 'react';
import type { HTMLReactParserOptions } from 'html-react-parser';
import type { TFunction } from 'i18next';
import { Icons, type IconSrc } from 'folds';
import type { ToolApprovalStatus } from '../../matrix/protocol/toolApproval';
import type { ToolJobHandle } from '../../matrix/protocol/toolJobHandle';
import type { ReplyCompaction } from '../../matrix/protocol/compactions';
import type { ActivityTone } from '../../ui/ThreadActivity';
import type { ReasoningSegment } from './reasoningSegments';

export type ToolCallState = 'running' | 'waiting' | 'done' | 'failed' | 'denied' | 'expired';

/**
 * The message being rendered: its event ID, so its tool calls can find their approval cards, its
 * sender so live sub-agent previews stay scoped to that agent, and its room and thread, whose
 * menus can show or hide those calls.
 */
export type ToolCallMessage = {
  eventId?: string;
  roomId?: string;
  threadId?: string;
  sender?: string;
};
export const ToolCallMessageContext = createContext<ToolCallMessage | undefined>(undefined);

/**
 * The clock, in Unix milliseconds, of a view that shows how long its running tool calls have run
 * (the Sub-agents panel's, which ticks while a run is at it). `undefined` means no enclosing view
 * provides a clock; `null` means the enclosing view's clock is stopped (a paused, waiting, or ended
 * turn), so child live previews must not start a fallback clock either.
 */
export const ToolCallClockContext = createContext<number | null | undefined>(undefined);

export type ToolCallWaitingStatus = 'paused' | 'awaiting_approval';

/**
 * Why an enclosing view with a stopped clock (`ToolCallClockContext === null`) is waiting, so
 * live tool rows in a paused or approval-blocked sub-agent turn stay visible and announce the right
 * status instead of ticking or being treated as an ended foreground reply.
 */
export const ToolCallWaitingStatusContext = createContext<ToolCallWaitingStatus | undefined>(
  undefined
);

/** A running call shows how long it has run only from this many seconds on. */
const TOOL_ELAPSED_MIN_SECONDS = 10;

/**
 * How long a running call has run, in seconds, by the view's clock: none before 10 seconds, nor
 * without a clock or the call's start.
 */
export const runningToolElapsed = (
  startedAt: number | undefined,
  now: number | null | undefined
): number | undefined => {
  if (startedAt === undefined || now == null) return undefined;
  const seconds = now / 1000 - startedAt;
  return seconds >= TOOL_ELAPSED_MIN_SECONDS ? seconds : undefined;
};

/** A call of a reply's hidden tool calls, as the reply's cog counts it (ToolCallsFold.tsx). */
export type FoldedToolCall = { toolName: string; state: ToolCallState };

/**
 * The cog of a reply whose tool calls are hidden: whether it shows the reply's runs of calls, and
 * where each run reports its calls (none once it is gone).
 */
export type ToolCallsFoldState = {
  open: boolean;
  report: (key: string, calls?: readonly FoldedToolCall[]) => void;
  registerRun: (node: HTMLElement | null) => (() => void) | void;
};
export const ToolCallsFoldContext = createContext<ToolCallsFoldState | undefined>(undefined);

/**
 * The reply's cog as ToolCallsFold draws it, for the top of the reply to show (withReasoning in
 * Reasoning.tsx); nothing while the reply has no hidden tool calls.
 */
export const ToolCallsCogContext = createContext<ReactNode>(null);

/**
 * A reply's reasoning segments and compactions, and where each shows (withReasoning in
 * Reasoning.tsx): under the reply's header, or after the run of tool calls that ends at a marker.
 */
export type ReasoningSegmentsState = {
  segments: readonly ReasoningSegment[];
  /** From an anchor (a rendered tool marker's index, or 0 for the top) to its segments' indices. */
  placement: ReadonlyMap<number, readonly number[]>;
  /** Whether the bulb shows every segment. */
  open: boolean;
  /** Closes the bulb and gives it the focus, which scrolls it into view. */
  hide: () => void;
  /** The segment the model is writing, which an open bulb labels as such. */
  liveIndex: number | undefined;
  /** What the segments' Markdown renders with. */
  htmlReactParserOptions: HTMLReactParserOptions;
  /** From an anchor, as `placement`, to the reply's history compactions there, in start order. */
  compactionsAt: ReadonlyMap<number, readonly ReplyCompaction[]>;
  /** The reply ended, so a compaction still running in it never finishes. */
  replyEnded: boolean;
  /** Registers a rendered reasoning segment element for scroll reveal on open. */
  registerSegment: (node: HTMLElement | null) => (() => void) | void;
};
export const ReasoningSegmentsContext = createContext<ReasoningSegmentsState | undefined>(
  undefined
);

/** Counts a run's calls on the reply's cog while `calls` is given, and takes them back after. */
export const useFoldedToolCalls = (calls: readonly FoldedToolCall[] | undefined): void => {
  const report = useContext(ToolCallsFoldContext)?.report;
  const key = useId();
  const counted = calls !== undefined;
  // Before the browser paints, so a reply never shows without its cog and then moves its text.
  useLayoutEffect(() => {
    if (!report || !counted) return undefined;
    return () => report(key, undefined);
  }, [counted, key, report]);
  // After every render; the cog keeps its state while the calls stay the same.
  useLayoutEffect(() => {
    if (report && calls) report(key, calls);
  });
};

/** What a run of calls, or a reply's cog, says about them by their state (summarizeToolCalls). */
export const TOOL_STATE_TITLE = {
  running: 'mindroomUi.messages.mindroomHtmlBlocks.toolCallsRunning',
  waiting: 'mindroomUi.messages.mindroomHtmlBlocks.toolCallsWaiting',
  done: 'mindroomUi.messages.mindroomHtmlBlocks.toolCallsRan',
  failed: 'mindroomUi.messages.mindroomHtmlBlocks.toolCallsRanFailed',
  denied: 'mindroomUi.messages.mindroomHtmlBlocks.toolCallsDenied',
  expired: 'mindroomUi.messages.mindroomHtmlBlocks.toolCallsExpired',
} as const satisfies Record<ToolCallState, string>;

export const TOOL_STATE_ICON: Record<ToolCallState, { src: IconSrc; tone: ActivityTone }> = {
  running: { src: Icons.Terminal, tone: 'neutral' },
  waiting: { src: Icons.Pause, tone: 'warning' },
  done: { src: Icons.Check, tone: 'success' },
  // A call that did not complete (an error, refusal, denial, cancellation or interruption: its
  // result says which) is not the green check, nor a red alarm.
  failed: { src: Icons.Warning, tone: 'warning' },
  denied: { src: Icons.Cross, tone: 'critical' },
  expired: { src: Icons.Clock, tone: 'neutral' },
};

/**
 * What happened to each call. The public trace says started or completed, and `is_error` for a
 * completed call that did not succeed (`failed`: shown as not completed); a denied call completes without a
 * result, so calls that needed approval take their state from the
 * approval card MindRoom posted for this reply. A call that went on as a background job takes
 * the card of the job its handle names first; then each call still without a card takes the one
 * that names its call ID and its tool (a provider may reuse an ID within a reply). The other
 * cards go to the first call of their tool, in order, that has no card or job and names
 * no other call ID than the card's: a trace from before call IDs names none. A call whose card still waits has
 * not run, even when the reply went on without it.
 */
export const resolveToolCallStates = (
  calls: readonly {
    toolName: string;
    pending: boolean;
    failed?: boolean;
    job?: ToolJobHandle;
    toolCallId?: string;
  }[],
  approvals: readonly {
    toolName: string;
    status: ToolApprovalStatus;
    jobId?: string | null;
    toolCallId?: string | null;
  }[]
): ToolCallState[] => {
  const unmatched = [...approvals];
  const take = (match: (approval: (typeof approvals)[number]) => boolean) => {
    const index = unmatched.findIndex(match);
    return index >= 0 ? unmatched.splice(index, 1)[0]!.status : undefined;
  };
  const byJob = calls.map(({ job }) =>
    job ? take((approval) => approval.jobId === job.jobId) : undefined
  );
  const named = calls.map(
    ({ toolName, toolCallId }, callIndex) =>
      byJob[callIndex] ??
      (toolCallId
        ? take((approval) => approval.toolCallId === toolCallId && approval.toolName === toolName)
        : undefined)
  );
  return calls.map(({ toolName, pending, failed, job, toolCallId }, callIndex) => {
    const status =
      named[callIndex] ??
      (job
        ? undefined
        : take(
            (approval) => approval.toolName === toolName && !(approval.toolCallId && toolCallId)
          ));
    if (status === 'denied' || status === 'expired') return status;
    if (status === 'pending' || (!status && job?.status === 'awaiting_approval')) return 'waiting';
    if (pending) return 'running';
    return failed ? 'failed' : 'done';
  });
};

export type ToolCallSummary = {
  state: ToolCallState;
  count: number;
  /** How many calls failed; a `running` or `waiting` summary has it too, for its failures so far. */
  failed?: number;
  /** Tool names in call order, with repeats as "send_message ×2". */
  names: string;
};

export const summarizeToolCalls = (
  calls: readonly { toolName: string }[],
  states: readonly ToolCallState[]
): ToolCallSummary => {
  const repeats = new Map<string, number>();
  calls.forEach(({ toolName }) => repeats.set(toolName, (repeats.get(toolName) ?? 0) + 1));
  const names = [...repeats]
    .map(([name, count]) => (count > 1 ? `${name} ×${count}` : name))
    .join(', ');
  const count = (state: ToolCallState) => states.filter((item) => item === state).length;
  const failed = count('failed') || undefined;
  if (count('running') > 0) return { state: 'running', count: calls.length, failed, names };
  if (count('waiting') > 0) return { state: 'waiting', count: count('waiting'), failed, names };
  // A run that failed ran too, so it counts with the done ones, and the group says how many failed.
  const ran = count('done') + count('failed');
  if (failed) return { state: 'failed', count: ran, failed, names };
  if (ran > 0) return { state: 'done', count: ran, names };
  return count('denied') > 0
    ? { state: 'denied', count: count('denied'), names }
    : { state: 'expired', count: count('expired'), names };
};

/** A running or waiting run's title, which says how many of its calls failed so far too. */
export const withFailures = (t: TFunction, title: string, { state, failed }: ToolCallSummary) =>
  state !== 'failed' && failed
    ? `${title} ${t('mindroomUi.messages.mindroomHtmlBlocks.toolCallsAlsoFailed', { failed })}`
    : title;
