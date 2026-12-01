// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { useEffect, type ReactNode } from 'react';
import type { Room } from 'matrix-js-sdk';
import {
  classifyStaleThreads,
  type StaleThreadCutoffDays,
} from '../../event-store/threads/staleThreads';
import { DAY_MS } from '../../event-store/threads/threadTimeFilter';
import type { ThreadRecord } from '../../event-store/threads/types';
import { resolveThreadsBatch } from '../tags/useMutateThreadTags';
import ResolveOldThreadsDialog from './ResolveOldThreadsDialog';

const { mx } = vi.hoisted(() => ({ mx: {} }));
vi.mock('../../matrix/hooks/useMatrixClient', () => ({ useMatrixClient: () => mx }));
vi.mock('../tags/useMutateThreadTags', () => ({ resolveThreadsBatch: vi.fn() }));
vi.mock('./useRoomStaleThreads', () => ({
  useRoomStaleThreads: ({
    enabled,
    records,
  }: {
    enabled: boolean;
    records: ReadonlyMap<string, ThreadRecord>;
  }) => {
    const classifyForDays = (cutoffDays?: StaleThreadCutoffDays) =>
      classifyStaleThreads({
        records: enabled ? records.values() : [],
        pinnedIds: new Set(),
        now,
        cutoffDays,
      });
    return { ...(enabled && classifyForDays()), classifyForDays, now, refreshNow: () => undefined };
  },
}));
vi.mock('../../ui/Modal500', () => ({
  Modal500: function TestModal({
    children,
    requestClose,
  }: {
    children: ReactNode;
    requestClose: () => void;
  }) {
    useEffect(() => {
      const keyDown = (event: KeyboardEvent) => {
        if (event.key === 'Escape') requestClose();
      };
      document.addEventListener('keydown', keyDown);
      return () => document.removeEventListener('keydown', keyDown);
    }, [requestClose]);
    return <div role="dialog">{children}</div>;
  },
}));
vi.mock('react-i18next', async () => {
  const { translateFromEn } = await import('../../../test/utils/i18n');
  return { useTranslation: () => ({ t: translateFromEn, i18n: { language: 'en' } }) };
});

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

const now = Date.UTC(2026, 10, 30);
const room = { roomId: '!room:example.org' } as Room;
function record(id: string, title: string, ageDays: number): ThreadRecord {
  return {
    roomId: room.roomId,
    threadRootId: id,
    absoluteIndex: 0,
    presentation: {
      rootPreviewText: title,
      summaryInfo: undefined,
      summaryText: undefined,
      primarySummaryText: undefined,
      recentThreadSummaryText: undefined,
      latestReplyPreviewText: undefined,
      lastSenderId: undefined,
      lastSenderDisplayName: undefined,
      messageCount: 3,
      participantIds: [],
      replyParticipantIds: [],
    },
    status: {
      isKnownThreadRoot: true,
      replyCount: 2,
      isResolved: false,
      isUnread: false,
      isStreaming: false,
      scheduledTaskCount: 0,
      tags: [],
      lastActivityTs: now - ageDays * DAY_MS,
    },
    cache: { eventCount: 0, relationSnapshotComplete: false, tailLoaded: false },
  };
}

function setup() {
  const onClose = vi.fn();
  const records = [
    record('$first', 'Kitchen updates', 45),
    record('$second', 'Budget draft', 41),
    record('$third', 'Travel plans', 20),
    record('$protected', 'Reference notes', 45),
  ];
  const pinnedIds = new Set(['$protected']);
  const opener = document.createElement('button');
  const refreshNow = vi.fn();
  const review = (reviewRecords: ThreadRecord[]) => (
    <ResolveOldThreadsDialog
      room={room}
      classifyForDays={(cutoffDays) =>
        classifyStaleThreads({ records: reviewRecords, cutoffDays, pinnedIds, now })
      }
      now={now}
      refreshNow={refreshNow}
      opener={opener}
      canSubmit
      onClose={onClose}
    />
  );
  const { rerender } = render(review(records));
  return {
    onClose,
    pinnedIds,
    rerenderWithRecord: (row: ThreadRecord) => rerender(review([...records, row])),
  };
}

const button = (name: string) => screen.getByRole<HTMLButtonElement>('button', { name });
const checkbox = (name: string) => screen.getByRole<HTMLInputElement>('checkbox', { name });

it('reviews old threads with every row selected and lets the reader change the selection', () => {
  setup();
  expect(
    screen.getByText(
      'Resolved threads are not deleted. They stay searchable under Done, and you can reopen them any time.'
    )
  ).toBeDefined();
  expect(checkbox('Kitchen updates').checked).toBe(true);
  expect(checkbox('Budget draft').checked).toBe(true);
  expect(screen.getByRole('status').textContent).toBe('2 of 2 selected');
  expect(screen.getAllByText(/3 msgs/)).toHaveLength(2);

  fireEvent.click(checkbox('Kitchen updates'));
  expect(screen.getByRole('status').textContent).toBe('1 of 2 selected');
  expect(button('Resolve 1 thread').disabled).toBe(false);
  fireEvent.click(button('None'));
  expect(screen.getByRole('status').textContent).toBe('0 of 2 selected');
  expect(button('Resolve 0 threads').disabled).toBe(true);
  fireEvent.click(button('Select all'));
  expect(button('Resolve 2 threads').disabled).toBe(false);
});

it('keeps manual unchecks across cutoffs and explains automatically skipped threads', () => {
  setup();
  fireEvent.click(checkbox('Kitchen updates'));
  const summary = screen.getByText('Skipped automatically (1)').closest('summary')!;
  expect(summary.closest('details')?.open).toBe(false);
  expect(summary.textContent).toContain('1 Pinned');
  fireEvent.click(summary);
  expect(summary.closest('details')?.open).toBe(true);
  expect(screen.getByText('Reference notes')).toBeDefined();
  expect(screen.getByText('Pinned')).toBeDefined();
  fireEvent.click(button('60 days'));
  expect(screen.getByText('No threads are eligible at this cutoff.')).toBeDefined();
  expect(screen.queryByText('Skipped automatically (1)')).toBeNull();
  fireEvent.click(button('14 days'));
  expect(checkbox('Kitchen updates').checked).toBe(false);
  expect(checkbox('Travel plans').checked).toBe(true);
  expect(screen.getByRole('status').textContent).toBe('2 of 3 selected');

  fireEvent.click(checkbox('Travel plans'));
  fireEvent.click(button('30 days'));
  fireEvent.click(button('Select all'));
  fireEvent.click(button('14 days'));
  expect(checkbox('Kitchen updates').checked).toBe(true);
  expect(checkbox('Travel plans').checked).toBe(false);
});

it('leaves newly arrived eligible threads unchecked in an open review', async () => {
  const { onClose, rerenderWithRecord } = setup();
  vi.mocked(resolveThreadsBatch).mockResolvedValue({ resolvedIds: ['$first'], failedIds: [] });
  fireEvent.click(button('None'));
  fireEvent.click(checkbox('Kitchen updates'));

  rerenderWithRecord(record('$late-root', 'Tool inventory', 35));
  expect(checkbox('Tool inventory').checked).toBe(false);
  expect(screen.getByRole('status').textContent).toBe('1 of 3 selected');

  fireEvent.click(button('14 days'));
  expect(checkbox('Tool inventory').checked).toBe(false);
  expect(checkbox('Travel plans').checked).toBe(true);
  fireEvent.click(checkbox('Travel plans'));
  expect(screen.getByRole('status').textContent).toBe('1 of 4 selected');
  fireEvent.click(button('Resolve 1 thread'));
  expect(resolveThreadsBatch).toHaveBeenCalledExactlyOnceWith(
    mx,
    room,
    ['$first'],
    expect.anything()
  );
  await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
});

it('submits only the checked threads still eligible at click time', async () => {
  const { onClose, pinnedIds } = setup();
  vi.mocked(resolveThreadsBatch).mockResolvedValue({ resolvedIds: ['$first'], failedIds: [] });
  fireEvent.click(button('14 days'));
  fireEvent.click(checkbox('Travel plans'));
  pinnedIds.add('$second');
  fireEvent.click(button('Resolve 2 threads'));
  expect(resolveThreadsBatch).toHaveBeenCalledWith(mx, room, ['$first'], expect.anything());
  await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
});

async function renderReview(records: ReadonlyMap<string, ThreadRecord>) {
  const { useStaleCleanupDialog } = await import('./useStaleCleanupDialog');
  function Review({
    enabled,
    triggersFetching = false,
  }: {
    enabled: boolean;
    triggersFetching?: boolean;
  }) {
    const { staleCleanup, staleDialog } = useStaleCleanupDialog({
      room,
      records,
      pinnedEventIds: [],
      enabled,
      triggersFetching,
      snoozeNow: now,
    });
    return (
      <>
        {staleCleanup && (
          <button type="button" onClick={(event) => staleCleanup.onOpen(event.currentTarget)}>
            Review
          </button>
        )}
        {staleDialog}
      </>
    );
  }
  const { rerender } = render(<Review enabled />);
  return (enabled: boolean, triggersFetching = false) =>
    rerender(<Review enabled={enabled} triggersFetching={triggersFetching} />);
}

it('keeps the review through trigger refresh and reconnect, without accepting new writes', async () => {
  const records = new Map(
    [
      record('$first', 'Kitchen updates', 52),
      record('$second', 'Budget draft', 41),
      record('$third', 'Travel plans', 38),
    ].map((row) => [row.threadRootId, row])
  );
  const setEnabled = await renderReview(records);
  fireEvent.click(button('Review'));
  const unchecked = await screen.findByRole<HTMLInputElement>('checkbox', { name: 'Travel plans' });
  fireEvent.click(unchecked);
  unchecked.focus();

  setEnabled(true, true);
  expect(button('Review')).toBeDefined();
  expect(checkbox('Travel plans').checked).toBe(false);
  expect(button('Resolve 2 threads').disabled).toBe(true);
  fireEvent.click(button('Resolve 2 threads'));
  expect(resolveThreadsBatch).not.toHaveBeenCalled();
  setEnabled(true);
  expect(button('Resolve 2 threads').disabled).toBe(false);

  setEnabled(false);
  expect(screen.queryByRole('button', { name: 'Review' })).toBeNull();
  expect(document.activeElement).toBe(unchecked);
  expect(checkbox('Travel plans').checked).toBe(false);
  expect(button('Resolve 2 threads').disabled).toBe(true);
  fireEvent.click(button('Resolve 2 threads'));
  expect(resolveThreadsBatch).not.toHaveBeenCalled();

  setEnabled(true);
  type Result = Awaited<ReturnType<typeof resolveThreadsBatch>>;
  let finish!: (result: Result) => void;
  vi.mocked(resolveThreadsBatch).mockReturnValue(
    new Promise((resolve) => {
      finish = resolve;
    })
  );
  fireEvent.click(button('Resolve 2 threads'));
  expect(button('Resolving…').disabled).toBe(true);
  for (const name of ['Close', 'Cancel', '14 days', '30 days', '60 days', 'Select all', 'None']) {
    expect(button(name).disabled).toBe(true);
  }
  expect(checkbox('Budget draft').disabled).toBe(true);
  fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
  expect(screen.getByRole('dialog')).toBeDefined();
  setEnabled(false);
  finish({ resolvedIds: ['$first'], failedIds: ['$second'] });
  expect((await screen.findByRole('alert')).textContent).toBe(
    'Could not finish resolving 1 thread.'
  );
  expect(checkbox('Travel plans').checked).toBe(false);
  expect(screen.getByRole<HTMLButtonElement>('button', { name: /^Resolve \d/ }).disabled).toBe(true);
  fireEvent.click(button('Cancel'));
  expect(screen.queryByRole('dialog')).toBeNull();
});

it('offers Retry and Close on a failed load, and reopening tries the dialog again', async () => {
  vi.resetModules(); // Do not reuse the lazy part loaded by the reconnect test.
  vi.doMock('./ResolveOldThreadsDialog', () => {
    throw new TypeError('Failed to fetch dynamically imported module');
  });
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  try {
    await renderReview(new Map());
    fireEvent.click(button('Review'));
    expect(await screen.findByRole('button', { name: 'Retry' })).toBeDefined();
    expect(screen.getByRole('dialog')).toBeDefined();
    fireEvent.click(button('Close'));
    expect(screen.queryByRole('dialog')).toBeNull();

    vi.doUnmock('./ResolveOldThreadsDialog');
    fireEvent.click(button('Review'));
    expect(await screen.findByText('No threads are eligible at this cutoff.')).toBeDefined();
  } finally {
    vi.doUnmock('./ResolveOldThreadsDialog');
    warn.mockRestore();
  }
});
