// @vitest-environment jsdom
import { EventEmitter } from 'node:events';
import { act, renderHook } from '@testing-library/react';
import {
  ClientEvent,
  EventStatus,
  MatrixEvent,
  MatrixEventEvent,
  RoomEvent,
  RoomMemberEvent,
  SyncState,
  type MatrixClient,
  type Room,
} from 'matrix-js-sdk';
import { CryptoEvent } from 'matrix-js-sdk/lib/crypto-api';
import type { ReceivedToDeviceMessage } from 'matrix-js-sdk/lib/sync-accumulator';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { closeClient } from '../../matrix/client/closeClient';
import { commandCatalogStorageKey } from '../../preferences/accountStorageKeys';
import { LEGACY_MINDROOM_COMMANDS, type AgentCommandItem } from './agentCommands';
import { COMMAND_CATALOG_REQUEST, COMMAND_CATALOG_RESPONSE } from './commandCatalogProtocol';
import { getCommandCatalogController } from './commandCatalogController';
import { useRoomMindroomCommands } from './useRoomMindroomCommands';

const VIEWER = '@viewer:test';
const ROOM = '!command-room:test';
const OTHER_ROOM = '!other-room:test';
const REMOTE = '@admin:test';
const device = (user: string, signed = true) => ({
  userId: `@mindroom_${user}:test`,
  deviceId: user.toUpperCase(),
  curveKey: `key-${user}`,
  signed,
});
const replyTo = (eventId: string, key = 'm.in_reply_to') => ({ [key]: { event_id: eventId } });
const threadReplyTo = (threadId: string, eventId: string, fallingBack = false) => ({
  rel_type: 'm.thread',
  event_id: threadId,
  is_falling_back: fallingBack,
  ...replyTo(eventId),
});
const textEvent = (
  sender: string,
  body: string,
  id = '$reload',
  relation?: Record<string, unknown>
) =>
  new MatrixEvent({
    type: 'm.room.message',
    room_id: ROOM,
    event_id: id,
    sender,
    content: { msgtype: 'm.text', body, ...(relation && { 'm.relates_to': relation }) },
    origin_server_ts: Date.now(),
  });
const brew = {
  name: 'brew',
  syntax: '/brew <coffee>',
  description: 'Make coffee',
  builtin: false,
  aliases: ['coffee'],
};

const pour = { ...brew, name: 'pour', syntax: '/pour' };

let client: MatrixClient;
vi.mock('../../matrix/hooks/useMatrixClient', () => ({ useMatrixClient: () => client }));

const clients = new Set<MatrixClient>();
const testRoom = (roomId: string, members: Set<string>) =>
  ({
    roomId,
    getMember: (userId: string) => (members.has(userId) ? { userId, membership: 'join' } : null),
    getJoinedMembers: () => [...members].map((userId) => ({ userId, membership: 'join' })),
    membersLoaded: () => true,
    loadMembersIfNeeded: vi.fn(async () => []),
  }) as unknown as Room;

const setup = (devices: ReturnType<typeof device>[], viewer = VIEWER) => {
  const members = new Set([viewer, REMOTE, ...devices.map(({ userId }) => userId)]);
  const room = testRoom(ROOM, members);
  const otherMembers = new Set([viewer, REMOTE]);
  const otherRoom = testRoom(OTHER_ROOM, otherMembers);
  const events = new EventEmitter();
  const requests: { request_id: string; room_id: string; version: number }[] = [];
  const encrypt = vi.fn(
    async (_type: string, targets: typeof devices, payload: (typeof requests)[number]) => {
      requests.push(payload);
      return {
        eventType: 'm.room.encrypted',
        batch: targets.map(({ userId, deviceId }) => ({
          userId,
          deviceId,
          payload: { ciphertext: 'cipher' },
        })),
      };
    }
  );
  const send = vi.fn(async () => ({}));
  const sync = vi.fn((): SyncState | null => SyncState.Syncing);
  const mx = Object.assign(events, {
    getUserId: () => viewer,
    getRoom: (roomId: string) => [room, otherRoom].find((r) => r.roomId === roomId) ?? null,
    getSyncState: sync,
    stopClient: () => undefined,
    store: {},
    sendToDevice: send,
    getCrypto: () => ({
      getUserDeviceInfo: async (users: string[]) =>
        new Map(
          devices
            .filter(({ userId }) => users.includes(userId))
            .map(({ userId, deviceId, curveKey }) => [
              userId,
              new Map([[deviceId, { getIdentityKey: () => curveKey }]]),
            ])
        ),
      getDeviceVerificationStatus: async (_userId: string, deviceId: string) => ({
        signedByOwner: devices.find((d) => d.deviceId === deviceId)?.signed,
      }),
      encryptToDeviceMessages: encrypt,
    }),
  }) as unknown as MatrixClient;
  clients.add(mx);
  const controller = getCommandCatalogController(mx);
  const flush = () =>
    act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
  const reply = async (
    runtime: ReturnType<typeof device>,
    commands: AgentCommandItem[],
    contentOverrides: Record<string, unknown> = {},
    encryption?: Partial<NonNullable<ReceivedToDeviceMessage['encryptionInfo']>> | null
  ) => {
    events.emit(ClientEvent.ReceivedToDeviceMessage, {
      message: {
        type: COMMAND_CATALOG_RESPONSE,
        sender: runtime.userId,
        content: { ...requests.at(-1), revision: 'rev', commands, ...contentOverrides },
      },
      encryptionInfo:
        encryption === null
          ? null
          : {
              sender: runtime.userId,
              senderDevice: runtime.deviceId,
              senderCurve25519KeyBase64: runtime.curveKey,
              senderVerified: true,
              ...encryption,
            },
    });
    await flush();
  };
  const leave = (userId: string) => {
    members.delete(userId);
    events.emit(RoomMemberEvent.Membership, {}, { userId, roomId: ROOM, membership: 'leave' });
  };
  return {
    room,
    otherRoom,
    otherMembers,
    mx,
    controller,
    requests,
    send,
    encrypt,
    reply,
    flush,
    leave,
    events,
    sync,
  };
};

describe('room command discovery', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  });
  afterEach(() => {
    clients.forEach((mx) => closeClient(mx));
    clients.clear();
    localStorage.clear();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('sends only Olm requests to signed devices and accepts only a current authenticated reply for that room and request', async () => {
    const agent = device('alpha');
    const unsigned = device('unsigned', false);
    const h = setup([agent, unsigned]);
    h.controller.subscribe(h.room, vi.fn());
    await h.flush();
    expect(h.controller.snapshot(h.room)).toBe(LEGACY_MINDROOM_COMMANDS);
    expect(h.encrypt).toHaveBeenCalledExactlyOnceWith(
      COMMAND_CATALOG_REQUEST,
      [
        expect.objectContaining({
          userId: agent.userId,
          deviceId: agent.deviceId,
          curveKey: agent.curveKey,
        }),
      ],
      { version: 1, room_id: ROOM, request_id: expect.any(String) }
    );
    expect(h.send).toHaveBeenCalledExactlyOnceWith(
      'm.room.encrypted',
      new Map([[agent.userId, new Map([[agent.deviceId, { ciphertext: 'cipher' }]])]]),
      undefined
    );
    await h.reply(unsigned, [brew]);
    await h.reply(agent, [brew], {}, null);
    await h.reply(agent, [brew], {}, { sender: unsigned.userId });
    await h.reply(agent, [brew], {}, { senderDevice: 'WRONG' });
    await h.reply(agent, [brew], {}, { senderCurve25519KeyBase64: 'wrong-key' });
    await h.reply(agent, [brew], { room_id: '!other:test' });
    await h.reply(agent, [brew], { request_id: 'old' });
    agent.signed = false;
    await h.reply(agent, [brew]);
    expect(h.controller.snapshot(h.room)).toBe(LEGACY_MINDROOM_COMMANDS);

    agent.signed = true;
    await h.reply(agent, [brew]);
    expect(h.controller.snapshot(h.room)).toEqual([brew]);
    h.leave(agent.userId);
    expect(h.controller.snapshot(h.room)).toBe(LEGACY_MINDROOM_COMMANDS);
    await h.reply(agent, [brew]);
    expect(h.controller.snapshot(h.room)).toBe(LEGACY_MINDROOM_COMMANDS);
  });

  it('merges multiple runtimes in stable order, drops commands removed by each runtime, and keeps the cache account-scoped', async () => {
    const a = device('alpha');
    const b = device('beta');
    const h = setup([b, a]);
    h.controller.subscribe(h.room, vi.fn());
    await h.flush();
    await h.reply(b, [pour, { ...brew, builtin: true, aliases: ['espresso'] }]);
    await vi.advanceTimersByTimeAsync(500);
    await h.reply(a, [brew]);
    expect(h.controller.snapshot(h.room)).toEqual([
      { ...brew, builtin: true, aliases: ['coffee', 'espresso'] },
      pour,
    ]);

    const fresh = setup([a, b]);
    client = fresh.mx;
    const { result, unmount } = renderHook(() => useRoomMindroomCommands(fresh.room));
    expect(result.current).toEqual(h.controller.snapshot(h.room));
    await fresh.flush();
    expect(fresh.requests).toHaveLength(2); // A new client revalidates even a fresh disk seed.
    const other = setup([a, b], '@someone-else:test');
    expect(other.controller.seed(other.room)).toBe(LEGACY_MINDROOM_COMMANDS);
    const noAgents = setup([]);
    expect(noAgents.controller.seed(noAgents.room)).toBe(LEGACY_MINDROOM_COMMANDS);
    expect(localStorage.getItem(commandCatalogStorageKey(VIEWER))).toContain('espresso');

    const releaseSecondComposer = fresh.controller.subscribe(fresh.room, vi.fn());
    await fresh.flush();
    expect(fresh.requests).toHaveLength(2);
    releaseSecondComposer();
    expect(new Set(fresh.requests.map((r) => r.request_id)).size).toBe(1);
    await fresh.reply(a, []);
    await fresh.reply(b, [pour]);
    expect(result.current).toEqual([pour]);
    unmount();
  });

  it('probes again after sync resumes without remounting the composer', async () => {
    const agent = device('alpha');
    const h = setup([agent]);
    client = h.mx;
    const { result, unmount } = renderHook(() => useRoomMindroomCommands(h.room));
    await h.flush();
    await h.reply(agent, [brew]);
    expect(result.current).toEqual([brew]);

    act(() => {
      h.sync.mockReturnValue(null); // stopClient clears syncApi.
      h.events.emit(ClientEvent.Sync, SyncState.Stopped, SyncState.Syncing);
      window.dispatchEvent(new Event('focus'));
    });
    await h.flush();
    expect(h.requests).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);

    h.sync.mockReturnValue(SyncState.Prepared);
    h.events.emit(ClientEvent.Sync, SyncState.Prepared, SyncState.Stopped);
    await h.flush();
    expect(h.requests).toHaveLength(2);
    await h.reply(agent, []);
    expect(result.current).toEqual([]);

    act(() => closeClient(h.mx));
    expect(result.current).toBe(LEGACY_MINDROOM_COMMANDS);
    unmount();
    await h.flush();
    expect(h.requests).toHaveLength(2);
    expect(h.events.listenerCount(ClientEvent.Event)).toBe(0);
  });

  it('discovers commands on reconnect after an offline member load fails', async () => {
    const agent = device('alpha');
    const h = setup([agent]);
    vi.spyOn(h.room, 'membersLoaded').mockReturnValue(false);
    vi.mocked(h.room.loadMembersIfNeeded).mockRejectedValueOnce(new Error('offline'));
    h.controller.subscribe(h.room, vi.fn());
    await h.flush();
    expect(h.requests).toHaveLength(0);

    h.events.emit(ClientEvent.Sync, SyncState.Syncing, SyncState.Reconnecting);
    await h.flush();
    expect(h.requests).toHaveLength(1);
    await h.reply(agent, [brew]);
    expect(h.controller.snapshot(h.room)).toEqual([brew]);
  });

  it.each([
    { sent: false, reconnectAfter: 9_000 },
    { sent: true, reconnectAfter: 12_000 },
  ])(
    'reprobes on reconnect only if no encrypted attempt was sent (sent: $sent)',
    async ({ sent, reconnectAfter }) => {
      const agent = device('alpha');
      const h = setup([agent]); // Members and signed devices are already cached.
      h.sync.mockReturnValue(SyncState.Reconnecting);
      h.send.mockRejectedValue(new Error('offline'));
      h.controller.subscribe(h.room, vi.fn());
      await vi.advanceTimersByTimeAsync(2_000);
      if (sent) h.send.mockResolvedValueOnce({}); // One retry reached the server, but no bot replied.
      await vi.advanceTimersByTimeAsync(reconnectAfter - 2_000);
      expect(h.send.mock.calls.length).toBeGreaterThan(1);
      const requestCount = h.requests.length;

      h.send.mockResolvedValue({});
      h.sync.mockReturnValue(SyncState.Syncing);
      h.events.emit(ClientEvent.Sync, SyncState.Syncing, SyncState.Reconnecting);
      await h.flush();
      expect(h.requests).toHaveLength(requestCount + (sent ? 0 : 1));
      if (!sent) {
        await h.reply(agent, [brew]);
        expect(h.controller.snapshot(h.room)).toEqual([brew]);
      }
    }
  );

  it.each([false, true])(
    'reprobes after a send stalls past the deadline unless an earlier send succeeded (%s)',
    async (accepted) => {
      const agent = device('alpha');
      const h = setup([agent]);
      h.sync.mockReturnValue(SyncState.Reconnecting);
      h.send.mockReturnValue(new Promise<never>(() => undefined));
      if (accepted) h.send.mockResolvedValueOnce({});
      h.controller.subscribe(h.room, vi.fn());
      await vi.advanceTimersByTimeAsync(12_000);
      const pendingRequest = h.requests.at(-1)?.request_id;
      expect(pendingRequest).toBeDefined();

      h.send.mockResolvedValue({});
      h.sync.mockReturnValue(SyncState.Syncing);
      h.events.emit(ClientEvent.Sync, SyncState.Syncing, SyncState.Reconnecting);
      await h.flush();
      if (accepted) {
        expect(h.requests.at(-1)?.request_id).toBe(pendingRequest);
      } else {
        expect(h.requests.at(-1)?.request_id).not.toBe(pendingRequest);
        await h.reply(agent, [brew]);
        expect(h.controller.snapshot(h.room)).toEqual([brew]);
      }
    }
  );

  it('does not load members or send encrypted requests for a paused preview until navigation commits', async () => {
    const agent = device('alpha');
    const h = setup([agent]);
    client = h.mx;
    vi.spyOn(h.room, 'membersLoaded').mockReturnValue(false);
    const { result, rerender } = renderHook(
      ({ paused }) => useRoomMindroomCommands(h.room, { paused }),
      { initialProps: { paused: true } }
    );
    await h.flush();
    expect(result.current).toBe(LEGACY_MINDROOM_COMMANDS);
    expect(h.room.loadMembersIfNeeded).not.toHaveBeenCalled();
    expect(h.send).not.toHaveBeenCalled();
    expect(h.events.listenerCount(ClientEvent.Event)).toBe(0);

    rerender({ paused: false });
    await h.flush();
    expect(h.room.loadMembersIfNeeded).toHaveBeenCalledTimes(1);
    expect(h.send).toHaveBeenCalledTimes(1);
    await h.reply(agent, [brew]);
    expect(result.current).toEqual([brew]);
  });

  it('stops periodic revalidation while hidden or unwatched and catches up on visibility', async () => {
    const agent = device('alpha');
    const h = setup([agent]);
    const unsubscribe = h.controller.subscribe(h.room, vi.fn());
    await h.flush();
    await h.reply(agent, [brew]);
    expect(vi.getTimerCount()).toBe(1);

    const visibility = vi.spyOn(document, 'visibilityState', 'get');
    visibility.mockReturnValue('hidden');
    document.dispatchEvent(new Event('visibilitychange'));
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(h.requests).toHaveLength(1);

    visibility.mockReturnValue('visible');
    document.dispatchEvent(new Event('visibilitychange'));
    await h.flush();
    expect(h.requests).toHaveLength(2);
    await h.reply(agent, []);
    expect(h.controller.snapshot(h.room)).toEqual([]);
    unsubscribe();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['watched', 'unwatched'])(
    'prunes a retired device after a device update in a %s room',
    async (watch) => {
      const agent = device('alpha');
      const devices = [agent];
      const h = setup(devices);
      const unsubscribe = h.controller.subscribe(h.room, vi.fn());
      await h.flush();
      await h.reply(agent, [brew]);
      expect(localStorage.getItem(commandCatalogStorageKey(VIEWER))).toContain('brew');
      if (watch === 'unwatched') unsubscribe();
      const leaveOther =
        watch === 'unwatched' ? h.controller.subscribe(h.otherRoom, vi.fn()) : undefined;
      const replacement = { ...agent, curveKey: 'new-key' };
      devices[0] = replacement;
      h.events.emit(CryptoEvent.DevicesUpdated, [agent.userId], false);
      await h.flush();
      if (leaveOther) {
        expect(h.requests).toHaveLength(1);
        leaveOther();
        h.controller.subscribe(h.room, vi.fn());
        await h.flush();
      }
      expect(h.requests).toHaveLength(2);
      expect(h.controller.snapshot(h.room)).toBe(LEGACY_MINDROOM_COMMANDS);
      expect(localStorage.getItem(commandCatalogStorageKey(VIEWER))).toBeNull();
      await h.reply(agent, [brew]);
      expect(h.controller.snapshot(h.room)).toBe(LEGACY_MINDROOM_COMMANDS);
      await h.reply(replacement, []);
      expect(h.controller.snapshot(h.room)).toEqual([]);
    }
  );

  it('keeps verified catalog seeds with zero answers, then drops a former poster when the router answers', async () => {
    const agent = device('alpha');
    const router = device('router');
    const h = setup([agent, router]);
    h.controller.subscribe(h.room, vi.fn());
    await h.flush();
    await vi.advanceTimersByTimeAsync(1_750);
    await h.reply(agent, [brew]);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(h.requests).toHaveLength(2); // The first answer cancels retries, not the deadline.
    expect(h.controller.snapshot(h.room)).toEqual([brew]);

    h.controller.refresh(h.room, { force: true });
    await vi.advanceTimersByTimeAsync(12_000);
    expect(h.controller.snapshot(h.room)).toEqual([brew]);

    h.controller.refresh(h.room, { force: true });
    await h.flush();
    await h.reply(router, [pour]);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(h.controller.snapshot(h.room)).toEqual([brew, pour]);
    await vi.advanceTimersByTimeAsync(11_000);
    expect(h.controller.snapshot(h.room)).toEqual([pour]);
    expect(localStorage.getItem(commandCatalogStorageKey(VIEWER))).not.toContain('brew');
  });

  it('accepts a slower runtime reply before the original deadline without retrying missing devices', async () => {
    const fast = device('alpha');
    const slow = device('beta');
    const missing = device('missing');
    const h = setup([fast, slow, missing]);
    const encrypt = h.encrypt.getMockImplementation()!;
    h.encrypt.mockImplementation(async (...args) => {
      const target = args[1][0];
      if (target?.deviceId === slow.deviceId) {
        await new Promise<void>((resolve) => {
          globalThis.setTimeout(resolve, 100);
        });
      }
      const encrypted = await encrypt(...args);
      return target?.deviceId === missing.deviceId ? { ...encrypted, batch: [] } : encrypted;
    });

    h.controller.subscribe(h.room, vi.fn());
    await h.flush();
    expect(h.send).toHaveBeenCalledTimes(1);
    await h.reply(fast, [brew]);
    await vi.advanceTimersByTimeAsync(1_200);
    expect(h.send).toHaveBeenCalledTimes(2);
    expect(h.send).toHaveBeenLastCalledWith(
      'm.room.encrypted',
      new Map([[slow.userId, new Map([[slow.deviceId, { ciphertext: 'cipher' }]])]]),
      undefined
    );
    await h.reply(slow, [pour]);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(h.controller.snapshot(h.room)).toEqual([brew, pour]);
    expect(h.encrypt).toHaveBeenCalledTimes(3);
  });

  it.each(['before', 'after'])(
    'revalidates a reload seen %s leaving, without probing in the background',
    async (when) => {
      const agent = device('alpha');
      const h = setup([agent]);
      const unsubscribe = h.controller.subscribe(h.room, vi.fn());
      await h.flush();
      await h.reply(agent, [brew]);

      const reload = () => h.events.emit(ClientEvent.Event, textEvent(REMOTE, '!reload_plugins'));
      const confirmReload = () =>
        h.events.emit(
          MatrixEventEvent.Decrypted,
          textEvent(agent.userId, 'Reloaded plugins', '$reply', replyTo('$reload'))
        );
      if (when === 'before') reload();
      unsubscribe();
      if (when === 'after') {
        reload();
        confirmReload();
      }
      expect(vi.getTimerCount()).toBe(0);
      const leaveOther = h.controller.subscribe(h.otherRoom, vi.fn());
      await vi.advanceTimersByTimeAsync(5_000);
      expect(h.requests).toHaveLength(1);

      leaveOther();
      h.controller.subscribe(h.room, vi.fn());
      await h.flush();
      expect(h.requests).toHaveLength(2);
      if (when === 'before') {
        // Returning before the reload finishes can still get the old catalog.
        await h.reply(agent, [brew]);
        confirmReload();
        await h.flush();
        expect(h.requests).toHaveLength(3);
      }
      await h.reply(agent, []);
      expect(h.controller.snapshot(h.room)).toEqual([]);
    }
  );

  it.each(['reload', 'device update'])(
    'reprobes a seeded room when reopened after an unwatched %s',
    async (invalidation) => {
      const agent = device('alpha');
      const h = setup([agent]);
      h.otherMembers.add(agent.userId);
      const unsubscribe = h.controller.subscribe(h.otherRoom, vi.fn());
      await h.flush();
      await h.reply(agent, [brew]);
      unsubscribe();

      if (invalidation === 'reload') {
        h.events.emit(ClientEvent.Event, textEvent(REMOTE, '!reload_plugins'));
      } else {
        h.events.emit(CryptoEvent.DevicesUpdated, [agent.userId], false);
      }
      await h.flush();
      expect(h.requests).toHaveLength(1);

      client = h.mx;
      const { result } = renderHook(() => useRoomMindroomCommands(h.otherRoom));
      expect(result.current).toEqual([brew]);
      await h.flush();
      expect(h.requests).toHaveLength(2);
      await h.reply(agent, []);
      expect(result.current).toEqual([]);
    }
  );

  it.each(['fallback', 'reply'])(
    'refreshes a watched room sharing the reloaded agent on %s',
    async (when) => {
      const agent = device('alpha');
      const h = setup([agent]);
      h.otherMembers.add(agent.userId);
      h.controller.subscribe(h.otherRoom, vi.fn());
      await h.flush();
      await h.reply(agent, [brew]);

      h.events.emit(ClientEvent.Event, textEvent(VIEWER, '/reload-plugins'));
      await h.flush();
      expect(h.requests.map(({ room_id }) => room_id)).toEqual([OTHER_ROOM]);
      if (when === 'fallback') await vi.advanceTimersByTimeAsync(5_000);
      else {
        h.events.emit(
          ClientEvent.Event,
          textEvent(agent.userId, 'Reloaded plugins', '$reply', replyTo('$reload'))
        );
        await h.flush();
      }
      expect(h.requests.map(({ room_id }) => room_id)).toEqual([OTHER_ROOM, OTHER_ROOM]);
      await h.reply(agent, [pour]);
      expect(h.controller.snapshot(h.otherRoom)).toEqual([pour]);
    }
  );

  it.each([
    ['/reload-plugins', 'm.in_reply_to'],
    ['!Reload-Plugins', 'io.mindroom.in_reply_to'],
    ['/reload_plugins', 'io.mindroom.in_reply_to'],
    ['!RELOAD_PLUGINS', 'm.in_reply_to'],
  ])(
    'waits for a joined bot reply after %s, including a confirmed retry or another client',
    async (body, replyKey) => {
      const agent = device('router');
      const h = setup([agent]);
      h.controller.subscribe(h.room, vi.fn());
      await h.flush();
      await h.reply(agent, [brew]);
      const command = textEvent(body.startsWith('/') ? VIEWER : REMOTE, body);
      if (command.getSender() === VIEWER) {
        command.setStatus(EventStatus.NOT_SENT);
        h.events.emit(RoomEvent.LocalEchoUpdated, command, h.room);
        command.setStatus(null);
        h.events.emit(RoomEvent.LocalEchoUpdated, command, h.room);
      } else {
        h.events.emit(MatrixEventEvent.Decrypted, command);
      }
      h.events.emit(ClientEvent.Event, textEvent(REMOTE, 'not a bot reply', '$unrelated'));
      await h.flush();
      expect(h.requests).toHaveLength(1);
      h.events.emit(
        ClientEvent.Event,
        textEvent(agent.userId, 'Reloaded plugins', '$reply', replyTo('$reload', replyKey))
      );
      await h.flush();
      expect(h.requests).toHaveLength(2);
      await h.reply(agent, []);
      expect(h.controller.snapshot(h.room)).toEqual([]);

      h.events.emit(ClientEvent.Event, command); // No second fallback for the same command.
      await vi.advanceTimersByTimeAsync(5_000);
      expect(h.requests).toHaveLength(2);
    }
  );

  it('still refreshes on a reply to the latest reload after an older command is reported again', async () => {
    const agent = device('router');
    const h = setup([agent]);
    h.controller.subscribe(h.room, vi.fn());
    await h.flush();
    await h.reply(agent, [brew]);

    h.events.emit(ClientEvent.Event, textEvent(VIEWER, '/reload-plugins', '$older'));
    h.events.emit(ClientEvent.Event, textEvent(VIEWER, '/reload-plugins', '$latest'));
    h.events.emit(MatrixEventEvent.Decrypted, textEvent(VIEWER, '/reload-plugins', '$older'));
    await h.flush();
    expect(h.requests).toHaveLength(1);

    h.events.emit(
      ClientEvent.Event,
      textEvent(agent.userId, 'Reloaded plugins', '$reply', replyTo('$latest'))
    );
    await h.flush();
    expect(h.requests).toHaveLength(2);
  });

  it('ignores unrelated bot replies and thread fallbacks before a direct reload reply', async () => {
    const agent = device('router');
    const h = setup([agent]);
    h.controller.subscribe(h.room, vi.fn());
    await h.flush();
    await h.reply(agent, [brew]);
    h.events.emit(
      ClientEvent.Event,
      textEvent(VIEWER, '/reload-plugins', '$reload', threadReplyTo('$root', '$earlier', true))
    );
    h.events.emit(
      ClientEvent.Event,
      textEvent(
        agent.userId,
        'Unrelated reply',
        '$other',
        threadReplyTo('$other-root', '$other-ask')
      )
    );
    await h.flush();
    expect(h.requests).toHaveLength(1);

    h.events.emit(
      ClientEvent.Event,
      textEvent(
        agent.userId,
        'Thread continuation',
        '$next',
        threadReplyTo('$root', '$reload', true)
      )
    );
    await h.flush();
    expect(h.requests).toHaveLength(1);

    h.events.emit(
      MatrixEventEvent.Decrypted,
      textEvent(agent.userId, 'Reloaded plugins', '$reply', threadReplyTo('$root', '$reload'))
    );
    await h.flush();
    expect(h.requests).toHaveLength(2);
    await h.reply(agent, []);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(h.requests).toHaveLength(2);
  });

  it('tries once after five seconds without a reply, still refreshes on a late reply, and clears reload timers', async () => {
    const agent = device('alpha');
    const h = setup([agent]);
    const unsubscribe = h.controller.subscribe(h.room, vi.fn());
    await h.flush();
    await h.reply(agent, [brew]);
    h.events.emit(ClientEvent.Event, textEvent(VIEWER, '/reload-plugins-other', '$not-a-reload'));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(h.requests).toHaveLength(1);
    h.events.emit(ClientEvent.Event, textEvent(VIEWER, '/reload-plugins'));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(h.requests).toHaveLength(2);
    await h.reply(agent, [brew]);
    h.events.emit(
      MatrixEventEvent.Decrypted,
      textEvent(agent.userId, 'Reloaded plugins', '$reply', replyTo('$reload'))
    );
    await h.flush();
    expect(h.requests).toHaveLength(3);
    await h.reply(agent, []);

    h.events.emit(ClientEvent.Event, textEvent(VIEWER, '/reload-plugins', '$again'));
    unsubscribe();
    expect(vi.getTimerCount()).toBe(0);
    h.controller.subscribe(h.room, vi.fn());
    h.events.emit(ClientEvent.Event, textEvent(VIEWER, '/reload-plugins', '$before-stop'));
    closeClient(h.mx);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.requests).toHaveLength(3);
    expect(vi.getTimerCount()).toBe(0);
    expect(h.events.listenerCount(ClientEvent.Event)).toBe(0);
    expect(h.controller.snapshot(h.room)).toBe(LEGACY_MINDROOM_COMMANDS);
  });
});
