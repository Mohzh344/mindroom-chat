// @vitest-environment jsdom
import { act, cleanup, render, screen } from '@testing-library/react';
import { createClient, MatrixEvent, MatrixEventEvent, Room } from 'matrix-js-sdk';
import { afterEach, expect, it, vi } from 'vitest';
import { ClientConfigProvider, type ClientConfig } from '../../config/useClientConfig';
import { createDefaultThreadFilterState } from '../../event-store/threads/roomThreadOverviewModel';
import { AI_RUN_METADATA_KEY } from '../../matrix/protocol/aiRun';
import { MatrixClientProvider } from '../../matrix/hooks/useMatrixClient';
import type { MessageRenderer } from '../../plugins/messageRenderers';
import {
  buildCrossRoomThreadIndexEntry,
  type CrossRoomThreadIndexEntry,
} from '../cross-room/crossRoomThreadIndex';
import { AllThreadCardRow } from './AllThreadCardRow';
import { makeSpaceThreadEntry } from './allThreads.test.shared';
import { filterAndSortMultiRoomThreads } from './allThreadsModel';

vi.mock('../../plugins/pluginEntries', () => ({
  pluginEntries: [
    {
      id: 'example-preview',
      version: '1.0.0',
      plugin: {
        messageRenderers: [
          {
            match: ({ content }) => 'com.example.preview' in content,
            Component: () => null,
            preview: ({ content }) => {
              const text = content['com.example.preview'];
              return typeof text === 'string' ? text : undefined;
            },
          },
        ] satisfies MessageRenderer[],
      },
    },
  ],
}));

afterEach(cleanup);

const NOW = 3000;

const makeCardFixture = () => {
  const userId = '@reader:example.org';
  const roomId = '!studio:example.org';
  const mx = createClient({ baseUrl: 'https://example.org', userId });
  vi.spyOn(mx, 'supportsThreads').mockReturnValue(true);
  const room = new Room(roomId, mx, userId, { timelineSupport: true });
  mx.store.storeRoom(room);

  const noop = () => undefined;
  const card = (entry: CrossRoomThreadIndexEntry, config: ClientConfig = {}) => (
    <MatrixClientProvider value={mx}>
      <ClientConfigProvider value={config}>
        <AllThreadCardRow
          entry={entry}
          roomItem={{ room, name: 'Studio', accentColor: 'blue' }}
          scrollRootRef={{ current: null }}
          showRoomBadge
          pinned={false}
          canToggle={false}
          canPin={false}
          resolving={false}
          pinning={false}
          menuOpen={false}
          passive={false}
          snoozeNow={NOW}
          metaVersion={0}
          onOpenThread={noop}
          onSetResolved={noop}
          onUnsnooze={noop}
          onPin={noop}
          onOpenMenu={noop}
        />
      </ClientConfigProvider>
    </MatrixClientProvider>
  );

  return { mx, room, userId, card };
};

it('shows renderer previews in the card and its accessible name, but keeps AI titles', () => {
  const { room, userId, card } = makeCardFixture();
  const message = (id: string, ts: number, content: Record<string, unknown>) =>
    new MatrixEvent({
      room_id: room.roomId,
      event_id: id,
      origin_server_ts: ts,
      type: 'm.room.message',
      sender: '@mindroom_helper:example.org',
      content,
    });
  const root = message('$root', 1000, {
    msgtype: 'm.text',
    body: 'Studio notes',
    'com.example.preview': 'Studio card',
  });
  const reply = message('$reply', 2000, {
    msgtype: 'm.audio',
    body: 'sample.ogg',
    'm.relates_to': { rel_type: 'm.thread', event_id: '$root' },
    'org.matrix.msc3245.voice': {},
    'com.example.preview': '  Listen to\n the excerpt  ',
  });
  room.getUnfilteredTimelineSet().addLiveEvent(root, { addToState: false });
  room.createThread('$root', root, [reply], false);

  const row = (summaryText?: string, config?: ClientConfig) =>
    card(
      buildCrossRoomThreadIndexEntry({
        room,
        threadRootId: '$root',
        currentUserId: userId,
        summaryInfo: summaryText ? { summaryText } : undefined,
      })!,
      config
    );

  const view = render(row());
  expect(screen.getByText('Studio card')).toBeTruthy();
  expect(screen.getByText(/: Listen to the excerpt$/)).toBeTruthy();
  expect(
    screen.getByRole('button', { name: /Open thread: Studio card.*Listen to the excerpt/ })
  ).toBeTruthy();

  view.rerender(row('Recording session'));
  expect(
    screen.getByRole('button', { name: /Open thread: Recording session.*Listen to the excerpt/ })
  ).toBeTruthy();

  const disabled = {
    homeserverList: ['example.org'],
    plugins: { 'example-preview': { enabled: false } },
  };
  view.rerender(row(undefined, disabled));
  expect(
    screen.getByRole('button', { name: /Open thread: Studio notes.*Voice message/ })
  ).toBeTruthy();
});

it('reacts to a non-latest agent reply edit without a new index entry or meta version', () => {
  const { mx, room, userId, card } = makeCardFixture();
  const agent = '@mindroom_larch:example.org';
  const run = (provider: string) => ({
    [AI_RUN_METADATA_KEY]: { version: 1, model: { provider } },
  });
  const message = (id: string, ts: number, sender: string, content: Record<string, unknown> = {}) =>
    new MatrixEvent({
      room_id: room.roomId,
      event_id: id,
      origin_server_ts: ts,
      type: 'm.room.message',
      sender,
      content: { msgtype: 'm.text', body: 'Workshop notes', ...content },
    });
  const relation = { 'm.relates_to': { rel_type: 'm.thread', event_id: '$root' } };
  const root = message('$root', 1000, userId);
  const older = message('$older', 2000, agent, { ...relation, ...run('openai') });
  const newer = message('$newer', 3000, userId, relation);
  room.getUnfilteredTimelineSet().addLiveEvent(root, { addToState: false });
  room.createThread('$root', root, [older, newer], false);
  const entry = buildCrossRoomThreadIndexEntry({
    room,
    threadRootId: '$root',
    currentUserId: userId,
  })!;
  const { container } = render(card(entry));
  const provider = () =>
    container.querySelector('[data-compact-card-model-badge]')?.getAttribute('data-model-provider');
  expect(provider()).toBe('openai');

  act(() => {
    older.makeReplaced(
      message('$edit', 4000, agent, {
        'm.relates_to': { rel_type: 'm.replace', event_id: '$older' },
        'm.new_content': { msgtype: 'm.text', body: 'Updated notes', ...run('google') },
      })
    );
    mx.emit(MatrixEventEvent.Replaced, older);
  });
  expect(provider()).toBe('google');
});

it('drops Later styling while a scheduled thread has an unanswered question', () => {
  const { room, card } = makeCardFixture();
  const { roomId } = room;
  const entry = makeSpaceThreadEntry({
    roomId,
    threadRootId: '$scheduled',
    summaryText: 'Weekly draft',
    lastActivityTs: NOW - 1000,
    scheduledTaskCount: 1,
  });
  const question = {
    eventId: '$question',
    senderId: '@mindroom_helper:example.org',
    text: 'Use this draft?',
    options: [{ key: '👍', label: 'Yes' }],
  };
  const row = (waiting: boolean) => {
    const { entryByKey } = filterAndSortMultiRoomThreads({
      entries: [entry],
      roomsById: new Map([[roomId, { name: 'Studio' }]]),
      allowedRoomIds: new Set([roomId]),
      filterState: createDefaultThreadFilterState(),
      hasMindroomAgents: true,
      snoozeNow: NOW,
      signalsOf: () => ({
        mentionedMe: false,
        newCount: 0,
        newSenderIds: [],
        automation: false,
        pendingQuestion: waiting ? question : undefined,
      }),
    });
    return card(entryByKey.get(entry.key)!);
  };
  const laterResting = () =>
    screen
      .getByRole('button', { name: /Open thread: Weekly draft/ })
      .getAttribute('data-thread-later-resting');

  const view = render(row(false));
  expect(laterResting()).toBe('true');
  view.rerender(row(true));
  expect(laterResting()).toBeNull();
  view.rerender(row(false));
  expect(laterResting()).toBe('true');
});
