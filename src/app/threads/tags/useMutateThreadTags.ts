import { useCallback, useState } from 'react';
import { useStore } from 'jotai';
import { EventTimeline, type MatrixClient, type Room } from 'matrix-js-sdk';
import i18n from '../../i18n/i18n';
import { useInFlightKeys } from '../../lib/hooks/useInFlightKeys';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { createSessionId } from '../../matrix/session/sessions';
import {
  aggregateThreadTagEvents,
  buildPerTagEventContent,
  buildPerTagStateKey,
  isThreadResolved,
  MINDROOM_THREAD_TAGS_EVENT,
  normalizeTagName,
  RESOLVED_TAG,
  SNOOZED_TAG,
} from '../../event-store/threads/threadTags';
import { getResolvableThreadRootEvent } from '../../event-store/threads/threadResolvableRoot';
import { isThreadPinned } from '../../event-store/threads/threadPinning';
import { isSnoozedAt, parseThreadSnooze } from '../../event-store/threads/threadSnooze';
import {
  getThreadPrimarySummaryText,
  resolveThreadPrimaryPresentation,
} from '../../event-store/threads/threadPresentation';
import { replaceMatrixUserIdsWithDisplayNames } from '../../event-store/threads/threadMessagePreview';
import { truncateRecentThreadSummaryText } from '../../event-store/threads/recentThreadSummaryUtils';
import { getThreadSummaryStateSnapshot } from '../../event-store/threads/threadSummaryState';
import {
  clearPendingThreadTag,
  setPendingThreadTag,
  withPendingThreadTags,
} from './threadTagPending';
import {
  BatchUndoError,
  makeThreadResolveUndoEntry,
  threadResolveUndoAccountGuard,
  threadResolveUndoStackAtom,
  type ThreadResolveUndoEntry,
  type ThreadResolveUndoItem,
} from './threadResolveUndo';

export type UseMutateThreadTagsResult = {
  addTag: (threadRootId: string, tagName: string) => Promise<void>;
  removeTag: (threadRootId: string, tagName: string) => Promise<void>;
  setResolved: (threadRootId: string, resolved: boolean) => Promise<void>;
  /**
   * Snoozes the thread until a later time and resolves whether the snooze was written; a past
   * time or a pinned thread sets `error`.
   */
  snooze: (threadRootId: string, until: Date, note?: string) => Promise<boolean>;
  unsnooze: (threadRootId: string) => Promise<void>;
  updating: boolean;
  updatingThreadRootIds: ReadonlySet<string>;
  error: Error | null;
};

/**
 * Write hook for thread tag mutations.
 *
 * Each tag is its own state event (a JSON-array per-tag state key), so a write sets or removes
 * one tag and leaves the others, including ones another person sets at the same moment. The
 * write shows at once as a pending tag over the live tags until room state shows it.
 */
export type ThreadTagWriteExtra = {
  note?: string;
  data?: Record<string, unknown>;
  set_at?: string;
};

/**
 * Sends a single per-tag state event for `threadRootId` in `room`, publishing an optimistic
 * pending tag immediately and rolling it back if the write fails.
 */
export async function writeThreadTag(
  mx: MatrixClient,
  room: Room,
  threadRootId: string,
  tagName: string,
  present: boolean,
  extra: ThreadTagWriteExtra = {}
): Promise<void> {
  const userId = mx.getSafeUserId();
  const validThreadRootId = getResolvableThreadRootEvent(room, threadRootId)?.getId();
  if (!validThreadRootId) {
    throw new Error('Thread tags are only available for known thread roots.');
  }

  const stateKey = buildPerTagStateKey(validThreadRootId, tagName);
  const pinned = () => isThreadPinned(room, validThreadRootId);
  if (stateKey === buildPerTagStateKey(validThreadRootId, RESOLVED_TAG) && pinned()) {
    throw new Error('Pinned threads cannot be resolved.');
  }
  // A snooze set before the pin may still be lifted.
  if (present && stateKey === buildPerTagStateKey(validThreadRootId, SNOOZED_TAG) && pinned()) {
    throw new Error('Pinned threads cannot be snoozed.');
  }
  const content = present
    ? buildPerTagEventContent(userId, extra.note, extra.data, extra.set_at)
    : undefined;
  const pending: [rootId: string, tag: string] = [validThreadRootId, normalizeTagName(tagName)];
  // The pending tag is the content being sent: its author, time, note and data.
  setPendingThreadTag(room.roomId, ...pending, content ?? null);
  try {
    await mx.sendStateEvent(
      room.roomId,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      MINDROOM_THREAD_TAGS_EVENT as any,
      content ?? {},
      stateKey
    );
  } catch (err) {
    clearPendingThreadTag(room.roomId, ...pending);
    throw err;
  }
}

const getEffectiveThreadTags = (room: Room, threadRootId: string) => {
  const events =
    room
      .getLiveTimeline()
      .getState(EventTimeline.FORWARDS)
      ?.getStateEvents(MINDROOM_THREAD_TAGS_EVENT) ?? [];
  const live = aggregateThreadTagEvents(events).get(threadRootId) ?? { tags: {} };
  return withPendingThreadTags(room.roomId, threadRootId, live);
};

const getUndoTitle = (mx: MatrixClient, room: Room, threadRootId: string): string | undefined => {
  const sessionId = createSessionId(mx.getHomeserverUrl(), mx.getSafeUserId());
  const title = getThreadPrimarySummaryText(
    resolveThreadPrimaryPresentation({
      room,
      threadRootId,
      thread: room.getThread(threadRootId),
      rootEvent: getResolvableThreadRootEvent(room, threadRootId),
      preferredSummaryInfo: getThreadSummaryStateSnapshot(sessionId, room.roomId).get(threadRootId),
    }),
    i18n.t
  );
  return title
    ? truncateRecentThreadSummaryText(replaceMatrixUserIdsWithDisplayNames(room, title))
    : undefined;
};

/** Clears any `snoozed` tag on `threadRootId` in `room`. */
export const unsnoozeThread = (mx: MatrixClient, room: Room, threadRootId: string): Promise<void> =>
  writeThreadTag(mx, room, threadRootId, SNOOZED_TAG, false);

function pruneUndo(
  stack: readonly ThreadResolveUndoEntry[],
  roomId: string,
  rootIds: ReadonlySet<string>
): readonly ThreadResolveUndoEntry[] {
  let changed = false;
  const next = stack.flatMap((entry) => {
    if (entry.roomId !== roomId) return [entry];
    const items = entry.batch ?? [entry];
    const remaining = items.filter(({ threadRootId }) => !rootIds.has(threadRootId));
    if (items.length === remaining.length) return [entry];
    changed = true;
    const nextEntry = makeThreadResolveUndoEntry(roomId, remaining);
    return nextEntry ? [nextEntry] : [];
  });
  return changed ? next : stack;
}

/** Writes the resolve tag and starts clearing any snooze without waiting for the clear. */
async function writeResolve(
  mx: MatrixClient,
  room: Room,
  threadRootId: string,
  resolved: boolean,
  onClearError?: (error: unknown) => void
) {
  await writeThreadTag(mx, room, threadRootId, RESOLVED_TAG, resolved);
  if (!resolved) return {};
  try {
    const metadata = getEffectiveThreadTags(room, threadRootId).tags[SNOOZED_TAG];
    const clearing = metadata && unsnoozeThread(mx, room, threadRootId);
    const snooze =
      clearing &&
      metadata?.set_by === mx.getSafeUserId() &&
      isSnoozedAt(parseThreadSnooze(metadata)?.untilTs, Date.now())
        ? { metadata, clearing }
        : undefined;
    return { clearing, snooze };
  } catch (error) {
    if (!onClearError) throw error;
    onClearError(error);
    return {};
  }
}

/** Resolves or reopens a thread, ending its snooze on resolve and updating the app's Undo stack. */
export async function setThreadResolved(
  mx: MatrixClient,
  room: Room,
  threadRootId: string,
  resolved: boolean,
  store?: ReturnType<typeof useStore>
): Promise<void> {
  const sameAccount = store && threadResolveUndoAccountGuard(store);
  const shouldPushUndo =
    !!store && resolved && !isThreadResolved(getEffectiveThreadTags(room, threadRootId));
  const { clearing, snooze } = await writeResolve(mx, room, threadRootId, resolved);
  // The resolve already succeeded even if clearing the snooze takes longer or fails.
  if (store && sameAccount?.() && (shouldPushUndo || !resolved)) {
    const { roomId } = room;
    const title = shouldPushUndo ? getUndoTitle(mx, room, threadRootId) : undefined;
    store.set(threadResolveUndoStackAtom, (stack) => {
      const others = pruneUndo(stack, roomId, new Set([threadRootId]));
      return shouldPushUndo ? [...others, { roomId, threadRootId, title, snooze }] : others;
    });
  }
  if (clearing) await clearing;
}

/** Run at most four thread mutations at a time, keeping their results in input order. */
async function settleThreadWrites<T, R>(items: readonly T[], write: (item: T) => Promise<R>) {
  const results: PromiseSettledResult<R>[] = [];
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(4, items.length) }, async () => {
      while (next < items.length) {
        const index = next++;
        try {
          results[index] = { status: 'fulfilled', value: await write(items[index]!) };
        } catch (reason) {
          results[index] = { status: 'rejected', reason };
        }
      }
    })
  );
  return results;
}

export async function resolveThreadsBatch(
  mx: MatrixClient,
  room: Room,
  threadRootIds: readonly string[],
  store: ReturnType<typeof useStore>
): Promise<{ resolvedIds: string[]; failedIds: string[] }> {
  const sameAccount = threadResolveUndoAccountGuard(store);
  const ids = [...new Set(threadRootIds)];
  const results = await settleThreadWrites(
    ids,
    async (threadRootId): Promise<ThreadResolveUndoItem | undefined> => {
      if (isThreadResolved(getEffectiveThreadTags(room, threadRootId))) return undefined;
      const onClearError = (error: unknown) => {
        const message = '[resolveThreadsBatch] Resolved thread but failed to clear its snooze:';
        // eslint-disable-next-line no-console
        console.error(message, threadRootId, error);
      };
      const { clearing, snooze } = await writeResolve(mx, room, threadRootId, true, onClearError);
      if (clearing) await clearing.catch(onClearError);
      return { threadRootId, snooze };
    }
  );
  const items = results.flatMap((result) =>
    result.status === 'fulfilled' ? (result.value ?? []) : []
  );
  const resolvedIds = items.map(({ threadRootId }) => threadRootId);
  const { roomId } = room;
  const entry = makeThreadResolveUndoEntry(roomId, items);
  if (entry && sameAccount()) {
    const undo = entry.batch
      ? entry
      : { ...entry, title: getUndoTitle(mx, room, entry.threadRootId) };
    store.set(threadResolveUndoStackAtom, (stack) => [
      ...pruneUndo(stack, roomId, new Set(resolvedIds)),
      undo,
    ]);
  }
  return {
    resolvedIds,
    failedIds: ids.filter((_id, index) => results[index]?.status === 'rejected'),
  };
}

async function undoResolveItem(mx: MatrixClient, room: Room, entry: ThreadResolveUndoItem) {
  await setThreadResolved(mx, room, entry.threadRootId, false);
  if (!entry.snooze) return;

  const { metadata, clearing } = entry.snooze;
  if (metadata.set_by !== mx.getSafeUserId()) return;
  // The resolve reports any clear failure. Wait so a slow clear cannot overwrite the restore.
  await clearing.catch(() => undefined);
  if (isSnoozedAt(parseThreadSnooze(metadata)?.untilTs, Date.now())) {
    // Activity compares human replies to the original snooze timestamp.
    await writeThreadTag(mx, room, entry.threadRootId, SNOOZED_TAG, true, metadata);
  }
}

/** Reopens a popped resolve and reinstates its snoozes if they have not expired. */
export async function undoThreadResolve(
  mx: MatrixClient,
  entry: ThreadResolveUndoEntry
): Promise<void> {
  const { batch, roomId } = entry;
  const room = mx.getRoom(roomId);
  if (!room) throw new Error('Thread room is unavailable.');
  if (!batch) return undoResolveItem(mx, room, entry);
  const results = await settleThreadWrites(batch, (item) => undoResolveItem(mx, room, item));
  const firstFailure = results.find((result) => result.status === 'rejected');
  if (!firstFailure) return;
  const failedItems = batch.filter((_item, index) => results[index]?.status === 'rejected');
  throw new BatchUndoError(firstFailure.reason, roomId, failedItems);
}

export const useMutateThreadTags = (room: Room): UseMutateThreadTagsResult => {
  const mx = useMatrixClient();
  const store = useStore();
  const [updatingThreadRootIds, run] = useInFlightKeys();
  const [error, setError] = useState<Error | null>(null);
  const runPending = useCallback(
    (threadRootId: string, task: () => Promise<void>) =>
      run(
        threadRootId,
        () => {
          setError(null);
          return task();
        },
        (err) => setError(err instanceof Error ? err : new Error(String(err)))
      ),
    [run]
  );

  const sendUpdate = useCallback(
    (
      threadRootId: string,
      tagName: string,
      present: boolean,
      extra: ThreadTagWriteExtra = {}
    ): Promise<boolean> =>
      runPending(threadRootId, () =>
        writeThreadTag(mx, room, threadRootId, tagName, present, extra)
      ),
    [mx, room, runPending]
  );

  const addTag = useCallback(
    async (threadRootId: string, tagName: string) => {
      await sendUpdate(threadRootId, tagName, true);
    },
    [sendUpdate]
  );

  const removeTag = useCallback(
    async (threadRootId: string, tagName: string) => {
      await sendUpdate(threadRootId, tagName, false);
    },
    [sendUpdate]
  );

  const setResolved = useCallback(
    async (threadRootId: string, resolved: boolean) => {
      await runPending(threadRootId, () =>
        setThreadResolved(mx, room, threadRootId, resolved, store)
      );
    },
    [mx, room, runPending, store]
  );

  const snooze = useCallback(
    async (threadRootId: string, until: Date, note?: string) => {
      if (!(until.getTime() > Date.now())) {
        setError(new Error('Snooze time must be in the future.'));
        return false;
      }
      return sendUpdate(threadRootId, SNOOZED_TAG, true, {
        note,
        data: { until: until.toISOString() },
      });
    },
    [sendUpdate]
  );

  const unsnooze = useCallback(
    async (threadRootId: string) => {
      await runPending(threadRootId, () => unsnoozeThread(mx, room, threadRootId));
    },
    [mx, room, runPending]
  );

  return {
    addTag,
    removeTag,
    setResolved,
    snooze,
    unsnooze,
    updating: updatingThreadRootIds.size > 0,
    updatingThreadRootIds,
    error,
  };
};
