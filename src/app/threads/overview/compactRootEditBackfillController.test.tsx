import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { MatrixClient, MatrixEvent, Room } from 'matrix-js-sdk';
import { afterEach, expect, it, vi } from 'vitest';
import { useCompactRootEditBackfillController } from './compactRootEditBackfillController';

let renderer: ReactTestRenderer | undefined;
afterEach(() => {
  act(() => renderer?.unmount());
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('starts root edit requests after paint and does not mark a cancelled start as attempted', async () => {
  vi.useFakeTimers();
  let frame!: FrameRequestCallback;
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    frame = callback;
    return 1;
  });
  vi.stubGlobal('cancelAnimationFrame', vi.fn());
  const roomId = '!room:example.org';
  const userId = '@agent:example.org';
  const mx = new MatrixClient({ baseUrl: 'https://example.org', userId });
  const room = new Room(roomId, mx, userId);
  const relations = vi
    .spyOn(mx, 'relations')
    .mockResolvedValue({ events: [], originalEvent: null, nextBatch: null, prevBatch: null });
  const root = new MatrixEvent({
    event_id: '$root',
    room_id: roomId,
    sender: userId,
    type: 'm.room.message',
    content: { msgtype: 'm.text', body: 'Thinking...' },
  });
  const options = {
    mx,
    room,
    overviewThreadRootIds: ['$root'],
    roomSurfaceEventEntries: [{ event: root }],
    roomThreadListThreads: [],
    beginRoomCacheWrite: () => vi.fn(),
    setOverviewRefreshCounter: vi.fn(),
  };
  const Harness = ({ enabled }: { enabled: boolean }) => {
    useCompactRootEditBackfillController({ ...options, enabled });
    return null;
  };
  act(() => {
    renderer = create(<Harness enabled />);
  });
  expect(relations).not.toHaveBeenCalled();
  frame(0);
  expect(relations).not.toHaveBeenCalled();
  act(() => renderer?.update(<Harness enabled={false} />));
  await vi.runOnlyPendingTimersAsync();
  expect(relations).not.toHaveBeenCalled();

  act(() => renderer?.update(<Harness enabled />));
  frame(0);
  await vi.runOnlyPendingTimersAsync();
  expect(relations).toHaveBeenCalledOnce();
  expect(relations).toHaveBeenCalledWith(
    roomId,
    '$root',
    'm.replace',
    'm.room.message',
    expect.anything()
  );
});
