import { EventEmitter } from 'node:events';
import React, { Activity, useMemo } from 'react';
import { act, create, ReactTestRenderer } from 'react-test-renderer';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ClientEvent,
  MatrixClient,
  MatrixEvent,
  Room,
  RoomMember,
  RoomMemberEvent,
} from 'matrix-js-sdk';
import { logger } from 'matrix-js-sdk/lib/logger';
import { useRoomMembers } from './useRoomMembers';

vi.mock('matrix-js-sdk/lib/logger', () => ({
  logger: {
    warn: vi.fn(),
  },
}));

type Deferred<T> = {
  promise: Promise<T>;
  resolve: (value: T) => void;
};

const deferred = <T,>(): Deferred<T> => {
  let resolve: (value: T) => void = () => undefined;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
};

const createMember = (userId: string): RoomMember =>
  ({
    userId,
    membership: 'join',
  }) as RoomMember;

const createMembershipEvent = (roomId: string): MatrixEvent =>
  ({
    getRoomId: () => roomId,
  }) as MatrixEvent;

type UseRoomMembersProbeProps = {
  mx: MatrixClient;
  roomId: string;
};
function UseRoomMembersProbe({ mx, roomId }: UseRoomMembersProbeProps) {
  const members = useRoomMembers(mx, roomId);
  return <output>{members.map((member) => member.userId).join(',')}</output>;
}

const mountedRenderers = new Set<ReactTestRenderer>();

const renderProbe = (probe: React.ReactElement): ReactTestRenderer => {
  let renderer: ReactTestRenderer | undefined;
  act(() => {
    renderer = create(probe);
  });
  expect(renderer).toBeDefined();
  mountedRenderers.add(renderer as ReactTestRenderer);
  return renderer as ReactTestRenderer;
};

const readOutputText = (renderer: ReactTestRenderer): string =>
  renderer.root.findByType('output').children.join('');

const unmountRenderer = (renderer: ReactTestRenderer): void => {
  act(() => {
    renderer.unmount();
  });
  mountedRenderers.delete(renderer);
};

afterEach(() => {
  for (const renderer of Array.from(mountedRenderers)) {
    unmountRenderer(renderer);
  }
  vi.clearAllMocks();
});

function UseRoomMemberNamesProbe({ mx, roomId }: UseRoomMembersProbeProps) {
  const members = useRoomMembers(mx, roomId);
  return <output>{members.map((member) => member.name).join(',')}</output>;
}

describe('useRoomMembers', () => {
  it('keeps the first render when the loaded member references have not changed', async () => {
    const roomId = '!room:example.org';
    const member = createMember('@member:example.org');
    const loadMembersIfNeeded = vi.fn(async () => undefined);
    const mx = Object.assign(new EventEmitter(), {
      getRoom: () => ({ getMembers: () => [member], loadMembersIfNeeded }),
    }) as unknown as MatrixClient;
    const render = vi.fn();
    function Probe() {
      render(useRoomMembers(mx, roomId));
      return null;
    }
    await act(async () => {
      renderProbe(<Probe />);
    });
    expect(loadMembersIfNeeded).toHaveBeenCalledOnce();
    expect(render.mock.calls).toEqual([[[member]]]);
  });

  it("shows a member's new display name when it changes", () => {
    const roomId = '!room:example.org';
    const agent = { ...createMember('@agent:example.org'), name: 'Helper' } as RoomMember;
    const room = {
      roomId,
      // Like the SDK, a new array on every call.
      getMembers: vi.fn(() => [agent]),
      loadMembersIfNeeded: vi.fn(() => deferred<void>().promise),
    } as unknown as Room;
    const mx = Object.assign(new EventEmitter(), {
      getRoom: vi.fn(() => room),
    }) as unknown as MatrixClient;
    const renderer = renderProbe(<UseRoomMemberNamesProbe mx={mx} roomId={roomId} />);
    expect(readOutputText(renderer)).toBe('Helper');

    // The SDK updates the member in place, then emits Name (and not Membership).
    agent.name = 'Research Helper';
    act(() => {
      (mx as unknown as EventEmitter).emit(
        RoomMemberEvent.Name,
        createMembershipEvent(roomId),
        agent,
        'Helper'
      );
    });

    expect(readOutputText(renderer)).toBe('Research Helper');
  });

  it('refreshes memoized membership when a member mutates during an Activity hide', () => {
    const roomId = '!room:example.org';
    const member = createMember('@member:example.org');
    const mx = Object.assign(new EventEmitter(), {
      getRoom: () => ({ getMembers: () => [member], loadMembersIfNeeded: async () => undefined }),
    }) as unknown as MatrixClient;
    function Probe() {
      const members = useRoomMembers(mx, roomId);
      const joined = useMemo(
        () => members.filter((m) => m.membership === 'join').length,
        [members]
      );
      return <output>{joined}</output>;
    }
    const tree = (mode: 'visible' | 'hidden') => (
      <Activity mode={mode}>
        <Probe />
      </Activity>
    );
    const renderer = renderProbe(tree('visible'));
    expect(readOutputText(renderer)).toBe('1');
    act(() => renderer.update(tree('hidden')));
    member.membership = 'leave';
    act(() => renderer.update(tree('visible')));
    expect(readOutputText(renderer)).toBe('0');
  });

  it("never gives the previous room's members after a switch to another room", () => {
    const rooms = new Map(
      ['a', 'b'].map((letter) => [
        `!${letter}:example.org`,
        {
          roomId: `!${letter}:example.org`,
          getMembers: () => [createMember(`@member-of-${letter}:example.org`)],
          loadMembersIfNeeded: () => deferred<void>().promise,
        } as unknown as Room,
      ])
    );
    const mx = Object.assign(new EventEmitter(), {
      getRoom: (roomId: string) => rooms.get(roomId) ?? null,
    }) as unknown as MatrixClient;
    const seen: string[] = [];
    function Probe({ roomId }: { roomId: string }) {
      seen.push(
        useRoomMembers(mx, roomId)
          .map((member) => member.userId)
          .join(',')
      );
      return null;
    }
    const renderer = renderProbe(<Probe roomId="!a:example.org" />);
    seen.length = 0;

    act(() => {
      renderer.update(<Probe roomId="!b:example.org" />);
    });

    expect(new Set(seen)).toEqual(new Set(['@member-of-b:example.org']));
  });

  it('publishes live membership updates while full member load is still pending', async () => {
    const roomId = '!room:example.org';
    const alice = createMember('@alice:example.org');
    const bob = createMember('@bob:example.org');
    const carol = createMember('@carol:example.org');
    let members = [alice];
    const memberLoad = deferred<void>();
    const room = {
      roomId,
      getMembers: vi.fn(() => members),
      loadMembersIfNeeded: vi.fn(() => memberLoad.promise),
    } as unknown as Room;
    const mx = Object.assign(new EventEmitter(), {
      getRoom: vi.fn(() => room),
    }) as unknown as MatrixClient;

    const renderer = renderProbe(<UseRoomMembersProbe mx={mx} roomId={roomId} />);

    expect(readOutputText(renderer)).toBe('@alice:example.org');

    members = [alice, bob];
    act(() => {
      (mx as unknown as EventEmitter).emit(
        RoomMemberEvent.Membership,
        createMembershipEvent(roomId),
        bob,
        'invite'
      );
    });

    expect(readOutputText(renderer)).toBe('@alice:example.org,@bob:example.org');

    members = [alice, bob, carol];
    await act(async () => {
      memberLoad.resolve();
      await memberLoad.promise;
    });

    expect(readOutputText(renderer)).toBe('@alice:example.org,@bob:example.org,@carol:example.org');

    unmountRenderer(renderer);
  });

  it('loads the full list of a room the client learns of after mount', async () => {
    const roomId = '!late:example.org';
    const alice = createMember('@alice:example.org');
    const bob = createMember('@bob:example.org');
    let members = [alice];
    const memberLoad = deferred<void>();
    const room = {
      roomId,
      getMembers: vi.fn(() => members),
      loadMembersIfNeeded: vi.fn(() => memberLoad.promise),
    } as unknown as Room;
    const otherRoom = {
      roomId: '!other:example.org',
      loadMembersIfNeeded: vi.fn(() => deferred<void>().promise),
    } as unknown as Room;
    let knownRoom: Room | null = null;
    const mx = Object.assign(new EventEmitter(), {
      getRoom: vi.fn(() => knownRoom),
    }) as unknown as MatrixClient;
    const emitter = mx as unknown as EventEmitter;

    const renderer = renderProbe(<UseRoomMembersProbe mx={mx} roomId={roomId} />);
    expect(readOutputText(renderer)).toBe('');

    act(() => {
      emitter.emit(ClientEvent.Room, otherRoom);
    });
    expect(otherRoom.loadMembersIfNeeded).not.toHaveBeenCalled();

    // Like the SDK, the client stores the room before it emits Room.
    knownRoom = room;
    act(() => {
      emitter.emit(ClientEvent.Room, room);
    });
    expect(room.loadMembersIfNeeded).toHaveBeenCalledTimes(1);
    expect(readOutputText(renderer)).toBe('@alice:example.org');

    members = [alice, bob];
    await act(async () => {
      memberLoad.resolve();
      await memberLoad.promise;
    });
    expect(readOutputText(renderer)).toBe('@alice:example.org,@bob:example.org');

    unmountRenderer(renderer);
    expect(emitter.listenerCount(ClientEvent.Room)).toBe(0);
  });

  it('handles member load rejection without an unhandled promise', async () => {
    const roomId = '!room:example.org';
    const alice = createMember('@alice:example.org');
    const loadError = new Error('member load failed');
    const room = {
      roomId,
      getMembers: vi.fn(() => [alice]),
      loadMembersIfNeeded: vi.fn(() => Promise.reject(loadError)),
    } as unknown as Room;
    const mx = Object.assign(new EventEmitter(), {
      getRoom: vi.fn(() => room),
    }) as unknown as MatrixClient;

    const renderer = renderProbe(<UseRoomMembersProbe mx={mx} roomId={roomId} />);

    expect(readOutputText(renderer)).toBe('@alice:example.org');

    await act(async () => {
      await Promise.resolve();
    });

    expect(logger.warn).toHaveBeenCalledWith(
      '[useRoomMembers] Failed to load room members',
      loadError
    );

    unmountRenderer(renderer);
  });
});
