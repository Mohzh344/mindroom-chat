import {
  Direction,
  EventType,
  MatrixEvent,
  SyncState,
  type MatrixClient,
  type Room,
} from 'matrix-js-sdk';
import { vi } from 'vitest';
import { MINDROOM_THREAD_TAGS_EVENT } from '../../../event-store/threads/threadTags';
import { StateEvent } from '../../../matrix/types/room';
import { ALL_THREADS_TEST_USER_ID as ME } from '../allThreads.test.shared';

export const makeFakeListRoom = (
  roomId: string,
  name: string,
  {
    userLevel = 50,
    stateDefault = 50,
    knownRootIds = [],
    pinnedIds = [],
    tagEvents = [],
  }: {
    userLevel?: number;
    stateDefault?: number;
    knownRootIds?: string[];
    pinnedIds?: string[];
    tagEvents?: MatrixEvent[];
  } = {}
): Room => {
  const knownRoots = new Map(
    knownRootIds.map((id) => {
      const event = new MatrixEvent({
        event_id: id,
        room_id: roomId,
        type: 'm.room.message',
        sender: ME,
        content: { msgtype: 'm.text', body: id },
      });
      Object.defineProperty(event, 'isThreadRoot', { value: true });
      return [id, event] as const;
    })
  );
  const powerEvent = new MatrixEvent({
    type: StateEvent.RoomPowerLevels,
    state_key: '',
    sender: ME,
    content: { users_default: userLevel, state_default: stateDefault, events_default: 0 },
  });
  const createEvent = new MatrixEvent({
    type: StateEvent.RoomCreate,
    state_key: '',
    sender: ME,
    content: { room_version: '11' },
  });
  const pinnedEvent = new MatrixEvent({
    event_id: `$pins-${roomId}`,
    room_id: roomId,
    type: StateEvent.RoomPinnedEvents,
    state_key: '',
    sender: ME,
    content: { pinned: pinnedIds },
  });
  const member = { userId: ME, name: 'Me', rawDisplayName: 'Me', membership: 'join' };
  const state = {
    getMembers: () => [member],
    maySendEvent: () => userLevel >= 0,
    getStateEvents: (type: string, stateKey?: string) => {
      if (type === (StateEvent.RoomPowerLevels as string)) return powerEvent;
      if (type === (StateEvent.RoomCreate as string)) return createEvent;
      if (type === (StateEvent.RoomPinnedEvents as string)) return pinnedEvent;
      if (type === MINDROOM_THREAD_TAGS_EVENT) return tagEvents;
      return stateKey === undefined ? [] : null;
    },
  };
  return {
    roomId,
    name,
    myUserId: ME,
    getMyMembership: () => 'join',
    getCanonicalAlias: () => null,
    membersLoaded: () => true,
    loadMembersIfNeeded: () => Promise.resolve(true),
    getMember: (id: string) => (id === ME ? member : null),
    getMembers: () => [member],
    getThread: (id: string) => {
      const rootEvent = knownRoots.get(id);
      return rootEvent
        ? { rootEvent, findEventById: () => rootEvent, initialize: () => Promise.resolve() }
        : undefined;
    },
    findEventById: (id: string) => knownRoots.get(id),
    getUnfilteredTimelineSet: () => ({ findEventById: () => undefined }),
    getLiveTimeline: () => ({ getState: () => state, getEvents: () => [] }),
    currentState: state,
    on: vi.fn(),
    off: vi.fn(),
    removeListener: vi.fn(),
  } as unknown as Room;
};

export const makeFakeListClient = (
  rooms: readonly Room[],
  sendStateEvent = vi.fn().mockResolvedValue({ event_id: '$sent' })
): MatrixClient => {
  const roomMap = new Map(rooms.map((room) => [room.roomId, room]));
  const mx = {
    getSafeUserId: () => ME,
    getUserId: () => ME,
    getHomeserverUrl: () => 'https://example.org',
    getRoom: (id: string) => roomMap.get(id) ?? null,
    getSyncState: () => SyncState.Syncing,
    on: vi.fn(),
    off: vi.fn(),
    removeListener: vi.fn(),
    mxcUrlToHttp: () => null,
    sendStateEvent,
    getStateEvent: vi.fn().mockImplementation(async (roomId: string, type: string) => {
      if (type !== (EventType.RoomPinnedEvents as string)) return {};
      return (
        roomMap
          .get(roomId)
          ?.getLiveTimeline()
          .getState(Direction.Forward)
          ?.getStateEvents(type, '')
          ?.getContent() ?? { pinned: [] }
      );
    }),
  } as unknown as MatrixClient;
  rooms.forEach((room) => Object.assign(room, { client: mx }));
  return mx;
};
