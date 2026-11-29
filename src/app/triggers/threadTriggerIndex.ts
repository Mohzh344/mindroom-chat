import type { RoomTrigger } from './roomTriggersApi';

export type ThreadTriggerState = {
  activeTriggerCount: number;
  activeTriggerDescriptions: readonly string[];
};

export const sameThreadTriggerState = (
  left: Partial<ThreadTriggerState> | undefined,
  right: Partial<ThreadTriggerState> | undefined
): boolean => {
  const a = left?.activeTriggerDescriptions;
  const b = right?.activeTriggerDescriptions;
  return (
    left?.activeTriggerCount === right?.activeTriggerCount &&
    (a === b || (a?.length === b?.length && !!a?.every((description, i) => description === b?.[i])))
  );
};

export const isActiveThreadTrigger = (trigger: RoomTrigger, roomId: string, now: number) =>
  trigger.relation === 'target' &&
  trigger.threadMode === 'thread' &&
  Boolean(trigger.targetThreadId) &&
  (!trigger.targetRoomId || trigger.targetRoomId === roomId) &&
  trigger.enabled === true &&
  !trigger.disabledReason &&
  !trigger.pausedReason &&
  (trigger.expiresAt === null || trigger.expiresAt > now);

export const indexThreadTriggers = (
  triggers: readonly RoomTrigger[],
  roomId: string,
  now: number
): Map<string, ThreadTriggerState> => {
  const byThread = new Map<
    string,
    { activeTriggerCount: number; activeTriggerDescriptions: string[] }
  >();
  for (const trigger of triggers) {
    const { targetThreadId, description } = trigger;
    if (!targetThreadId || !isActiveThreadTrigger(trigger, roomId, now)) continue;
    const state = byThread.get(targetThreadId);
    if (state) state.activeTriggerCount = state.activeTriggerDescriptions.push(description);
    else
      byThread.set(targetThreadId, {
        activeTriggerCount: 1,
        activeTriggerDescriptions: [description],
      });
  }
  return byThread;
};

export const getActiveThreadTriggers = (
  triggers: readonly RoomTrigger[],
  roomId: string,
  rootId: string,
  now: number
) =>
  triggers.filter(
    (trigger) => trigger.targetThreadId === rootId && isActiveThreadTrigger(trigger, roomId, now)
  );

export const activeThreadTriggerExpiryTimes = (
  triggers: readonly RoomTrigger[],
  roomId: string,
  rootId?: string
) =>
  triggers.flatMap((trigger) =>
    (rootId === undefined || trigger.targetThreadId === rootId) &&
    isActiveThreadTrigger(trigger, roomId, -Infinity)
      ? [trigger.expiresAt ?? undefined]
      : []
  );
