import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { createClient, Room, type IEvent } from 'matrix-js-sdk';
import { expect, it, vi } from 'vitest';
import { createSessionId } from '../../matrix/session/sessions';
import { subscribeToThreadSummaryState } from '../threads/threadSummaryState';
import * as cacheDb from './db';
import { persistRoomChunkWithPreferLive } from './eventRepository';

it('verifies and publishes the committed summary notices of multiple threads in one batch', async () => {
  globalThis.indexedDB = new IDBFactory();
  cacheDb.resetCacheStoreForTesting();
  const mx = createClient({ baseUrl: 'https://example.org', userId: '@alice:example.org' });
  const roomId = '!summary-batch:example.org';
  const room = new Room(roomId, mx, mx.getSafeUserId());
  const sessionId = createSessionId(mx.getHomeserverUrl(), mx.getSafeUserId());
  const message = (eventId: string, content: Record<string, unknown>): Partial<IEvent> => ({
    event_id: eventId,
    room_id: roomId,
    origin_server_ts: 1,
    sender: '@alice:example.org',
    type: 'm.room.message',
    content,
  });
  const notice = (id: string, rootId: string, summary: string) =>
    message(id, {
      msgtype: 'm.notice',
      body: summary,
      'io.mindroom.thread_summary': { summary },
      'm.relates_to': { rel_type: 'm.thread', event_id: rootId },
    });
  const notify = vi.fn();
  const unsubscribe = subscribeToThreadSummaryState(sessionId, roomId, notify);
  const load = vi.spyOn(cacheDb, 'loadCachedEventsAcrossRoomScopes');
  const save = vi.spyOn(cacheDb, 'saveCachedThreadSummaries');
  try {
    const redacted = notice('$redacted', '$root-b', 'Must not surface');
    await persistRoomChunkWithPreferLive({
      mx,
      sessionId,
      room,
      chunk: [
        {
          ...message('$redaction', {}),
          type: 'm.room.redaction',
          redacts: redacted.event_id,
        },
      ],
    });
    const roots = ['$root-a', '$root-b'].map((id) =>
      message(id, { msgtype: 'm.text', body: 'Root' })
    );
    await persistRoomChunkWithPreferLive({
      mx,
      sessionId,
      room,
      chunk: [
        ...roots,
        notice('$a', '$root-a', 'First title'),
        notice('$b', '$root-b', 'Second title'),
        redacted,
      ],
    });
    await vi.waitFor(() => expect(save).toHaveBeenCalledOnce());
    const verified = load.mock.calls.filter(
      ([, , ids]) => ids.includes('$a') || ids.includes('$b')
    );
    expect(verified).toHaveLength(1);
    expect(verified[0]?.[2]).toEqual(expect.arrayContaining(['$a', '$b']));
    expect(save).toHaveBeenCalledWith(
      sessionId,
      roomId,
      new Map([
        ['$root-a', expect.objectContaining({ eventId: '$a', summaryText: 'First title' })],
        ['$root-b', expect.objectContaining({ eventId: '$b', summaryText: 'Second title' })],
      ])
    );
    expect(notify).toHaveBeenCalledOnce();
  } finally {
    unsubscribe();
    vi.restoreAllMocks();
  }
});
