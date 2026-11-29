import { classifyThreadWorkflow, threadReturnTs } from '../../event-store/threads/threadWorkflow';
import type { ThreadRecord } from '../../event-store/threads/types';

/** The board's columns, left to right. */
export const THREAD_BOARD_COLUMNS = ['working', 'later', 'open', 'done'] as const;
export type ThreadBoardColumn = (typeof THREAD_BOARD_COLUMNS)[number];

/** Open is the board's label for the shared Needs you bucket. */
export const threadBoardColumn = ({ status }: ThreadRecord, now: number): ThreadBoardColumn => {
  const bucket = classifyThreadWorkflow(status, now);
  return bucket === 'needsYou' ? 'open' : bucket;
};

const newestFirst = (a: ThreadRecord, b: ThreadRecord) =>
  (b.status.lastActivityTs ?? 0) - (a.status.lastActivityTs ?? 0);

/**
 * The threads of `records` in their columns: Working and Done newest activity first, Open its
 * unread threads first, Later soonest first (the active snooze's end, else the next run,
 * unknown times last).
 */
export const groupThreadBoard = (
  records: ReadonlyMap<string, ThreadRecord>,
  now: number
): Record<ThreadBoardColumn, string[]> => {
  const columns: Record<ThreadBoardColumn, ThreadRecord[]> = {
    working: [],
    later: [],
    open: [],
    done: [],
  };
  records.forEach((record) => {
    if (!record.status.isIgnored) columns[threadBoardColumn(record, now)].push(record);
  });
  const soonest = (a: ThreadRecord, b: ThreadRecord) =>
    threadReturnTs(a.status, now) - threadReturnTs(b.status, now) || newestFirst(a, b);
  const unreadFirst = (a: ThreadRecord, b: ThreadRecord) =>
    Number(b.status.isUnread) - Number(a.status.isUnread) || newestFirst(a, b);
  const ids = (list: ThreadRecord[]) => list.map((record) => record.threadRootId);
  return {
    working: ids(columns.working.sort(newestFirst)),
    later: ids(columns.later.sort(soonest)),
    open: ids(columns.open.sort(unreadFirst)),
    done: ids(columns.done.sort(newestFirst)),
  };
};
