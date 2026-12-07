import {
  ClientEvent,
  MatrixEventEvent,
  RoomEvent,
  RoomMemberEvent,
  SyncState,
  type MatrixClient,
  type MatrixEvent,
  type Room,
  type RoomMember,
} from 'matrix-js-sdk';
import { CryptoEvent } from 'matrix-js-sdk/lib/crypto-api';
import type { ReceivedToDeviceMessage } from 'matrix-js-sdk/lib/sync-accumulator';
import { randomUuid } from '../../lib/randomUuid';
import { isClientClosed, onClientClose } from '../../matrix/client/closeClient';
import { isMindroomAgentUserIdForViewer } from '../../matrix/protocol/agentIdentity';
import {
  isCurrentModelRuntime,
  joinedModelCandidates,
  signedModelDevices,
  type ModelRuntime,
} from '../../matrix/runtimeDeviceTrust';
import { sendEncryptedToDeviceRequest } from '../../matrix/runtimeToDeviceTransport';
import {
  LEGACY_MINDROOM_COMMANDS,
  mergeRuntimeCommands,
  type AgentCommandItem,
} from './agentCommands';
import {
  COMMAND_CATALOG_REQUEST,
  COMMAND_CATALOG_RESPONSE,
  commandCatalogRequest,
  parseCommandCatalogResponse,
} from './commandCatalogProtocol';
import { loadCommandCatalogStorage, type RuntimeCommandCatalog } from './commandCatalogStorage';
import { createPluginReloadObserver } from './pluginReloadEvents';

const TTL = 60_000;
const QUERY_TIMEOUT = 12_000;
const RELOAD_REPLY_FALLBACK = 5_000;

type Query = {
  id: string;
  abort: AbortController;
  retryAbort: AbortController;
  timer: ReturnType<typeof setTimeout>;
  devices: ModelRuntime[];
  responses: Map<string, RuntimeCommandCatalog>;
};
type WatchedRoom = {
  room: Room;
  commands: readonly AgentCommandItem[];
  listeners: Set<() => void>;
  lastRefresh: number;
  query?: Query;
  reloadTimer?: ReturnType<typeof setTimeout>;
};

class CommandCatalogController {
  private readonly userId: string | null;
  private readonly cache: ReturnType<typeof loadCommandCatalogStorage>;
  private readonly observeReload: ReturnType<typeof createPluginReloadObserver>;
  private readonly watched = new Map<string, WatchedRoom>();
  private unhookClose?: () => void;
  private refreshTimer?: ReturnType<typeof setTimeout>;
  private syncPaused = false;

  constructor(private readonly mx: MatrixClient) {
    this.userId = mx.getUserId();
    this.cache = loadCommandCatalogStorage(this.userId);
    this.observeReload = createPluginReloadObserver(mx);
  }

  // Keep display seeds and subscriptions while sync is paused, but don't probe.
  private available = () => this.userId === this.mx.getUserId() && !isClientClosed(this.mx);
  private active = () =>
    this.available() && !this.syncPaused && this.mx.getSyncState() !== SyncState.Stopped;

  private joinedCatalogs(room: Room) {
    const catalogs = this.cache.rooms.get(room.roomId);
    if (!catalogs?.length || !this.available()) return [];
    const candidates = joinedModelCandidates(this.mx, room);
    return catalogs.filter(({ userId }) => candidates.includes(userId));
  }

  seed = (room: Room) => mergeRuntimeCommands(this.joinedCatalogs(room));
  snapshot = (room: Room) =>
    this.available() ? this.watched.get(room.roomId)?.commands : LEGACY_MINDROOM_COMMANDS;

  subscribe(room: Room, listener: () => void): () => void {
    if (!this.available()) return () => undefined;
    if (!this.unhookClose) {
      this.unhookClose = onClientClose(this.mx, this.dispose);
      this.mx.on(ClientEvent.ReceivedToDeviceMessage, this.onResponse);
      this.mx.on(ClientEvent.Sync, this.onSync);
      this.mx.on(RoomMemberEvent.Membership, this.onMembership);
      this.mx.on(CryptoEvent.DevicesUpdated, this.onDevices);
      this.mx.on(ClientEvent.Event, this.onMessage);
      this.mx.on(MatrixEventEvent.Decrypted, this.onMessage);
      this.mx.on(RoomEvent.LocalEchoUpdated, this.onMessage);
      window.addEventListener('focus', this.refreshWatched);
      document.addEventListener('visibilitychange', this.refreshWatched);
    }
    let state = this.watched.get(room.roomId);
    if (!state) {
      const catalogs = this.joinedCatalogs(room);
      state = {
        room,
        commands: mergeRuntimeCommands(catalogs),
        listeners: new Set(),
        lastRefresh: catalogs.length
          ? Math.min(...catalogs.map(({ updatedAt }) => updatedAt || -Infinity))
          : -Infinity,
      };
      this.watched.set(room.roomId, state);
      this.refresh(room);
      this.scheduleRefresh();
    }
    state.listeners.add(listener);
    return () => {
      state.listeners.delete(listener);
      if (state.listeners.size || this.watched.get(room.roomId) !== state) return;
      this.stopQuery(state);
      clearTimeout(state.reloadTimer);
      this.watched.delete(room.roomId);
      this.scheduleRefresh();
    };
  }

  private publish(state: WatchedRoom) {
    state.commands = this.seed(state.room);
    state.listeners.forEach((listener) => listener());
  }

  private save(state: WatchedRoom, catalogs: RuntimeCommandCatalog[]) {
    this.cache.save(state.room.roomId, catalogs);
    this.publish(state);
  }

  private finishQuery(state: WatchedRoom, query: Query) {
    this.stopQuery(state);
    // An offline probe proves nothing about which verified devices still serve the room.
    if (query.responses.size) this.save(state, [...query.responses.values()]);
  }

  private stopQuery(state: WatchedRoom) {
    const query = state.query;
    if (!query) return;
    state.query = undefined;
    clearTimeout(query.timer);
    query.abort.abort();
    query.retryAbort.abort();
  }

  refresh(room: Room, { force = false }: { force?: boolean } = {}): void {
    const state = this.watched.get(room.roomId);
    if (!state || !this.active() || !this.mx.getCrypto()) return;
    if (!force && (state.query || Date.now() - state.lastRefresh < TTL)) return;
    this.stopQuery(state);
    state.lastRefresh = 0;
    const query: Query = {
      id: randomUuid(),
      abort: new AbortController(),
      retryAbort: new AbortController(),
      devices: [],
      responses: new Map(),
      timer: setTimeout(() => this.finishQuery(state, query), QUERY_TIMEOUT),
    };
    state.query = query;
    void this.request(state, query).catch(() => {
      if (state.query === query) this.finishQuery(state, query);
    });
  }

  private async request(state: WatchedRoom, query: Query) {
    const { room } = state;
    if (!room.membersLoaded()) {
      await room.loadMembersIfNeeded();
      if (!this.active() || state.query !== query) return;
      this.publish(state);
    }
    const devices = await signedModelDevices(this.mx, joinedModelCandidates(this.mx, room));
    if (!this.active() || state.query !== query) return;
    const candidates = joinedModelCandidates(this.mx, room);
    query.devices = devices.filter(({ userId }) => candidates.includes(userId));
    const cached = this.cache.rooms.get(room.roomId);
    if (cached) {
      const signedIds = new Set(query.devices.map(({ id }) => id));
      const kept = cached.filter(({ runtimeId }) => signedIds.has(runtimeId));
      if (kept.length !== cached.length) this.save(state, kept);
    }
    if (!query.devices.length) {
      state.lastRefresh = Date.now();
      return this.stopQuery(state);
    }
    const delivered = await sendEncryptedToDeviceRequest(
      this.mx,
      COMMAND_CATALOG_REQUEST,
      query.devices,
      commandCatalogRequest(query.id, room.roomId),
      query.abort.signal,
      (id) => query.responses.has(id),
      query.retryAbort.signal,
      () => {
        if (state.query === query) state.lastRefresh = Date.now();
      }
    );
    if (!delivered && state.query === query && !query.responses.size) {
      this.finishQuery(state, query);
    }
  }

  private onResponse = ({ message, encryptionInfo }: ReceivedToDeviceMessage): void => {
    if (
      !this.active() ||
      message.type !== COMMAND_CATALOG_RESPONSE ||
      !encryptionInfo ||
      encryptionInfo.sender !== message.sender
    )
      return;
    const response = parseCommandCatalogResponse(message.content);
    const state = response && this.watched.get(response.room_id);
    const query = state?.query;
    if (!response || !state || !query || response.request_id !== query.id) return;
    const runtime = query.devices.find(
      (d) =>
        d.userId === message.sender &&
        d.deviceId === encryptionInfo.senderDevice &&
        d.curveKey === encryptionInfo.senderCurve25519KeyBase64
    );
    if (!runtime || query.responses.has(runtime.id)) return;
    const joined = () => {
      const room = this.mx.getRoom(response.room_id);
      return !!room && joinedModelCandidates(this.mx, room).includes(runtime.userId);
    };
    if (!joined()) return;
    void isCurrentModelRuntime(this.mx, runtime)
      .then((current) => {
        if (
          !current ||
          !this.active() ||
          state.query !== query ||
          query.responses.has(runtime.id) ||
          !joined()
        )
          return;
        const { id: runtimeId, userId, deviceId, curveKey } = runtime;
        const { revision, commands } = response;
        const updatedAt = Date.now();
        state.lastRefresh = updatedAt;
        query.responses.set(runtimeId, {
          runtimeId,
          userId,
          deviceId,
          curveKey,
          revision,
          commands,
          updatedAt,
        });
        if (query.responses.size === query.devices.length) return this.finishQuery(state, query);
        // Only elected posters answer. Stop retries, but let other deployments reply by the deadline.
        query.retryAbort.abort();
        const cached = this.joinedCatalogs(state.room).filter(
          ({ runtimeId: id }) => !query.responses.has(id)
        );
        this.save(state, [...cached, ...query.responses.values()]);
      })
      .catch(() => undefined);
  };

  private onMessage = (event: MatrixEvent): void => {
    const reload = this.active() && this.observeReload(event);
    if (!reload) return;
    const { room, isCommand } = reload;
    const users = isCommand ? joinedModelCandidates(this.mx, room) : [event.getSender()];
    this.cache.markStale(
      (id, catalogs) => id === room.roomId || catalogs.some(({ userId }) => users.includes(userId))
    );
    this.watched.forEach((state, id) => {
      if (
        id !== room.roomId &&
        !joinedModelCandidates(this.mx, state.room).some((userId) => users.includes(userId))
      )
        return;
      clearTimeout(state.reloadTimer);
      // The backend publishes before replying. A late reply still supersedes the fallback probe.
      const refresh = () => this.refresh(state.room, { force: true });
      if (isCommand) {
        this.stopQuery(state);
        state.reloadTimer = setTimeout(refresh, RELOAD_REPLY_FALLBACK);
      } else refresh();
    });
  };

  private onDevices = (users: string[]) => {
    this.cache.markStale((_, catalogs) => catalogs.some(({ userId }) => users.includes(userId)));
    this.watched.forEach(({ room }) => {
      if (joinedModelCandidates(this.mx, room).some((id) => users.includes(id))) {
        this.refresh(room, { force: true });
      }
    });
  };

  private onMembership = (_event: unknown, { roomId, userId, membership }: RoomMember) => {
    if (
      !this.active() ||
      (userId !== this.userId && !isMindroomAgentUserIdForViewer(userId, this.userId))
    )
      return;
    const catalogs = this.cache.rooms.get(roomId);
    if (catalogs && membership !== 'join') {
      const kept = catalogs.filter((c) => userId !== this.userId && c.userId !== userId);
      if (kept.length !== catalogs.length) this.cache.save(roomId, kept);
    }
    const state = this.watched.get(roomId);
    if (state) {
      this.publish(state);
      if (state.room.membersLoaded()) this.refresh(state.room, { force: true });
    }
  };

  private scheduleRefresh() {
    clearTimeout(this.refreshTimer);
    if (!this.active() || !this.watched.size || document.visibilityState !== 'visible') return;
    const now = Date.now();
    let next = TTL;
    for (const { lastRefresh } of this.watched.values()) {
      const remaining = TTL - (now - lastRefresh);
      // A room that could not probe (e.g. crypto isn't ready) tries again on the next check.
      if (remaining > 0) next = Math.min(next, remaining);
    }
    this.refreshTimer = setTimeout(this.refreshWatched, next);
  }

  private refreshWatched = () => {
    if (document.visibilityState === 'visible') {
      this.watched.forEach(({ room }) => this.refresh(room));
    }
    this.scheduleRefresh();
  };
  private onSync = (state: SyncState, previous: SyncState | null) => {
    if (state === SyncState.Stopped) {
      if (isClientClosed(this.mx)) this.dispose();
      else this.pause();
      return;
    }
    this.syncPaused = false;
    if (state === SyncState.Prepared || (state === SyncState.Syncing && previous !== state)) {
      this.refreshWatched();
    }
  };

  private stopTimers() {
    clearTimeout(this.refreshTimer);
    this.watched.forEach((state) => {
      this.stopQuery(state);
      clearTimeout(state.reloadTimer);
    });
  }

  private pause() {
    // stopClient clears syncApi, so getSyncState() can be null until sync starts again.
    this.syncPaused = true;
    this.stopTimers();
    this.watched.forEach((state) => {
      state.lastRefresh = 0;
    });
    this.cache.markStale(() => true);
  }

  private dispose = () => {
    this.unhookClose?.();
    this.unhookClose = undefined;
    this.mx.removeListener(ClientEvent.ReceivedToDeviceMessage, this.onResponse);
    this.mx.removeListener(ClientEvent.Sync, this.onSync);
    this.mx.removeListener(RoomMemberEvent.Membership, this.onMembership);
    window.removeEventListener('focus', this.refreshWatched);
    this.mx.removeListener(CryptoEvent.DevicesUpdated, this.onDevices);
    this.mx.removeListener(ClientEvent.Event, this.onMessage);
    this.mx.removeListener(MatrixEventEvent.Decrypted, this.onMessage);
    this.mx.removeListener(RoomEvent.LocalEchoUpdated, this.onMessage);
    document.removeEventListener('visibilitychange', this.refreshWatched);
    this.stopTimers();
    this.watched.forEach((view) => this.publish(view));
    this.watched.clear();
  };
}

const controllers = new WeakMap<MatrixClient, CommandCatalogController>();
export const getCommandCatalogController = (mx: MatrixClient) => {
  let controller = controllers.get(mx);
  if (!controller) controllers.set(mx, (controller = new CommandCatalogController(mx)));
  return controller;
};

export const refreshRoomCommands = (mx: MatrixClient, room: Room) =>
  controllers.get(mx)?.refresh(room);
