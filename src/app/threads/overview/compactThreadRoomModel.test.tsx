import { act, create } from 'react-test-renderer';
import { createClient, MatrixEvent, Room, RoomStateEvent } from 'matrix-js-sdk';
import { expect, it, vi } from 'vitest';
import { ROOM_SETTINGS_EVENT } from '../../matrix/protocol/roomSettings';
import { useRoomModels } from '../../models/useRoomModels';
import { modelCatalogStorageKey } from '../../preferences/accountStorageKeys';
import { resolveCompactThreadParticipantModels } from './compactThreadParticipantModel';

it('updates the badge on room model state changes and drops stale inherited room overrides', () => {
  const viewer = '@mara:test';
  const agent = '@mindroom_larch:test';
  const roomId = '!room:test';
  const seed = {
    runtime: { userId: '@mindroom_router:test', deviceId: 'A', curveKey: 'a' },
    agentUserIds: [agent],
    models: [
      { key: 'previous', provider: 'anthropic', id: 'claude-example' },
      {
        key: 'next',
        provider: 'google',
        id: 'gemini-example',
        reasoning_levels: ['high'],
        reasoning_default: 'high',
      },
    ],
    inherited: [{ entity: 'larch', model: 'previous', source: 'room' }],
  };
  const storageKey = modelCatalogStorageKey(viewer);
  vi.stubGlobal('localStorage', {
    getItem: (key: string) =>
      key === storageKey ? JSON.stringify({ version: 1, rooms: { [roomId]: [seed] } }) : null,
  });
  const mx = createClient({ baseUrl: 'https://test', userId: viewer });
  const room = new Room(roomId, mx, viewer);
  mx.reEmitter.reEmit(room.currentState, [RoomStateEvent.Events]);
  const setModel = (value?: string) =>
    room.currentState.setStateEvents([
      new MatrixEvent({
        type: ROOM_SETTINGS_EVENT,
        state_key: 'model',
        room_id: roomId,
        sender: viewer,
        event_id: value ? `$${value}` : '$cleared',
        content: value ? { value } : {},
      }),
    ]);
  setModel('previous');
  function BadgeProvider() {
    const models = useRoomModels(mx, room);
    const [model] = resolveCompactThreadParticipantModels(
      room,
      '$root',
      undefined,
      [agent],
      viewer,
      models
    );
    return <span>{model?.provider ?? 'No badge'}</span>;
  }
  let renderer!: ReturnType<typeof create>;
  try {
    act(() => {
      renderer = create(<BadgeProvider />);
    });
    const provider = () => renderer.root.findByType('span').props.children as string;
    expect(provider()).toBe('anthropic');
    act(() => setModel('next@high'));
    expect(provider()).toBe('google');
    act(() => setModel());
    expect(provider()).toBe('No badge');
  } finally {
    act(() => renderer?.unmount());
    vi.unstubAllGlobals();
  }
});
