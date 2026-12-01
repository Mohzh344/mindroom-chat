import { isRecord } from '../../lib/isRecord';
import { hasTerminalStreamMetadata, readStreamStatus, TERMINAL_STREAM_STATUSES } from './aiRun';

/**
 * History compactions carried on an agent's reply and its edits, in start order, including idle
 * compactions that ran before the reply.
 */
export const COMPACTIONS_CONTENT_KEY = 'io.mindroom.compactions';
/** The older standalone `m.notice` of one compaction, still sent for manual ones. */
export const COMPACTION_NOTICE_CONTENT_KEY = 'io.mindroom.compaction';

type CompactionStatus = 'running' | 'success' | 'failed' | 'timeout';

/**
 * One compaction, from a reply's list or an old notice. `mode: 'idle'` marks a compaction while
 * the conversation was idle, before the reply. `afterTool` counts the visible tool calls the
 * reply started before it, as reasoning segments do. Only notices have the phases `manual` and
 * `notice` (automatic, before or during an unknown turn), and only a failure notice lacks
 * `beforeTokens`.
 */
export type ReplyCompaction = {
  id: string;
  phase: 'pre_turn' | 'mid_turn' | 'manual' | 'notice';
  mode?: 'idle';
  afterTool: number;
  status: CompactionStatus;
  startedAt?: number;
  durationMs?: number;
  summaryModel?: string;
  beforeTokens?: number;
  afterTokens?: number;
  historyBudgetTokens?: number;
  runsBefore?: number;
  compactedRunCount?: number;
  failureReason?: string;
};

type OptionalFields = Omit<
  ReplyCompaction,
  'id' | 'phase' | 'mode' | 'afterTool' | 'status' | 'beforeTokens'
>;

const STATUSES: ReadonlySet<unknown> = new Set<CompactionStatus>([
  'running',
  'success',
  'failed',
  'timeout',
]);

const isStatus = (value: unknown): value is CompactionStatus => STATUSES.has(value);

const isCount = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

const isAmount = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0;

/** The latest time a `Date` holds, in ms; date formatting throws past it. */
export const MAX_TIME_MS = 8.64e15;

/** A time or a duration in ms that a `Date` can hold. */
const isTime = (value: unknown): value is number => isAmount(value) && value <= MAX_TIME_MS;

const isText = (value: unknown): value is string => typeof value === 'string' && value !== '';

/** The most of a failure reason kept: the backend sends its error text uncapped. */
const MAX_REASON_LENGTH = 300;

/** `text` cut to `MAX_REASON_LENGTH` characters, the last an ellipsis, when it is longer. */
const capReason = (text: string): string =>
  text.length > MAX_REASON_LENGTH ? `${text.slice(0, MAX_REASON_LENGTH - 1)}…` : text;

/** The optional fields `entry` carries with the right type; a malformed one is left out. */
const readOptionalFields = (entry: Record<string, unknown>): OptionalFields => {
  const fields: OptionalFields = {};
  if (isTime(entry.started_at)) fields.startedAt = entry.started_at;
  if (isTime(entry.duration_ms)) fields.durationMs = entry.duration_ms;
  if (isText(entry.summary_model)) fields.summaryModel = entry.summary_model;
  if (isAmount(entry.after_tokens)) fields.afterTokens = entry.after_tokens;
  if (isAmount(entry.history_budget_tokens)) {
    fields.historyBudgetTokens = entry.history_budget_tokens;
  }
  if (isCount(entry.runs_before)) fields.runsBefore = entry.runs_before;
  if (isCount(entry.compacted_run_count)) fields.compactedRunCount = entry.compacted_run_count;
  if (isText(entry.failure_reason)) fields.failureReason = capReason(entry.failure_reason);
  return fields;
};

const readEntry = (entry: unknown): ReplyCompaction | undefined => {
  if (!isRecord(entry)) return undefined;
  const { id, phase, after_tool: afterTool, status, before_tokens: beforeTokens } = entry;
  if (!isText(id) || (phase !== 'pre_turn' && phase !== 'mid_turn')) return undefined;
  if (!isCount(afterTool) || !isStatus(status) || !isAmount(beforeTokens)) return undefined;
  return {
    id,
    phase,
    ...(entry.mode === 'idle' && { mode: entry.mode }),
    afterTool,
    status,
    ...readOptionalFields(entry),
    beforeTokens,
  };
};

/**
 * Whether the reply a compaction sits in has ended, which cuts off one still running. The reply's
 * own stream status says so; its `ai_run` status counts only without one, since a regenerated
 * reply that streams again can still show the status of its previous answer.
 */
export const hasReplyEnded = (content: Record<string, unknown>): boolean => {
  const streamStatus = readStreamStatus(content);
  return streamStatus
    ? TERMINAL_STREAM_STATUSES.has(streamStatus)
    : hasTerminalStreamMetadata(content);
};

/**
 * The compactions of a reply's `io.mindroom.compactions` list (the raw value), in start order.
 * An entry without a string id, a known phase and status, a tool count or a token count is
 * dropped, and so is one whose id an earlier kept entry has; unknown keys are ignored, and a value
 * that is not a list gives none.
 */
export const readReplyCompactions = (value: unknown): ReplyCompaction[] => {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  return value.flatMap((raw: unknown) => {
    const entry = readEntry(raw);
    if (!entry || seen.has(entry.id)) return [];
    seen.add(entry.id);
    return [entry];
  });
};

/**
 * The compaction of an old `io.mindroom.compaction` notice, which started when the notice was
 * sent (`originTs`; left out when unknown or a `Date` cannot hold it, which leaves the notice no
 * start, so a running one counts no seconds and never goes stale). Notices before version 3
 * carry no status and were sent only after success; a failure notice carries no token count, so
 * it has no `beforeTokens`. Undefined when the content is not a compaction notice, its status is
 * unknown, or a running or successful one has no token count.
 */
export const readCompactionNotice = (
  content: Record<string, unknown>,
  originTs?: number
): ReplyCompaction | undefined => {
  const notice = content[COMPACTION_NOTICE_CONTENT_KEY];
  if (!isRecord(notice)) return undefined;
  const status = notice.status === undefined ? 'success' : notice.status;
  if (!isStatus(status)) return undefined;
  const failed = status === 'failed' || status === 'timeout';
  const beforeTokens = isAmount(notice.before_tokens) ? notice.before_tokens : undefined;
  if (beforeTokens === undefined && !failed) return undefined;
  const { startedAt: _ignored, ...fields } = readOptionalFields(notice);
  return {
    id: 'notice',
    phase: notice.mode === 'manual' ? 'manual' : 'notice',
    afterTool: 0,
    status,
    ...fields,
    ...(isTime(originTs) && { startedAt: originTs }),
    ...(beforeTokens !== undefined && { beforeTokens }),
  };
};
