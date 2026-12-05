import { useEffect, useMemo } from 'react';
import { queryOptions, useQueries, useQueryClient, type QueryClient } from '@tanstack/react-query';
import {
  ClientEvent,
  MatrixEventEvent,
  RelationType,
  RoomEvent,
  RoomStateEvent,
  type IRoomTimelineData,
  type MatrixClient,
  type MatrixEvent,
  type Room,
  type RoomState,
} from 'matrix-js-sdk';
import { useRoomMindroomServerMap } from '../computer/useRoomMindroomServer';
import { useMatrixClient } from '../matrix/hooks/useMatrixClient';
import { MINDROOM_ACTIVE_RUNS_EVENT, roomActiveRuns } from '../matrix/protocol/activeRunsContract';
import { SILENT_SCHEDULE_TRIGGER_EVENT_TYPE } from '../matrix/protocol/silentScheduleRun';
import {
  SOURCE_KIND_KEY,
  REACTIVE_TRIGGER_ID_KEY,
  EXTERNAL_TRIGGER_ID_KEY,
} from '../matrix/protocol/triggerWake';
import { fetchClientTriggers, type RoomTrigger } from './roomTriggersApi';

const CLIENT_TRIGGERS = 'client-triggers';
const ROOM_TRIGGERS = 'room-triggers';
const scopes = new WeakMap<MatrixClient, number>();
let nextScope = 0;
const triggerScope = (mx: MatrixClient) => {
  let scope = scopes.get(mx);
  if (scope === undefined) {
    scope = ++nextScope;
    scopes.set(mx, scope);
  }
  return scope;
};

export const roomTriggersQueryKey = (mx: MatrixClient, apiUrl: string, roomId: string) =>
  [ROOM_TRIGGERS, apiUrl, triggerScope(mx), roomId] as const;

export const triggerCacheOptions = {
  staleTime: 30_000,
  gcTime: 10 * 60_000,
  retry: false,
} as const;
const unsupported = new Set<string>();
export const isClientTriggersUnsupported = (apiUrl: string) => unsupported.has(apiUrl);

export const clientTriggersOptions = (mx: MatrixClient, apiUrl: string) =>
  queryOptions({
    ...triggerCacheOptions,
    queryKey: [CLIENT_TRIGGERS, apiUrl, triggerScope(mx)] as const,
    queryFn: async ({ signal }) => {
      if (unsupported.has(apiUrl)) return 'unsupported' as const;
      const result = await fetchClientTriggers(mx, apiUrl, signal);
      if (result === 'unsupported') unsupported.add(apiUrl);
      return result;
    },
  });

export const invalidateTriggerQueries = (
  queryClient: QueryClient,
  mx: MatrixClient,
  apiUrl?: string
) =>
  queryClient.invalidateQueries({
    predicate: ({ queryKey: [kind, url, scope] }) =>
      (kind === CLIENT_TRIGGERS || kind === ROOM_TRIGGERS) &&
      scope === triggerScope(mx) &&
      (apiUrl === undefined || url === apiUrl),
  });

const isTriggerWake = (event: MatrixEvent): boolean => {
  const type = event.getType();
  if (type !== 'm.room.message' && type !== SILENT_SCHEDULE_TRIGGER_EVENT_TYPE) return false;
  if (event.isRelation(RelationType.Replace)) return false;
  const content = event.getContent<Record<string, unknown>>();
  const kind = content[SOURCE_KIND_KEY];
  return (
    kind === 'reactive_trigger' ||
    kind === 'external_trigger' ||
    REACTIVE_TRIGGER_ID_KEY in content ||
    EXTERNAL_TRIGGER_ID_KEY in content
  );
};

const runKeys = (room: Room): Set<string> =>
  new Set(
    roomActiveRuns(room).runs.map(({ agentId, threadId }) => JSON.stringify([agentId, threadId]))
  );

const startInvalidator = (mx: MatrixClient) => {
  const caches = new Map<QueryClient, number>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const invalidate = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      for (const queryClient of caches.keys()) void invalidateTriggerQueries(queryClient, mx);
    }, 250);
  };
  const encryptedLive = new WeakSet<MatrixEvent>();
  const onTimeline = (
    event: MatrixEvent,
    room?: Room,
    toStart?: boolean,
    removed?: boolean,
    data?: IRoomTimelineData
  ) => {
    if (removed) encryptedLive.delete(event);
    if (toStart || removed || data?.liveEvent === false || room?.getMyMembership() !== 'join')
      return;
    if (isTriggerWake(event)) invalidate();
    else if (event.getType() === 'm.room.encrypted' || event.isDecryptionFailure())
      encryptedLive.add(event);
  };
  const onDecrypted = (event: MatrixEvent) => {
    // A failed attempt may be retried when the room key arrives.
    if (event.isDecryptionFailure() || !encryptedLive.delete(event)) return;
    if (isTriggerWake(event)) invalidate();
  };
  const previousRuns = new WeakMap<Room, Set<string>>();
  const seedRoomRuns = (room: Room) => {
    if (room.getMyMembership() === 'join') previousRuns.set(room, runKeys(room));
    else previousRuns.delete(room);
  };
  for (const room of mx.getRooms()) seedRoomRuns(room);
  const onState = (event: MatrixEvent, state: RoomState) => {
    if (event.getType() !== MINDROOM_ACTIVE_RUNS_EVENT) return;
    const room = mx.getRoom(state.roomId);
    if (room?.getMyMembership() !== 'join') return;
    const next = runKeys(room);
    const previous = previousRuns.get(room);
    if (previous && [...previous].some((key) => !next.has(key))) invalidate();
    previousRuns.set(room, next);
  };
  const onMembership = (room: Room) => {
    seedRoomRuns(room);
    invalidate();
  };
  mx.on(RoomEvent.Timeline, onTimeline);
  mx.on(MatrixEventEvent.Decrypted, onDecrypted);
  mx.on(RoomStateEvent.Events, onState);
  mx.on(RoomEvent.MyMembership, onMembership);
  mx.on(ClientEvent.Room, seedRoomRuns);
  return {
    caches,
    dispose: () => {
      clearTimeout(timer);
      mx.removeListener(RoomEvent.Timeline, onTimeline);
      mx.removeListener(MatrixEventEvent.Decrypted, onDecrypted);
      mx.removeListener(RoomStateEvent.Events, onState);
      mx.removeListener(RoomEvent.MyMembership, onMembership);
      mx.removeListener(ClientEvent.Room, seedRoomRuns);
    },
  };
};

const liveClients = new WeakMap<MatrixClient, ReturnType<typeof startInvalidator>>();

export const useTriggerInvalidation = (mx: MatrixClient, enabled: boolean) => {
  const queryClient = useQueryClient();
  useEffect(() => {
    if (!enabled || typeof mx.on !== 'function') return undefined;
    const live = liveClients.get(mx) ?? startInvalidator(mx);
    liveClients.set(mx, live);
    live.caches.set(queryClient, (live.caches.get(queryClient) ?? 0) + 1);
    return () => {
      const count = live.caches.get(queryClient) ?? 0;
      if (count > 1) live.caches.set(queryClient, count - 1);
      else live.caches.delete(queryClient);
      if (live.caches.size > 0) return;
      live.dispose();
      liveClients.delete(mx);
    };
  }, [enabled, mx, queryClient]);
};

const EMPTY_TRIGGERS: ReadonlyMap<string, readonly RoomTrigger[]> = new Map();

/** Watch each room's routed server, never trusting a response's room attribution on its own. */
export const useAllRoomTriggers = (
  enabled: boolean
): ReadonlyMap<string, readonly RoomTrigger[]> => {
  const mx = useMatrixClient();
  const routes = useRoomMindroomServerMap(mx, enabled);
  const urls = useMemo(() => [...new Set(routes.values())], [routes]);
  useTriggerInvalidation(mx, enabled);
  const data = useQueries({
    queries: urls.map((url) => ({ ...clientTriggersOptions(mx, url), enabled })),
    combine: (results) => results.map((result) => result.data),
  });
  return useMemo(() => {
    if (urls.length === 0) return EMPTY_TRIGGERS;
    const byUrl = new Map(urls.map((url, i) => [url, data[i]]));
    const triggers = new Map<string, readonly RoomTrigger[]>();
    for (const [roomId, url] of routes) {
      const rooms = byUrl.get(url);
      const rows = rooms && rooms !== 'unsupported' ? rooms[roomId] : undefined;
      if (rows?.length) triggers.set(roomId, rows);
    }
    return triggers.size ? triggers : EMPTY_TRIGGERS;
  }, [urls, data, routes]);
};
