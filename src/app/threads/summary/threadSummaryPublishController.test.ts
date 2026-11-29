import React from 'react';
import { act, create } from 'react-test-renderer';
import { describe, expect, it, vi } from 'vitest';
import type { ThreadSummaryInfo } from '../../matrix/protocol/threadSummary';
import type { MatrixEvent, Thread } from 'matrix-js-sdk';
import {
  clearThreadSummarySharedState,
  getThreadSummaryStateSnapshot,
  storeThreadSummaryInState,
  subscribeToThreadSummaryState,
  type ThreadSummaryWriter,
} from '../../event-store/threads/threadSummaryState';
import { useThreadSummaryPublishController } from './threadSummaryPublishController';

const makeSummaryEvent = (summaryText: string, generatedAt: string, messageCount: number) =>
  ({
    getContent: () => ({
      msgtype: 'm.notice',
      body: summaryText,
      'io.mindroom.thread_summary': {
        version: 1,
        summary: summaryText,
        generated_at: generatedAt,
        message_count: messageCount,
      },
    }),
  }) as MatrixEvent;

const roomId = '!room:example.org';
const sessionId = 'summary-publish';

const SummaryPublishHarness = ({
  onStoreThreadSummary,
  threadId,
  thread,
  threadEvents = [makeSummaryEvent('Summary', '2026-01-01T00:00:00Z', 1)],
  threadSummaryInfoMap,
}: {
  onStoreThreadSummary: ThreadSummaryWriter;
  threadId?: string;
  thread?: Pick<Thread, 'events' | 'timeline'>;
  threadEvents?: MatrixEvent[];
  threadSummaryInfoMap?: Map<string, ThreadSummaryInfo>;
}) => {
  useThreadSummaryPublishController({
    onStoreThreadSummary,
    room: { roomId, getThread: () => null },
    sessionId,
    thread,
    threadEvents,
    threadId,
    threadSummaryInfoMap,
  });
  return null;
};

describe('useThreadSummaryPublishController', () => {
  it('does not publish summaries under a local-echo route id', () => {
    const onStoreThreadSummary = vi.fn();

    act(() => {
      create(
        React.createElement(SummaryPublishHarness, {
          onStoreThreadSummary,
          threadId: '~!room:example.org:txn-root',
        })
      );
    });

    expect(onStoreThreadSummary).not.toHaveBeenCalled();
  });

  it('publishes room summaries in one batch through a wrapped writer', async () => {
    const writer: ThreadSummaryWriter = (rootId, ...infos) => {
      storeThreadSummaryInState(sessionId, roomId, rootId, ...infos);
    };
    const threadSummaryInfoMap = new Map([
      ['$first', { summaryText: 'First title' }],
      ['$second', { summaryText: 'Second title' }],
    ]);
    const notify = vi.fn();
    const unsubscribe = subscribeToThreadSummaryState(sessionId, roomId, notify);
    try {
      await act(async () => {
        create(
          React.createElement(SummaryPublishHarness, {
            onStoreThreadSummary: writer,
            threadSummaryInfoMap,
          })
        );
      });
      expect(notify).toHaveBeenCalledOnce();
      expect(getThreadSummaryStateSnapshot(sessionId, roomId)).toEqual(threadSummaryInfoMap);
    } finally {
      unsubscribe();
      clearThreadSummarySharedState(sessionId);
    }
  });

  it('publishes candidates from all active thread sources', () => {
    const onStoreThreadSummary = vi.fn();
    const visible = makeSummaryEvent('Visible title', '2026-01-03T00:00:00Z', 3);
    const loaded = makeSummaryEvent('Loaded title', '2026-01-02T00:00:00Z', 2);
    const timeline = makeSummaryEvent('Timeline title', '2026-01-01T00:00:00Z', 1);

    act(() => {
      create(
        React.createElement(SummaryPublishHarness, {
          onStoreThreadSummary,
          threadId: '$thread',
          threadEvents: [visible],
          thread: { events: [loaded], timeline: [timeline] },
        })
      );
    });

    expect(onStoreThreadSummary).toHaveBeenCalledExactlyOnceWith(
      '$thread',
      expect.objectContaining({ summaryText: 'Visible title' }),
      expect.objectContaining({ summaryText: 'Loaded title' }),
      expect.objectContaining({ summaryText: 'Timeline title' })
    );
  });
});
