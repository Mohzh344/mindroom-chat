// @vitest-environment jsdom
import { cleanup, fireEvent, render } from '@testing-library/react';
import type { MatrixClient } from 'matrix-js-sdk';
import { useEffect, useLayoutEffect, useReducer, useState } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { useLoadedRoomMembers } from '../../matrix/hooks/useLoadedRoomMembers';
import { useVisibleThreadMembers } from './useVisibleThreadMembers';

vi.mock('../../matrix/hooks/useLoadedRoomMembers', () => ({
  useLoadedRoomMembers: vi.fn(() => 0),
}));
afterEach(cleanup);

const roomA = '!room-a:example.org';
const roomB = '!room-b:example.org';
type CardProps = { onRoomMounted: ReturnType<typeof useVisibleThreadMembers>['onRoomMounted'] };

function Card({ onRoomMounted, roomId }: CardProps & { roomId: string }) {
  useEffect(() => onRoomMounted(roomId), [onRoomMounted, roomId]);
  return null;
}

it.each([false, true])(
  'tracks the rooms with mounted cards without commits for duplicate cards (StrictMode: %s)',
  (mode) => {
    const commits: ReadonlyArray<string>[] = [];
    const mx = {} as MatrixClient;
    const switchRooms = [['$b0', roomB]] as const;
    const steps = [
      [],
      [['$a0', roomA]],
      [
        ['$a0', roomA],
        ['$a1', roomA],
      ],
      [['$a0', roomA]],
      switchRooms,
      [['$b1', roomB]],
      [],
    ] as const;
    function Cards({ onRoomMounted, refreshParent }: CardProps & { refreshParent: () => void }) {
      const [step, setStep] = useState(0);
      const cards = steps[step];
      useLayoutEffect(() => {
        // A pending parent update makes the cleanup and mount updaters read the final set.
        if (cards === switchRooms) refreshParent();
      }, [cards, refreshParent]);
      return (
        <>
          <button type="button" onClick={() => setStep((n) => n + 1)}>
            Next
          </button>
          {cards?.map(([id, roomId]) => (
            <Card key={id} onRoomMounted={onRoomMounted} roomId={roomId} />
          ))}
        </>
      );
    }
    function Parent() {
      const [, refreshParent] = useReducer((n: number) => n + 1, 0);
      const { onRoomMounted } = useVisibleThreadMembers({
        mx,
        rooms: [],
        activeRoomIds: [],
        paused: false,
        hydrateForSearch: false,
      });
      useLayoutEffect(() => {
        commits.push(vi.mocked(useLoadedRoomMembers).mock.lastCall![1]);
      });
      return <Cards onRoomMounted={onRoomMounted} refreshParent={refreshParent} />;
    }

    const { getByRole } = render(<Parent />, { reactStrictMode: mode });
    expect(commits.at(-1)).toEqual([]);
    const button = getByRole('button', { name: 'Next' });
    const next = () => {
      commits.length = 0;
      fireEvent.click(button);
      return commits;
    };
    expect(next(), 'first card mounts').toEqual([[roomA]]);
    expect(next(), 'second card mounts in the same room').toEqual([]);
    expect(next(), 'second card unmounts').toEqual([]);
    expect(next(), 'sole card changes rooms').toEqual([[roomB]]);
    for (const roomIds of next()) {
      expect(roomIds, 'same-room card swap keeps the room active').toEqual([roomB]);
    }
    expect(next(), 'last card unmounts').toEqual([[]]);
  }
);
