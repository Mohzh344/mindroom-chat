import { EventStatus, RoomEvent } from 'matrix-js-sdk';
import React from 'react';
import { act, type ReactTestInstance } from 'react-test-renderer';
import { describe, expect, it, vi } from 'vitest';
import {
  create,
  createControlledRoomTimelineHarness,
  flushAsyncWork,
  makeEvent,
  makeRoom,
  makeTimeline,
  navigatePathMock,
  roomTimelineVirtualizerState,
  threadRenderStateMock,
} from '../test-utils/RoomTimeline.test.shared';
import { createPasteMarker } from '../../matrix/protocol/pasteAttachmentMarker';
import type { ThreadSummaryInfo } from '../../matrix/protocol/threadSummary';
import { importBeforeTests } from '../../../test/utils/importBeforeTests';

const forkPrefix = vi.hoisted(() => ({
  value: {
    events: [] as unknown[],
    parent: undefined as { roomId?: string; threadId: string; eventId: string } | undefined,
  },
}));
vi.mock('../../threads/fork/useThreadForkPrefix', () => ({
  useThreadForkPrefix: () => forkPrefix.value,
}));
vi.mock('../../threads/fork/ThreadForkDivider', async () => {
  const ReactImport = await import('react');
  return {
    ThreadForkDivider: (props: Record<string, unknown>) =>
      ReactImport.createElement('fork-divider', props),
  };
});

importBeforeTests(() => import('../RoomTimeline'));

const summary = (id: string, threadRootId: string, text: string, ts: number) =>
  makeEvent(id, {
    threadRootId,
    ts,
    content: {
      msgtype: 'm.notice',
      body: text,
      'io.mindroom.thread_summary': { version: 1, summary: text, message_count: 2 },
    },
  });

describe('a forked thread', () => {
  it("keeps parent live events out of the fork's own rows", async () => {
    const { RoomTimeline } = await import('../RoomTimeline');
    const prefix = [
      makeEvent('$parent', { isThreadRoot: true }),
      makeEvent('$p1', { threadRootId: '$parent' }),
    ];
    const root = makeEvent('$fork', { isThreadRoot: true });
    const reply = makeEvent('$r1', { threadRootId: '$fork' });
    const own = [root, reply];
    const rows = [...prefix, ...own];
    forkPrefix.value = { events: prefix, parent: { threadId: '$parent', eventId: '$p1' } };
    threadRenderStateMock.threadEvents = rows;
    threadRenderStateMock.ownThreadEvents = own;
    threadRenderStateMock.threadEventIndexMapRef.current = new Map(
      rows.map((event, index) => [event.getId(), index])
    );
    const liveEvents = [root];
    const room = makeRoom({ liveEvents });
    room.createThread('$fork', root, [reply]);
    const Harness = createControlledRoomTimelineHarness(RoomTimeline as never);
    let renderer: ReturnType<typeof create> | undefined;
    try {
      await act(async () => {
        renderer = create(React.createElement(Harness, { room, threadId: '$fork' }));
        await flushAsyncWork();
      });
      const emit = room.__listeners.get(RoomEvent.Timeline)!;
      const arrive = (event: ReturnType<typeof makeEvent>) =>
        emit(event, room, false, false, { liveEvent: true });
      const threadReply = (id: string, threadRootId: string) =>
        makeEvent(id, { threadRootId, relation: { rel_type: 'm.thread', event_id: threadRootId } });
      const redact = (id: string, redacted: ReturnType<typeof makeEvent>) => {
        liveEvents.push(redacted);
        const targetId = redacted.getId();
        arrive(
          makeEvent(id, { type: 'm.room.redaction', isRedaction: true, associatedId: targetId })
        );
      };
      const { setSupplementalThreadEvents } = threadRenderStateMock;
      setSupplementalThreadEvents.mockClear();

      act(() => {
        arrive(threadReply('$parent-reply', '$parent'));
        arrive(
          makeEvent('$reaction', {
            type: 'm.reaction',
            relation: { rel_type: 'm.annotation', event_id: '$p1' },
          })
        );
        redact('$p1-redaction', makeEvent('$p1', { isRedacted: true, content: {} }));
      });
      expect(setSupplementalThreadEvents).not.toHaveBeenCalled();

      const forkReply = threadReply('$fork-reply', '$fork');
      const redactedReply = makeEvent('$r1', { isRedacted: true, content: {} });
      act(() => {
        arrive(forkReply);
        redact('$r1-redaction', redactedReply);
      });
      expect(setSupplementalThreadEvents.mock.calls).toEqual([
        ['$fork', [forkReply]],
        ['$fork', [redactedReply]],
      ]);
    } finally {
      act(() => renderer?.unmount());
    }
  });

  it('shows the divider over a paste-started fork, with parent rows above it and only its own counted', async () => {
    const { RoomTimeline } = await import('../RoomTimeline');
    const parentRoot = makeEvent('$parent', { isThreadRoot: true, ts: 1_000 });
    const prefix = [
      parentRoot,
      makeEvent('$p1', { threadRootId: '$parent', ts: 2_000 }),
      summary('$p2', '$parent', 'Lisbon trip', 2_500),
    ];
    const fileName = 'mindroom-paste-aabbcc.txt';
    const submission = { id: 'fork-paste' };
    const root = makeEvent('$fork', {
      ts: 3_000,
      content: {
        msgtype: 'm.file',
        body: fileName,
        url: 'mxc://example.org/paste',
        'io.mindroom.submission': submission,
        'io.mindroom.fork': { thread_id: '$parent', event_id: '$p2' },
      },
    });
    const reply = makeEvent('$r1', {
      threadRootId: '$fork',
      ts: 4_000,
      content: {
        msgtype: 'm.text',
        body: createPasteMarker({ id: 'paste-aabbcc', chars: 24000, fileName }),
        'io.mindroom.submission': submission,
      },
    });
    const own = [root, reply];
    const rows = [...prefix, ...own];
    forkPrefix.value = {
      events: prefix,
      parent: { threadId: '$parent', eventId: '$p2' },
    };
    const timeline = makeTimeline(own, { backwardToken: null });
    const noReactions = { getChildEventsForEvent: () => undefined };
    const timelineSet = {
      getLiveTimeline: () => timeline,
      getTimelineForEvent: () => undefined,
      relations: noReactions,
    };
    const room = makeRoom({ liveEvents: [root] });
    const roomTimelineSet = { ...room.getUnfilteredTimelineSet(), relations: noReactions };
    room.getUnfilteredTimelineSet = () => roomTimelineSet;
    room.getThread = () =>
      ({
        rootEvent: root,
        events: [reply],
        getUnfilteredTimelineSet: () => timelineSet,
      }) as never;
    threadRenderStateMock.threadEvents = rows;
    threadRenderStateMock.ownThreadEvents = own;
    threadRenderStateMock.threadEventIndexMapRef.current = new Map(
      rows.map((event, index) => [event.getId(), index])
    );
    roomTimelineVirtualizerState.virtualIndexes = rows.map((_, index) => index);
    const onStoreThreadSummary = vi.fn();
    const Harness = createControlledRoomTimelineHarness(RoomTimeline as never);
    let renderer: ReturnType<typeof create> | undefined;
    try {
      await act(async () => {
        renderer = create(
          React.createElement(Harness, { room, threadId: '$fork', onStoreThreadSummary })
        );
        await flushAsyncWork();
      });

      // Each tile: its row's message and whether the divider sits above it.
      const tiles = renderer!.root
        .findAll((node) => node.type === 'div' && node.props['data-virtual-index'] !== undefined)
        .map((tile: ReactTestInstance) => [
          tile.props['data-virtual-index'],
          tile.findAll((node) => (node.type as unknown) === 'fork-divider').length,
        ]);
      expect(tiles).toEqual([
        [0, 0],
        [1, 0],
        [2, 0],
        [3, 1],
        [4, 0],
      ]);
      const divider = renderer!.root.find((node) => (node.type as unknown) === 'fork-divider');
      expect(divider.props.parent).toEqual({ threadId: '$parent', eventId: '$p2' });
      expect(divider.props.root).toBe(parentRoot);
      // Sent forks do not wrap parent context rows with the unsent draft prefix treatment.
      expect(
        renderer!.root.findAll((node) => node.props['data-fork-draft-prefix'] === 'true')
      ).toHaveLength(0);

      // The fork's title and count come from its own messages, never from the parent's.
      const stored = onStoreThreadSummary.mock.calls.filter(([threadId]) => threadId === '$fork');
      expect(stored.length).toBeGreaterThan(0);
      const storedInfos = stored.flatMap(
        ([, ...infos]) => infos as (ThreadSummaryInfo | undefined)[]
      );
      expect(storedInfos.some((info) => info?.summaryText === 'Lisbon trip')).toBe(false);
    } finally {
      act(() => renderer?.unmount());
    }
  });

  it('shows the fork divider above the root even when a cross-room prefix is empty and ignores target room summaryMap', async () => {
    const { RoomTimeline } = await import('../RoomTimeline');
    const root = makeEvent('$fork', {
      ts: 3_000,
      content: {
        body: 'Continuing in Project Beta',
        'io.mindroom.fork': {
          room_id: '!alpha:example.org',
          thread_id: '$parent',
          event_id: '$p2',
        },
      },
    });
    const own = [root];
    forkPrefix.value = {
      events: [],
      parent: { roomId: '!alpha:example.org', threadId: '$parent', eventId: '$p2' },
    };
    const timeline = makeTimeline(own, { backwardToken: null });
    const timelineSet = {
      getLiveTimeline: () => timeline,
      getTimelineForEvent: () => undefined,
    };
    const room = makeRoom({ liveEvents: [root] });
    room.getThread = () =>
      ({
        rootEvent: root,
        events: [],
        getUnfilteredTimelineSet: () => timelineSet,
      }) as never;
    threadRenderStateMock.threadEvents = own;
    threadRenderStateMock.ownThreadEvents = own;
    threadRenderStateMock.threadEventIndexMapRef.current = new Map([['$fork', 0]]);
    roomTimelineVirtualizerState.virtualIndexes = [0];
    const Harness = createControlledRoomTimelineHarness(RoomTimeline as never);
    let renderer: ReturnType<typeof create> | undefined;
    try {
      await act(async () => {
        renderer = create(
          React.createElement(Harness, {
            room,
            threadId: '$fork',
            summaryMap: new Map([['$parent', { summaryText: 'Wrong target summary' }]]),
          })
        );
        await flushAsyncWork();
      });

      const divider = renderer!.root.find((node) => (node.type as unknown) === 'fork-divider');
      expect(divider.props.parent).toEqual({
        roomId: '!alpha:example.org',
        threadId: '$parent',
        eventId: '$p2',
      });
      expect(divider.props.summaryInfo).toBeUndefined();
    } finally {
      act(() => renderer?.unmount());
    }
  });
});

describe('a fork draft', () => {
  it('shows the thread up to its fork point, read-only, with the Forking divider under that row', async () => {
    const { RoomTimeline } = await import('../RoomTimeline');
    const { Message } = await import('../../messages/Message');
    const root = makeEvent('$parent', { isThreadRoot: true, ts: 1_000 });
    const a = makeEvent('$a', { threadRootId: '$parent', ts: 2_000 });
    const b = makeEvent('$b', { threadRootId: '$parent', ts: 3_000 });
    const later = makeEvent('$later', { threadRootId: '$parent', ts: 4_000 });
    forkPrefix.value = { events: [], parent: undefined };
    const rows = [root, a, b];
    const timeline = makeTimeline([root, a, b, later], { backwardToken: null });
    const timelineSet = {
      getLiveTimeline: () => timeline,
      getTimelineForEvent: () => undefined,
    };
    const room = makeRoom({ liveEvents: [root] });
    room.getThread = () =>
      ({
        rootEvent: root,
        events: [a, b, later],
        getUnfilteredTimelineSet: () => timelineSet,
      }) as never;
    // The render state cut the thread at $b; its own events stay whole.
    threadRenderStateMock.threadEvents = rows;
    threadRenderStateMock.ownThreadEvents = [...rows, later] as never;
    threadRenderStateMock.forkPointIndex = 2;
    threadRenderStateMock.threadEventIndexMapRef.current = new Map(
      rows.map((event, index) => [event.getId(), index])
    );
    roomTimelineVirtualizerState.virtualIndexes = rows.map((_, index) => index);
    const Harness = createControlledRoomTimelineHarness(RoomTimeline as never);
    let renderer: ReturnType<typeof create> | undefined;
    try {
      await act(async () => {
        renderer = create(
          React.createElement(Harness, {
            room,
            threadId: '$parent',
            forkAt: '$b',
          })
        );
        await flushAsyncWork();
      });

      const dividers = renderer!.root
        .findAll((node) => node.type === 'div' && node.props['data-virtual-index'] !== undefined)
        .map((tile: ReactTestInstance) => [
          tile.props['data-virtual-index'],
          tile
            .findAll((node) => (node.type as unknown) === 'fork-divider')
            .map((divider) => divider.props.variant),
        ]);
      expect(dividers).toEqual([
        [0, []],
        [1, []],
        [2, ['forking']],
      ]);
      const divider = renderer!.root.find((node) => (node.type as unknown) === 'fork-divider');
      expect(divider.props.parent).toEqual({ threadId: '$parent', eventId: '$b' });

      // What the fork will show of its parent, as the fork shows it: nothing to answer here.
      const prefixWrappers = renderer!.root.findAll(
        (node) => node.type === 'div' && node.props['data-fork-draft-prefix'] === 'true'
      );
      expect(prefixWrappers).toHaveLength(3);
      expect(
        prefixWrappers.every(
          (wrapper) =>
            wrapper.findAll((node) => (node.type as unknown) === 'fork-divider').length === 0
        )
      ).toBe(true);

      const messages = renderer!.root.findAllByType(Message);
      expect(messages).toHaveLength(3);
      messages.forEach(({ props }) => {
        expect(props.onReplyClick).toBeUndefined();
        expect(props.onOpenInOriginalThread).toBeDefined();
      });
    } finally {
      act(() => renderer?.unmount());
    }
  });

  it('keeps every row read-only while its fork point is not among them, a failed edit too', async () => {
    const { RoomTimeline } = await import('../RoomTimeline');
    const { Message } = await import('../../messages/Message');
    const { FailedSendActions } = await import('../../messages/FailedSendActions');
    const root = makeEvent('$parent', { isThreadRoot: true, ts: 1_000 });
    const a = makeEvent('$a', { threadRootId: '$parent', ts: 2_000 }) as ReturnType<
      typeof makeEvent
    > & { __editedEvent?: unknown };
    // An edit of `$a` in the parent that failed to send: Retry would send it into the parent.
    const failedEdit = makeEvent('$failed-edit', { content: { body: 'edited' } }) as ReturnType<
      typeof makeEvent
    > & { status?: EventStatus };
    failedEdit.status = EventStatus.NOT_SENT;
    a.__editedEvent = failedEdit;
    forkPrefix.value = { events: [], parent: undefined };
    const rows = [root, a];
    const timeline = makeTimeline(rows, { backwardToken: null });
    const room = makeRoom({ liveEvents: [root] });
    room.getThread = () =>
      ({
        rootEvent: root,
        events: [a],
        getUnfilteredTimelineSet: () => ({
          getLiveTimeline: () => timeline,
          getTimelineForEvent: () => undefined,
        }),
      }) as never;
    threadRenderStateMock.threadEvents = rows;
    threadRenderStateMock.ownThreadEvents = rows;
    threadRenderStateMock.forkPointIndex = undefined;
    threadRenderStateMock.threadEventIndexMapRef.current = new Map(
      rows.map((event, index) => [event.getId(), index])
    );
    roomTimelineVirtualizerState.virtualIndexes = rows.map((_, index) => index);
    const Harness = createControlledRoomTimelineHarness(RoomTimeline as never);
    let renderer: ReturnType<typeof create> | undefined;
    try {
      await act(async () => {
        renderer = create(
          React.createElement(Harness, { room, threadId: '$parent', forkAt: '$not-loaded' })
        );
        await flushAsyncWork();
      });

      const messages = renderer!.root.findAllByType(Message);
      expect(messages).toHaveLength(2);
      messages.forEach(({ props }) => expect(props.onReplyClick).toBeUndefined());
      expect(renderer!.root.findAllByType(FailedSendActions)).toEqual([]);
    } finally {
      act(() => renderer?.unmount());
    }
  });

  it('keeps the selected destination room when clicking "Fork from here" inside an Alpha -> Beta draft', async () => {
    const { RoomTimeline } = await import('../RoomTimeline');
    const { Message } = await import('../../messages/Message');
    const root = makeEvent('$parent', {
      roomId: '!alpha:example.org',
      isThreadRoot: true,
      ts: 1_000,
    });
    const a = makeEvent('$a', { roomId: '!alpha:example.org', threadRootId: '$parent', ts: 2_000 });
    const b = makeEvent('$b', { roomId: '!alpha:example.org', threadRootId: '$parent', ts: 3_000 });
    forkPrefix.value = { events: [], parent: undefined };
    const rows = [root, a, b];
    const timeline = makeTimeline(rows, { backwardToken: null });
    const alphaRoom = Object.assign(
      makeRoom({ roomId: '!alpha:example.org', liveEvents: [root] }),
      {
        name: 'Project Alpha',
      }
    );
    alphaRoom.getThread = () =>
      ({
        rootEvent: root,
        events: [a, b],
        getUnfilteredTimelineSet: () => ({
          getLiveTimeline: () => timeline,
          getTimelineForEvent: () => undefined,
        }),
      }) as never;
    const betaRoom = Object.assign(makeRoom({ roomId: '!beta:example.org' }), {
      name: 'Project Beta',
    });
    threadRenderStateMock.threadEvents = rows;
    threadRenderStateMock.ownThreadEvents = rows;
    threadRenderStateMock.forkPointIndex = 2;
    threadRenderStateMock.threadEventIndexMapRef.current = new Map(
      rows.map((event, index) => [event.getId(), index])
    );
    roomTimelineVirtualizerState.virtualIndexes = rows.map((_, index) => index);
    const Harness = createControlledRoomTimelineHarness(RoomTimeline as never);
    let renderer: ReturnType<typeof create> | undefined;
    try {
      await act(async () => {
        renderer = create(
          React.createElement(Harness, {
            room: alphaRoom,
            threadId: '$parent',
            forkAt: '$b',
            extraProps: { forkTargetRoom: betaRoom },
          })
        );
        await flushAsyncWork();
      });

      const divider = renderer!.root.find((node) => (node.type as unknown) === 'fork-divider');
      expect(divider.props.targetRoomName).toBe('Project Beta');

      const messages = renderer!.root.findAllByType(Message);
      expect(messages).toHaveLength(3);
      act(() => {
        messages[1]!.props.onForkClick?.('$a');
      });

      expect(navigatePathMock).toHaveBeenCalledTimes(1);
      const [navPath] = navigatePathMock.mock.calls[0]!;
      const url = new URL(navPath, 'https://chat.example.org');
      expect(url.pathname).toBe('/home/!beta:example.org');
      expect(Object.fromEntries(url.searchParams)).toEqual({
        forkRoom: '!alpha:example.org',
        forkThread: '$parent',
        forkAt: '$a',
      });
    } finally {
      act(() => renderer?.unmount());
    }
  });

  it('omits the draft compose divider when canCompose is false while keeping parent rows framed', async () => {
    const { RoomTimeline } = await import('../RoomTimeline');
    const root = makeEvent('$parent', { isThreadRoot: true, ts: 1_000 });
    const a = makeEvent('$a', { threadRootId: '$parent', ts: 2_000 });
    forkPrefix.value = { events: [], parent: undefined };
    const rows = [root, a];
    const timeline = makeTimeline(rows, { backwardToken: null });
    const timelineSet = {
      getLiveTimeline: () => timeline,
      getTimelineForEvent: () => undefined,
    };
    const room = makeRoom({ liveEvents: [root] });
    room.getThread = () =>
      ({
        rootEvent: root,
        events: [a],
        getUnfilteredTimelineSet: () => timelineSet,
      }) as never;
    threadRenderStateMock.threadEvents = rows;
    threadRenderStateMock.ownThreadEvents = rows;
    threadRenderStateMock.forkPointIndex = 1;
    threadRenderStateMock.threadEventIndexMapRef.current = new Map(
      rows.map((event, index) => [event.getId(), index])
    );
    roomTimelineVirtualizerState.virtualIndexes = [0, 1];
    const Harness = createControlledRoomTimelineHarness(RoomTimeline as never);
    let renderer: ReturnType<typeof create> | undefined;
    try {
      await act(async () => {
        renderer = create(
          React.createElement(Harness, {
            room,
            threadId: '$parent',
            forkAt: '$a',
            extraProps: { canCompose: false },
          })
        );
        await flushAsyncWork();
      });

      expect(
        renderer!.root.findAll((node) => (node.type as unknown) === 'fork-divider')
      ).toHaveLength(0);
      expect(
        renderer!.root.findAll(
          (node) => node.type === 'div' && node.props['data-fork-draft-prefix'] === 'true'
        )
      ).toHaveLength(2);
    } finally {
      act(() => renderer?.unmount());
    }
  });
});
