// @vitest-environment jsdom
import { Activity } from 'react';
import { act, render } from '@testing-library/react';
import { createClient, MatrixEvent, Room } from 'matrix-js-sdk';
import { expect, it } from 'vitest';
import { StateEvent } from '../types/room';
import { usePowerLevels } from './usePowerLevels';
import { useRoomCreators } from './useRoomCreators';
import { useStateEvent } from './useStateEvent';

it('reads current keyed state and permissions when an Activity reconnects', () => {
  const userId = '@alice:example.org';
  const mx = createClient({ baseUrl: 'https://matrix.example.org', userId });
  const room = new Room('!room:example.org', mx, userId);
  function Probe() {
    const title: unknown = useStateEvent(room, StateEvent.RoomName)?.getContent().name;
    const name = typeof title === 'string' ? title : 'unnamed';
    const power = usePowerLevels(room).state_default;
    const creator = useRoomCreators(room).has(userId);
    return <output>{`${name} ${power ?? 0} ${creator}`}</output>;
  }
  const tree = (mode: 'visible' | 'hidden') => (
    <Activity mode={mode}>
      <Probe />
    </Activity>
  );
  const view = render(tree('visible'));
  expect(view.container.textContent).toBe('unnamed 0 false');
  view.rerender(tree('hidden'));
  act(() => {
    room.currentState.setStateEvents(
      (
        [
          [StateEvent.RoomCreate, { room_version: '12' }],
          [StateEvent.RoomName, { name: 'Workshop' }],
          [StateEvent.RoomPowerLevels, { state_default: 50 }],
        ] as const
      ).map(
        ([type, content]) =>
          new MatrixEvent({
            type,
            state_key: '',
            room_id: room.roomId,
            sender: userId,
            content,
          })
      )
    );
  });
  view.rerender(tree('visible'));
  expect(view.container.textContent).toBe('Workshop 50 true');
  view.unmount();
});
