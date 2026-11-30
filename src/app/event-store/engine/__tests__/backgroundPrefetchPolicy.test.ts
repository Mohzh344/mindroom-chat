import { type MatrixClient, type Room, NotificationCountType } from 'matrix-js-sdk';
import { describe, expect, it } from 'vitest';
import {
  collectSpaceRoomIds,
  hasReachedRoomRunawayGuard,
  isRoomEligibleForBackgroundPrefetch,
  rankBackgroundPrefetchRooms,
  readDirectRoomIds,
} from '../backgroundPrefetchPolicy';

const room = (roomId: string, joinRule?: string, count?: number, overrides?: Partial<Room>) =>
  ({
    roomId,
    getMyMembership: () => 'join',
    isSpaceRoom: () => false,
    getJoinRule: () => joinRule,
    getJoinedMemberCount: () => count,
    ...overrides,
  }) as Room;

const direct = new Set(['!dm']);

describe('background prefetch policy', () => {
  it.each([
    ['!dm', undefined, undefined, true],
    ['!dm', 'invite', 100, true],
    ['!dm', 'public', 2, false],
    ['!dm', 'invite', 101, false],
    ['!dm', 'invite', NaN, false],
    ['!small', 'invite', 100, true],
    ['!small', 'private', 100, true],
    ['!large', 'invite', 101, false],
    ['!restricted', 'restricted', 50, true],
    ['!restricted', 'knock_restricted', 50, true],
    ['!restricted', 'restricted', 51, false],
    ['!public', 'public', 2, false],
    ['!knock', 'knock', 2, false],
    ['!unknown', undefined, 2, false],
    ['!unknown', 'invite', undefined, false],
    ['!invalid', 'invite', Number.NaN, false],
    ['!invalid', 'invite', -1, false],
    ['!invalid', 'invite', Infinity, false],
  ])('classifies private scope: %s %s %s -> %s', (id, rule, count, eligible) => {
    expect(
      isRoomEligibleForBackgroundPrefetch(room(id, rule, count), 'private-and-agent-rooms', direct)
    ).toBe(eligible);
  });

  it('requires joined non-Space rooms and honors scope extremes before classifiers', () => {
    expect(isRoomEligibleForBackgroundPrefetch(room('!dm'), 'current-room-only', direct)).toBe(
      false
    );
    expect(isRoomEligibleForBackgroundPrefetch(room('!public'), 'all-rooms', direct)).toBe(true);
    expect(
      isRoomEligibleForBackgroundPrefetch(
        room('!dm', undefined, undefined, { getMyMembership: () => 'leave' }),
        'all-rooms',
        direct
      )
    ).toBe(false);
    expect(
      isRoomEligibleForBackgroundPrefetch(
        room('!space', undefined, undefined, { isSpaceRoom: () => true }),
        'all-rooms',
        direct
      )
    ).toBe(false);
    expect(isRoomEligibleForBackgroundPrefetch(null, 'all-rooms', direct)).toBe(false);
  });

  it('parses m.direct defensively and deduplicates IDs', () => {
    const mx = {
      getAccountData: () => ({
        getContent: () => ({ a: ['!dm', 7], b: ['!dm', '!other'], c: '!not-an-array' }),
      }),
    } as unknown as MatrixClient;
    expect(readDirectRoomIds(mx)).toEqual(new Set(['!dm', '!other']));
    expect(readDirectRoomIds({} as MatrixClient)).toEqual(new Set());
  });

  it('finds nested Space children without following invalid links or cycles', () => {
    const space = (roomId: string, children: [string, unknown][]) => ({
      roomId,
      isSpaceRoom: () => true,
      currentState: {
        getStateEvents: () =>
          children.map(([child, via]) => ({
            getStateKey: () => child,
            getContent: () => ({ via }),
          })),
      },
    });
    const rooms = new Map([
      [
        '!space',
        space('!space', [
          ['!nested', ['test']],
          ['!a', ['test']],
          ['!bad', []],
          ['!bad2', [3]],
        ]),
      ],
      [
        '!nested',
        space('!nested', [
          ['!space', ['test']],
          ['!b', ['test']],
        ]),
      ],
    ]);
    const mx = { getRoom: (id: string) => rooms.get(id) } as unknown as MatrixClient;
    expect([...collectSpaceRoomIds(mx, '!space')]).toEqual(['!nested', '!a', '!b']);
    expect(collectSpaceRoomIds(mx, undefined).size).toBe(0);
  });

  it('ranks active Space, unread, activity and finally ID', () => {
    const rooms = [
      room('!b'),
      room('!a'),
      room('!recent', undefined, undefined, { getLastActiveTimestamp: () => 700 }),
      room('!highlight', undefined, undefined, {
        getUnreadNotificationCount: (kind) => Number(kind === NotificationCountType.Highlight),
      }),
      room('!server', undefined, undefined, {
        serverUnreadNotifications: { notification_count: 1 },
        getLastActiveTimestamp: () => 10,
      }),
      room('!space-child'),
    ];
    expect(
      rankBackgroundPrefetchRooms(rooms, new Set(['!space-child'])).map((item) => item.roomId)
    ).toEqual(['!space-child', '!server', '!highlight', '!recent', '!a', '!b']);
  });

  it('caps rooms independently by event count and text bytes', () => {
    const cap = 50 * 1024 * 1024;
    expect(hasReachedRoomRunawayGuard(9999, cap - 1)).toBe(false);
    expect(hasReachedRoomRunawayGuard(10000, 0)).toBe(true);
    expect(hasReachedRoomRunawayGuard(0, cap)).toBe(true);
  });
});
