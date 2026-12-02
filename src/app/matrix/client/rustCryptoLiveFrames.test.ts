// @vitest-environment node

import {
  EncryptionSettings,
  OlmMachine,
  RoomId,
  UserId,
  DeviceId,
  initAsync,
} from '@matrix-org/matrix-sdk-crypto-wasm';
import { createClient, MatrixEvent, MemoryStore, Room, type MatrixClient } from 'matrix-js-sdk';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createBackfillScheduler } from '../../event-store/engine/backfillScheduler';
import { readThreadHistory } from '../../event-store/threads/readThreadHistory';

const ROOM_ID = '!room:example';
const AGENT_ID = '@agent:example';
const VIEWER_ID = '@alice:example';

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });

// Only what the Rust crypto backend asks for while it starts and checks the key backup.
const fetchFn = vi.fn<typeof fetch>(async (input) => {
  const { pathname } = new URL(String(input));
  if (pathname.endsWith('/keys/upload')) return json({ one_time_key_counts: {} });
  if (pathname.endsWith('/keys/query')) return json({ device_keys: {} });
  if (pathname.endsWith('/room_keys/version')) {
    return json({ errcode: 'M_NOT_FOUND', error: 'No backup' }, 404);
  }
  return json({});
});

type EventDecryptorInternals = {
  eventDecryptor: { getEventsPendingRoomKey(roomId: string, sessionId: string): MatrixEvent[] };
  perSessionBackupDownloader: { onDecryptionKeyMissingError(roomId: string, id: string): void };
};

describe('Rust crypto decryption of live reply frames', () => {
  const clients: MatrixClient[] = [];
  let encryptedContent: Record<string, unknown>;

  beforeAll(async () => {
    await initAsync();
    // The agent's own session, which the viewer never received a key for.
    const agent = await OlmMachine.initialize(new UserId(AGENT_ID), new DeviceId('AGENT'));
    await agent.shareRoomKey(new RoomId(ROOM_ID), [], new EncryptionSettings());
    encryptedContent = JSON.parse(
      await agent.encryptRoomEvent(
        new RoomId(ROOM_ID),
        'io.mindroom.live',
        JSON.stringify({ v: 1, reply: '$reply' })
      )
    );
  });

  afterEach(() => {
    clients.splice(0).forEach((client) => client.stopClient());
  });

  const decryptAs = async (eventId: string) => {
    const client = createClient({
      baseUrl: 'https://matrix.example',
      userId: VIEWER_ID,
      deviceId: 'VIEWER',
      accessToken: 'token',
      store: new MemoryStore(),
      fetchFn,
    });
    clients.push(client);
    await client.initRustCrypto({ useIndexedDB: false });
    const internals = client.getCrypto() as unknown as EventDecryptorInternals;
    const backupDownload = vi.spyOn(
      internals.perSessionBackupDownloader,
      'onDecryptionKeyMissingError'
    );
    const event = new MatrixEvent({
      type: 'm.room.encrypted',
      content: encryptedContent,
      sender: AGENT_ID,
      room_id: ROOM_ID,
      event_id: eventId,
      origin_server_ts: Date.now(),
    });

    await client.decryptEventIfNeeded(event);

    const getPending = () =>
      internals.eventDecryptor.getEventsPendingRoomKey(
        ROOM_ID,
        encryptedContent.session_id as string
      );
    return { client, event, getPending, pending: getPending(), backupDownload };
  };

  it('keeps a timeline event without its key pending and asks the key backup for it', async () => {
    const { event, pending, backupDownload } = await decryptAs('$timeline');

    expect(event.isDecryptionFailure()).toBe(true);
    expect(pending).toEqual([event]);
    expect(backupDownload).toHaveBeenCalledWith(ROOM_ID, encryptedContent.session_id);
  });

  it('drops a live frame without its key instead of keeping it pending', async () => {
    const { event, pending, backupDownload } = await decryptAs('$io.mindroom.live.1');

    expect(event.isDecryptionFailure()).toBe(true);
    expect(pending).toEqual([]);
    expect(backupDownload).not.toHaveBeenCalled();
  });

  it('drops a sub-agent frame without its key the same way', async () => {
    const { event, pending, backupDownload } = await decryptAs('$io.mindroom.live.subagents.1');

    expect(event.isDecryptionFailure()).toBe(true);
    expect(pending).toEqual([]);
    expect(backupDownload).not.toHaveBeenCalled();
  });

  it.each(['after decryption fails', 'before decryption settles'])(
    'releases only the detached thread history copy when aborted %s',
    async (timing) => {
      const id = '$timeline';
      const { client, event: live, getPending } = await decryptAs(id);
      const room = new Room(ROOM_ID, client, VIEWER_ID);
      vi.spyOn(room, 'findEventById').mockReturnValue(live);
      const page = { chunk: [], recursion_depth: 2 };
      vi.spyOn(client, 'fetchRelations').mockResolvedValue(page);
      vi.spyOn(client.http, 'authedRequest').mockResolvedValue(live.event);
      const closing = new AbortController();
      const decrypt = client.decryptEventIfNeeded.bind(client);
      const attempt = vi.spyOn(client, 'decryptEventIfNeeded');
      if (timing === 'before decryption settles') {
        attempt.mockImplementation((copy) => {
          const inFlight = decrypt(copy);
          // MatrixEvent starts the actual SDK attempt in a microtask, after this abort.
          closing.abort();
          return inFlight;
        });
      }
      const history = await readThreadHistory(
        {
          mx: client,
          room,
          scheduler: createBackfillScheduler(),
          signal: closing.signal,
        },
        id
      );
      const copy = attempt.mock.calls[0]?.[0];
      expect(copy).not.toBe(live);
      expect(copy?.getId()).toBe(id);
      expect(copy?.isDecryptionFailure()).toBe(true);
      if (timing === 'after decryption fails') {
        expect(history.events[0]).toBe(copy);
        expect(getPending()).toHaveLength(2);
        expect(getPending()[1]).toBe(copy);
        closing.abort();
      } else {
        expect(history.events).toEqual([]);
      }
      const pending = getPending();
      expect(pending).toHaveLength(1);
      expect(pending[0]).toBe(live);
    }
  );
});
