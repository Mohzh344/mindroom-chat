import type { Room } from 'matrix-js-sdk';
import { vi } from 'vitest';
import {
  ROOM_THREAD_MODE_EVENT,
  type RoomThreadMode,
} from '../../../matrix/protocol/roomThreadMode';
import { StateEvent } from '../../../matrix/types/room';
import { ALL_THREADS_TEST_USER_ID as ME } from '../allThreads.test.shared';
import { createEmitter } from './createEmitter';

type FakeMemberInput = {
  userId: string;
  membership: string;
  name: string;
  rawDisplayName?: string;
  avatarMxc?: string;
};

const toFakeMember = (member: FakeMemberInput) => ({
  ...member,
  rawDisplayName: member.rawDisplayName ?? member.name,
  getMxcAvatarUrl: () => member.avatarMxc ?? null,
});

export type FakeRoom = Room & {
  emit: (event: string, ...args: unknown[]) => void;
  setName: (next: string) => void;
  setMembers: (next: FakeMemberInput[]) => void;
  setPinnedEventIds: (next: string[]) => void;
  setPowerLevels: (next: Record<string, unknown>) => void;
  setTimelineEvents: (next: unknown[]) => void;
  setReadReceipt: (next: { eventId: string; ts: number } | null) => void;
};

export const makeFakeRoom = (
  roomId: string,
  initialName: string,
  opts: {
    isSpace?: boolean;
    canSend?: boolean;
    hasAgent?: boolean;
    canonicalAlias?: string | null;
    threadMode?: RoomThreadMode;
    timelineEvents?: unknown[];
    pinnedEventIds?: string[];
    membersLoaded?: boolean;
    loadMembersIfNeeded?: () => Promise<boolean>;
    members?: FakeMemberInput[];
  } = {}
): FakeRoom => {
  const emitter = createEmitter();
  const canSend = opts.canSend ?? true;
  let name = initialName;
  let membersLoaded = opts.membersLoaded ?? true;
  let members = (
    opts.members ??
    (opts.hasAgent
      ? [{ userId: '@mindroom_code:example.org', membership: 'join', name: 'Code' }]
      : [{ userId: ME, membership: 'join', name: 'Me' }])
  ).map(toFakeMember);
  let pinnedEventIds = opts.pinnedEventIds ?? [];
  let timelineEvents = opts.timelineEvents ?? [];
  let readReceipt: { eventId: string; data: { ts: number } } | null = null;

  let powerLevelsContent: Record<string, unknown> = {
    users_default: 0,
    events_default: canSend ? 0 : 50,
  };
  const powerEvent = {
    getContent: () => powerLevelsContent,
  };
  const threadModeEvent = opts.threadMode
    ? { getContent: () => ({ mode: opts.threadMode }) }
    : null;
  const state = {
    getStateEvents: (type: string) => {
      if (type === 'm.room.power_levels') return powerEvent;
      if (type === (StateEvent.RoomCreate as string)) {
        return { getContent: () => (opts.isSpace ? { type: 'm.space' } : {}), getTs: () => 0 };
      }
      if (type === (StateEvent.RoomPinnedEvents as string)) {
        return { getContent: () => ({ pinned: pinnedEventIds }) };
      }
      return null;
    },
  };

  return {
    roomId,
    get name() {
      return name;
    },
    isSpaceRoom: () => opts.isSpace === true,
    getType: () => (opts.isSpace ? 'm.space' : undefined),
    getMyMembership: () => 'join',
    getCanonicalAlias: () => opts.canonicalAlias ?? null,
    getMxcAvatarUrl: () => null,
    getJoinRule: () => 'invite',
    getAvatarFallbackMember: () => null,
    membersLoaded: () => membersLoaded,
    loadMembersIfNeeded: () =>
      (opts.loadMembersIfNeeded?.() ?? Promise.resolve(true)).then((loaded) => {
        membersLoaded = true;
        return loaded;
      }),
    getMembers: () => members,
    getJoinedMembers: () => members.filter((member) => member.membership === 'join'),
    getMember: (userId: string) => members.find((member) => member.userId === userId) ?? null,
    getThread: () => undefined,
    findEventById: (eventId: string) =>
      (timelineEvents as Array<{ getId?: () => string }>).find((e) => e.getId?.() === eventId),
    getOldestThreadedReceiptTs: () => 0,
    getThreadUnreadNotificationCount: () => 0,
    getEventReadUpTo: () => null,
    getReadReceiptForUserId: (userId: string) => (userId === ME ? readReceipt : null),
    getUnfilteredTimelineSet: () => ({ findEventById: () => undefined }),
    currentState: {
      getStateEvents: (type?: string, stateKey?: string) => {
        if (type === ROOM_THREAD_MODE_EVENT && stateKey === '') return threadModeEvent;
        return stateKey === undefined ? [] : null;
      },
    },
    getLiveTimeline: () => ({
      getEvents: () => timelineEvents,
      getState: () => state,
    }),
    on: emitter.on,
    off: emitter.off,
    removeListener: emitter.removeListener,
    emit: emitter.emit,
    setName: (next: string) => {
      name = next;
    },
    setMembers: (next: FakeMemberInput[]) => {
      members = next.map(toFakeMember);
    },
    setPinnedEventIds: (next: string[]) => {
      pinnedEventIds = next;
    },
    setPowerLevels: (next: Record<string, unknown>) => {
      powerLevelsContent = next;
    },
    setTimelineEvents: (next: unknown[]) => {
      timelineEvents = next;
    },
    setReadReceipt: (next: { eventId: string; ts: number } | null) => {
      readReceipt = next ? { eventId: next.eventId, data: { ts: next.ts } } : null;
    },
    client: {
      on: vi.fn(),
      removeListener: vi.fn(),
    },
  } as unknown as FakeRoom;
};
