import { isRecord } from '../../lib/isRecord';
import { getLongTextSource } from './longText';

export const TRIGGER_HEALTH_KEY = 'io.mindroom.trigger_health';
export const TRIGGER_HEALTH_SOURCE_KIND = 'trigger_health';

export type TriggerHealthStatus = 'failed' | 'recovered';

export type TriggerHealthInfo = {
  status: TriggerHealthStatus;
  triggerId: string;
  errorCode?: string;
  detail?: string;
  rawBody: string;
};

const nonEmpty = (value: unknown) =>
  typeof value === 'string' ? value.trim() || undefined : undefined;

export const readTriggerHealth = (content: Record<string, unknown>): TriggerHealthInfo | null => {
  const health = content[TRIGGER_HEALTH_KEY];
  if (!isRecord(health)) return null;
  const { status } = health;
  if (status !== 'failed' && status !== 'recovered') return null;
  const isLongTextFile = content.msgtype === 'm.file' && getLongTextSource(content) !== undefined;
  if (content.msgtype !== 'm.notice' && !isLongTextFile) return null;
  const triggerId = nonEmpty(health.trigger_id);
  if (!triggerId) return null;
  const errorCode = nonEmpty(health.error_code);
  const detail = nonEmpty(health.detail);
  return {
    status,
    triggerId,
    ...(errorCode && { errorCode }),
    ...(detail && { detail }),
    rawBody: typeof content.body === 'string' ? content.body : '',
  };
};
