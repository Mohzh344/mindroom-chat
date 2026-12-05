import { RelationType, type MatrixEvent } from 'matrix-js-sdk';
import { isRecord } from '../../lib/isRecord';
import { MINDROOM_TOOL_TRACE_KEY } from './toolTrace';

export const SILENT_SCHEDULE_RUN_EVENT_TYPE = 'io.mindroom.scheduled.run';
export const SILENT_SCHEDULE_TRIGGER_EVENT_TYPE = 'io.mindroom.scheduled.trigger';
const SILENT_SCHEDULED_KEY = 'io.mindroom.silent_scheduled';
const RUN_KEY = 'io.mindroom.scheduled_run';

export const isSilentScheduledContent = (content: unknown): boolean =>
  isRecord(content) && content[SILENT_SCHEDULED_KEY] === true;

export const isSilentScheduledEvent = (event: {
  getType?: () => string | undefined;
  getWireContent?: () => unknown;
  getContent?: () => unknown;
}): boolean =>
  event.getType?.() === SILENT_SCHEDULE_RUN_EVENT_TYPE ||
  isSilentScheduledContent(event.getWireContent?.()) ||
  isSilentScheduledContent(event.getContent?.());

const referenceRoot = (relation: unknown): string | undefined =>
  isRecord(relation) && relation.rel_type === RelationType.Reference
    ? typeof relation.event_id === 'string'
      ? relation.event_id
      : ''
    : undefined;

export const silentRunWireReference = (event: MatrixEvent): string | undefined => {
  const content = event.getWireContent();
  return isSilentScheduledContent(content) ? referenceRoot(content['m.relates_to']) : undefined;
};

export const silentRunTargets = (event: MatrixEvent): string[] => {
  const content = event.getContent<Record<string, unknown>>();
  const run = content[RUN_KEY];
  return [
    referenceRoot(event.getRelation()),
    referenceRoot(content['m.relates_to']),
    isRecord(run) ? text(run.thread_id) : undefined,
  ].filter((id): id is string => id !== undefined);
};

const text = (value: unknown): string | undefined =>
  typeof value === 'string' ? value.trim() || undefined : undefined;
const timestamp = (value: unknown): value is number =>
  typeof value === 'number' && value >= 0 && value <= 8.64e15;

export const readSilentRun = (event: MatrixEvent) => {
  if (event.getType() !== SILENT_SCHEDULE_RUN_EVENT_TYPE || event.isRedacted()) return undefined;
  const id = event.getId();
  const sender = event.getSender();
  const content = event.getContent<Record<string, unknown>>();
  const run = content[RUN_KEY];
  if (!id || !sender || !isRecord(run) || run.version !== 1) return undefined;
  const { outcome, started_at_ms: startedAt, ended_at_ms: endedAt } = run;
  const taskId = text(run.task_id);
  const agent = text(run.agent_name);
  if (
    !taskId ||
    !agent ||
    !text(run.trigger_event_id) ||
    !timestamp(startedAt) ||
    !timestamp(endedAt) ||
    endedAt < startedAt ||
    (outcome !== 'no_report' && outcome !== 'suppressed')
  ) {
    return undefined;
  }
  const trace = content[MINDROOM_TOOL_TRACE_KEY];
  return {
    id,
    taskId,
    sender,
    agent,
    outcome,
    startedAt,
    endedAt,
    content,
    description: text(run.description),
    prompt: text(run.prompt_preview),
    truncated:
      run.content_truncated === true || (isRecord(trace) && trace.content_truncated === true),
  };
};

export type SilentRun = NonNullable<ReturnType<typeof readSilentRun>>;
