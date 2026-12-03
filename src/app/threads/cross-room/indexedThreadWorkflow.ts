import { classifyThreadWorkflow, isQuietThread } from '../../event-store/threads/threadWorkflow';
import { overlayCrossRoomEntryWorkflow } from '../../event-store/threads/threadWorkflowOverlay';
import type { CrossRoomThreadIndexEntry } from './crossRoomThreadIndex';
import type { ThreadSignals } from './threadSignals';

/** How the sidebar and SDK classify an indexed thread, after overlaying live waiting signals. */
export function readIndexedThreadWorkflow(
  rawEntry: CrossRoomThreadIndexEntry,
  now: number,
  isPinned: boolean,
  readSignals: (entry: CrossRoomThreadIndexEntry) => ThreadSignals | undefined
) {
  let signals: ThreadSignals | undefined;
  const { entry } = overlayCrossRoomEntryWorkflow(rawEntry, {
    now,
    readSignals: (candidate) => (signals = readSignals(candidate)),
  });
  const bucket = classifyThreadWorkflow(entry.threadRecord.status, now);
  if (bucket !== 'needsYou') return { entry, bucket, quietInput: undefined };

  signals ??= readSignals(entry);
  const quietInput = {
    ...entry.threadRecord.status,
    isPinned,
    isUnread: entry.isUnread,
    lastActivityTs: entry.lastActivityTs,
    snoozedUntilTs: entry.snoozedUntilTs,
    signals,
  };
  return {
    entry,
    bucket: isQuietThread(quietInput, now) ? ('quiet' as const) : bucket,
    quietInput,
  };
}
