import * as RustSdk from '@matrix-org/matrix-sdk-crypto-wasm';
import { createClient, EventType, MatrixEvent, Room, RoomStateEvent } from 'matrix-js-sdk';
import { logger } from 'matrix-js-sdk/lib/logger';
import { RustCrypto } from 'matrix-js-sdk/lib/rust-crypto/rust-crypto';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

const ROOM_ID = '!lantern:example.org';
const OWNER = '@rowan:example.org';
const PEER = '@sable:example.org';
const DEVICE = 'LANTERN';

const encryptionEvent = (content: { rotation_period_msgs?: number } = {}) =>
  new MatrixEvent({
    type: EventType.RoomEncryption,
    room_id: ROOM_ID,
    state_key: '',
    content: { algorithm: 'm.megolm.v1.aes-sha2', ...content },
  });

const membershipEvent = (eventId: string, userId: string, membership: 'join' | 'leave') =>
  new MatrixEvent({
    type: EventType.RoomMember,
    event_id: eventId,
    room_id: ROOM_ID,
    state_key: userId,
    sender: userId,
    content: { membership },
  });

const replay = async (crypto: RustCrypto, room: Room, duringReplay?: () => void) => {
  crypto.setCachedSyncReplay(true);
  try {
    await crypto.onCryptoEvent(room, encryptionEvent(), true);
    duringReplay?.();
  } finally {
    crypto.setCachedSyncReplay(false);
  }
};

describe('Rust crypto during cached sync replay', () => {
  let backend: RustCrypto | undefined;

  beforeAll(() => RustSdk.initAsync());
  afterEach(() => {
    backend?.stop();
    vi.restoreAllMocks();
  });

  const fixture = async () => {
    const client = createClient({
      baseUrl: 'https://matrix.example.org',
      userId: OWNER,
      accessToken: 'fixture-token',
      fetchFn: async (input) => {
        const { pathname } = new URL(String(input));
        if (pathname.endsWith('/room_keys/version')) {
          return Response.json({ errcode: 'M_NOT_FOUND', error: 'No backup' }, { status: 404 });
        }
        throw new Error(`Unexpected request: ${pathname}`);
      },
    });
    const device = new RustSdk.DeviceId(DEVICE);
    const machine = await RustSdk.OlmMachine.initialize(new RustSdk.UserId(OWNER), device);
    // The fixture has no remote devices. Keep key upload/query traffic out of these tests.
    vi.spyOn(machine, 'outgoingRequests').mockResolvedValue([]);
    const crypto = new RustCrypto(
      logger,
      machine,
      client.http,
      OWNER,
      DEVICE,
      client.secretStorage,
      client.cryptoCallbacks
    );
    backend = crypto;
    await crypto.checkKeyBackupAndEnable();
    const room = new Room(ROOM_ID, client, OWNER);
    const settings = vi.spyOn(machine, 'setRoomSettings');
    const tracking = vi.spyOn(machine, 'updateTrackedUsers');
    return { crypto, machine, room, settings, tracking };
  };

  it('defers room settings and device tracking until a live join', async () => {
    const { crypto, machine, room, settings, tracking } = await fixture();
    const join = (eventId: string, userId: string) => {
      const event = membershipEvent(eventId, userId, 'join');
      room.currentState.setStateEvents([event]);
      crypto.onRoomMembership(event, room.getMember(userId)!);
    };

    await replay(crypto, room, () => join('$cached-join', OWNER));
    expect(settings).not.toHaveBeenCalled();
    expect(tracking).not.toHaveBeenCalled();

    join('$live-join', PEER);
    await vi.waitFor(async () => {
      const users = await machine.trackedUsers();
      expect(Array.from(users, (user) => user.toString())).toContain(PEER);
    });
    expect(settings).toHaveBeenCalledOnce();
  });

  it.each(['send', 'prewarm'] as const)('initializes the cached room on %s', async (action) => {
    const { crypto, machine, room, settings } = await fixture();
    await replay(crypto, room);

    if (action === 'prewarm') {
      const share = vi.spyOn(machine, 'shareRoomKey');
      crypto.prepareToEncrypt(room);
      await vi.waitFor(() => expect(share).toHaveBeenCalledOnce());
      await expect(share.mock.results[0]?.value).resolves.toBeDefined();
    }

    const message = new MatrixEvent({
      type: EventType.RoomMessage,
      room_id: ROOM_ID,
      content: { msgtype: 'm.text', body: 'Hello from the lantern room' },
    });
    await crypto.encryptEvent(message, room);
    expect(message.getWireType()).toBe(EventType.RoomMessageEncrypted);
    expect(settings).toHaveBeenCalledOnce();
  });

  it('keeps cached encryption usable when Rust rejects a live downgrade', async () => {
    const { crypto, machine, room } = await fixture();
    const persisted = new RustSdk.RoomSettings();
    persisted.algorithm = RustSdk.EncryptionAlgorithm.MegolmV1AesSha2;
    persisted.sessionRotationPeriodMessages = 50;
    // Seed the Rust store without creating an SDK room encryptor.
    await machine.setRoomSettings(new RustSdk.RoomId(ROOM_ID), persisted);

    await crypto.onCryptoEvent(room, encryptionEvent({ rotation_period_msgs: 50 }), true);
    await crypto.onCryptoEvent(room, encryptionEvent({ rotation_period_msgs: 100 }));

    const current = await machine.getRoomSettings(new RustSdk.RoomId(ROOM_ID));
    expect(current?.sessionRotationPeriodMessages).toBe(50);

    const message = new MatrixEvent({
      type: EventType.RoomMessage,
      room_id: ROOM_ID,
      content: { msgtype: 'm.text', body: 'Hello' },
    });
    await crypto.encryptEvent(message, room);
    expect(message.getWireType()).toBe(EventType.RoomMessageEncrypted);
  });

  it('does not track an empty joined-member list when configuring a live room', async () => {
    const { crypto, room, tracking } = await fixture();
    const joinedMembers = vi.spyOn(room, 'getJoinedMembers');
    await crypto.onCryptoEvent(room, encryptionEvent());
    expect(joinedMembers).toHaveBeenCalledOnce();
    expect(tracking).not.toHaveBeenCalled();
  });

  it('invalidates the first live leave without creating an encryptor', async () => {
    const { crypto, machine, room, settings } = await fixture();
    await machine.shareRoomKey(new RustSdk.RoomId(ROOM_ID), [], new RustSdk.EncryptionSettings());
    const invalidate = vi.spyOn(machine, 'invalidateGroupSession');
    const joinedMembers = vi.spyOn(room, 'getJoinedMembers');
    room.currentState.on(RoomStateEvent.Events, crypto.onRoomStateEvent.bind(crypto));
    const cachedLeave = membershipEvent('$cached-leave', PEER, 'leave');
    await replay(crypto, room, () => room.currentState.setStateEvents([cachedLeave]));
    expect(invalidate).not.toHaveBeenCalled();

    // A gappy sync can report leave -> leave without a membership-change callback (MSC4268).
    room.currentState.setStateEvents([membershipEvent('$live-leave', PEER, 'leave')]);
    await vi.waitFor(() => expect(invalidate).toHaveBeenCalledOnce());
    await expect(invalidate.mock.results[0]?.value).resolves.toBe(true);
    expect(settings).not.toHaveBeenCalled();
    expect(joinedMembers).not.toHaveBeenCalled();
  });
});
