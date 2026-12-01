import 'fake-indexeddb/auto';
import { cleanup, waitFor as waitForTestingLibrary } from '@testing-library/react';
import {
  createClient,
  Room,
  RoomEvent,
  SyncState,
  type IEvent,
  type MatrixClient,
  type MatrixEvent,
} from 'matrix-js-sdk';
import type { ReactNode } from 'react';
import { afterEach, vi } from 'vitest';
import { deleteCacheStoreDb } from '../../event-store/cache/db';
import { SyncEngineProvider } from '../../event-store/engine/engineContext';
import type { OfflineRoomController } from '../../event-store/engine/roomOfflineState';
import { createSyncEngine } from '../../event-store/engine/syncEngine';
import type { SyncEngine } from '../../event-store/engine/types';
import { createBackfillScheduler } from '../../event-store/engine/backfillScheduler';
import { createRoomOfflineController } from '../../event-store/engine/roomOffline';
import { buildCompactZeroReplyRootData } from '../../event-store/threads/compactThreadRootData';
import { createThreadRecordChanges } from '../../event-store/threads/threadRecord';
import { runThreadOpenSdkBootstrap } from '../open/threadOpenSdkBootstrap';
import {
  buildThreadIndexRecordMaps,
  type BuildThreadIndexRecordMapsOptions,
} from './threadIndexRecords';
import { buildThreadRootEventMap, withStandaloneThreadRoots } from './useThreadIndex';

vi.setConfig({ testTimeout: 15_000 });

export const waitFor = <T,>(check: () => T) => waitForTestingLibrary(check, { timeout: 5_000 });

vi.mock('../../lib/nextPaint', async (original) => ({
  ...(await original<typeof import('../../lib/nextPaint')>()),
  afterNextPaint: (run: () => void) => {
    const timer = setTimeout(run, 0);
    return () => clearTimeout(timer);
  },
}));

export const roomId = '!room:example.org';
export const userId = '@writer:example.org';
export const sessionId = 'standalone-room-test';
export const text = (eventId: string, ts: number): IEvent => ({
  event_id: eventId,
  origin_server_ts: ts,
  type: 'm.room.message',
  unsigned: {},
  room_id: roomId,
  sender: userId,
  content: { msgtype: 'm.text', body: 'Sample question' },
});
export const messages = (count: number, offset = 0) =>
  Array.from({ length: count }, (_, i) => text(`$question${i + offset}`, 30_000 - i - offset));

afterEach(async () => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  await deleteCacheStoreDb(sessionId);
});

export const setup = () => {
  const mx = createClient({
    baseUrl: 'https://example.org',
    userId,
    accessToken: 'test-token',
    timelineSupport: true,
  });
  const room = new Room(roomId, mx, userId, { timelineSupport: true });
  mx.getRoom = (id) => (id === roomId ? room : null);
  const request = vi.spyOn(mx, 'createMessagesRequest');
  const readers = new Set<Parameters<SyncEngine['subscribeRoomRecovery']>[1]>();
  const subscribeRoomRecovery: SyncEngine['subscribeRoomRecovery'] = (_roomId, listener) => {
    readers.add(listener);
    return () => {
      readers.delete(listener);
    };
  };
  const commit = (events?: readonly MatrixEvent[]) =>
    readers.forEach((listener) => listener(events));
  const wrapWithOffline = (offline?: OfflineRoomController) => {
    const engine = { offline, sessionId, mx, subscribeRoomRecovery } as SyncEngine;
    return function Wrapper({ children }: { children: ReactNode }) {
      return <SyncEngineProvider engine={engine}>{children}</SyncEngineProvider>;
    };
  };
  return {
    mx,
    room,
    request,
    wrapper: wrapWithOffline(),
    wrapWithOffline,
    commit,
    options: {
      room,
      sessionId,
      subscribeRoomRecovery,
      signal: new AbortController().signal,
    },
  };
};

export const deferred = <T,>() => {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((finish, fail) => {
    resolve = finish;
    reject = fail;
  });
  return { promise, resolve, reject };
};

export const pendingMessages = () =>
  deferred<Awaited<ReturnType<MatrixClient['createMessagesRequest']>>>();

export const openThread = (room: Room, mx: MatrixClient, threadId: string, onBootstrap = vi.fn()) =>
  runThreadOpenSdkBootstrap({
    room,
    mx,
    threadId,
    onBootstrap,
    debugTraceId: undefined,
    isMounted: () => true,
    pinThreadToBottomOnOpen: vi.fn(),
    persistThreadEventCache: vi.fn(),
    setSupplementalThreadEvents: vi.fn(),
    shouldScrollToLatestOnOpen: false,
  });

export const createOffline = (mx: MatrixClient, commit: ReturnType<typeof setup>['commit']) =>
  createRoomOfflineController({
    mx,
    sessionId,
    scheduler: createBackfillScheduler(),
    connection: {
      getSnapshot: () => ({ connected: true, unmetered: true }),
      subscribe: () => () => undefined,
    },
    getPrefetchConfig: () => ({ scope: 'current-room-only' }),
    isLive: () => false,
    onChanged: (_id, events) => commit(events),
  });

export const standaloneRootData = (
  room: Room,
  roomSurfaceEntries: Parameters<typeof buildCompactZeroReplyRootData>[0]['roomSurfaceEntries']
) => buildCompactZeroReplyRootData({ room, roomSurfaceEntries, knownThreadRootIds: [] });

export const startSyncEngine = (mx: ReturnType<typeof createClient>, room: Room) => {
  const handleLiveEvent = vi.fn();
  const engine = createSyncEngine({
    mx,
    connection: {
      getSnapshot: () => ({ connected: true, unmetered: false }),
      subscribe: () => () => undefined,
    },
    writeThrough: { handleLiveEvent, flush: vi.fn() },
    gapTracker: {
      handleTimelineReset: vi.fn(), // Gap filling defers and never commits a page.
      handleSyncPrepared: vi.fn().mockResolvedValue(undefined),
      stop: vi.fn(),
    },
  });
  vi.spyOn(mx, 'getSyncState').mockReturnValue(SyncState.Syncing);
  mx.reEmitter.reEmit(room, [RoomEvent.TimelineReset]);
  engine.start();
  return engine;
};

export const edit = (
  targetId: string,
  body: string,
  { id = `$edit-${targetId}`, ts = 125 }: { id?: string; ts?: number } = {}
) => {
  const content = { msgtype: 'm.text', body };
  return {
    ...text(id, ts),
    content: {
      ...content,
      'm.new_content': content,
      'm.relates_to': { rel_type: 'm.replace', event_id: targetId },
    },
  };
};
export const redaction = (targetId: string, sender = userId): IEvent => ({
  ...text(`$redaction-${targetId}-${sender}`, 130),
  type: 'm.room.redaction',
  sender,
  redacts: targetId,
});

export const tombstone = (root: IEvent, removal = redaction(root.event_id)): IEvent => ({
  ...root,
  content: {},
  unsigned: { redacted_because: removal },
});

export const buildStandaloneIndexRecord = (
  rootId: string,
  roots: readonly MatrixEvent[],
  options: Pick<
    BuildThreadIndexRecordMapsOptions,
    'room' | 'cachedMetadata' | 'fallbackParticipantMap'
  > &
    Partial<Pick<BuildThreadIndexRecordMapsOptions, 'fallbackReplyCountMap'>>
) => {
  const { room } = options;
  const entries = withStandaloneThreadRoots([], room, [], roots, () => true);
  const data = standaloneRootData(room, entries);
  return buildThreadIndexRecordMaps({
    threadId: undefined,
    compactViewRequested: true,
    visibleThreadRootData: { ids: [], indexMap: new Map(), bodyMap: new Map() },
    compactThreadRootData: data,
    visibleThreadRootEventMap: new Map(),
    compactThreadRootEventMap: buildThreadRootEventMap(entries, data.indexMap),
    compactThreadRootBodyMap: data.bodyMap,
    summaryMap: new Map(),
    fallbackSummaryMap: new Map(),
    fallbackReplyCountMap: new Map(),
    threadResolutionMap: new Map(),
    currentUserId: undefined,
    scheduledStatusMap: new Map(),
    changes: createThreadRecordChanges(),
    ...options,
  }).compactThreadRecordMap.get(rootId);
};
