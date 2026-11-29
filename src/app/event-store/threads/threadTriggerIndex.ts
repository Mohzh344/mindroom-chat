/** The trigger row fields the thread model uses, independent of the transport. */
export type ThreadTrigger = {
  relation: string;
  threadMode: string | null;
  targetThreadId: string | null;
  targetRoomId: string | null;
  enabled: boolean;
  disabledReason: string | null;
  pausedReason: string | null;
  expiresAt: number | null;
  description: string;
};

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

export const isActiveThreadTrigger = (trigger: ThreadTrigger, roomId: string, now: number) =>
  trigger.relation === 'target' &&
  trigger.threadMode === 'thread' &&
  Boolean(trigger.targetThreadId) &&
  (!trigger.targetRoomId || trigger.targetRoomId === roomId) &&
  trigger.enabled === true &&
  !trigger.disabledReason &&
  !trigger.pausedReason &&
  (trigger.expiresAt === null || trigger.expiresAt > now);

export const indexThreadTriggers = (
  triggers: readonly ThreadTrigger[],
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

export const getActiveThreadTriggers = <Trigger extends ThreadTrigger>(
  triggers: readonly Trigger[],
  roomId: string,
  rootId: string,
  now: number
) =>
  triggers.filter(
    (trigger) => trigger.targetThreadId === rootId && isActiveThreadTrigger(trigger, roomId, now)
  );

export const activeThreadTriggerExpiryTimes = (
  triggers: readonly ThreadTrigger[],
  roomId: string,
  rootId?: string
) =>
  triggers.flatMap((trigger) =>
    (rootId === undefined || trigger.targetThreadId === rootId) &&
    isActiveThreadTrigger(trigger, roomId, -Infinity)
      ? [trigger.expiresAt ?? undefined]
      : []
  );
