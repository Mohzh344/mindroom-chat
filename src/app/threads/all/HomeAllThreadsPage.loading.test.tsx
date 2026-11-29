// @vitest-environment jsdom
import { act, cleanup, render, screen } from '@testing-library/react';
import { createStore, Provider } from 'jotai';
import { createClient, KnownMembership, Room, SyncState, type IEvent } from 'matrix-js-sdk';
import { FeatureSupport, Thread } from 'matrix-js-sdk/lib/models/thread';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { ScreenSize, ScreenSizeProvider } from '../../lib/hooks/useScreenSize';
import { MatrixClientProvider } from '../../matrix/hooks/useMatrixClient';
import { allRoomsAtom } from '../../matrix/state/roomList';
import { CrossRoomThreadIndexFeature } from '../cross-room/CrossRoomThreadIndexFeature';
import { crossRoomThreadIndexAtom } from '../cross-room/crossRoomThreadIndex';
import { HomeAllThreadsPage } from './HomeAllThreadsPage';

vi.mock('./AllThreadsComposer', () => ({ AllThreadsComposer: () => null }));

const ROOM = '!workshop:example.org';
const READER = '@reader:example.org';
const WRITER = '@writer:example.org';
const TITLE = 'Workshop notes';
const listSupport = Thread.hasServerSideListSupport;
const threadSupport = Thread.hasServerSideSupport;

afterEach(() => {
  cleanup();
  Thread.hasServerSideListSupport = listSupport;
  Thread.hasServerSideSupport = threadSupport;
  vi.restoreAllMocks();
});

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

function renderHome(support: FeatureSupport) {
  Thread.hasServerSideSupport = FeatureSupport.Stable;
  Thread.hasServerSideListSupport = support;
  const suffix = support === FeatureSupport.None ? '/messages' : '/threads';
  let reply!: (response: Response) => void;
  const pending = new Promise<Response>((resolve) => {
    reply = resolve;
  });
  const listRequest = vi.fn(async () => (await pending).clone());
  const mx = createClient({
    baseUrl: 'https://example.org',
    userId: READER,
    accessToken: 'token',
    timelineSupport: true,
    fetchFn: async (input) => {
      const path = new URL(String(input)).pathname;
      if (path.endsWith('/filter')) return json({ filter_id: 'thread-roots' });
      if (path.endsWith(suffix)) return listRequest();
      throw new Error(`Unexpected request ${path}`);
    },
  });
  vi.spyOn(mx, 'supportsThreads').mockReturnValue(true);
  vi.spyOn(mx, 'getSyncState').mockReturnValue(SyncState.Syncing);
  const room = new Room(ROOM, mx, READER, { timelineSupport: true });
  room.setMaxListeners(0);
  room.updateMyMembership(KnownMembership.Join);
  mx.store.storeRoom(room);
  const store = createStore();
  store.set(allRoomsAtom, { type: 'INITIALIZE', rooms: [ROOM] });
  const welcomeMounted = vi.fn<(element: HTMLParagraphElement | null) => void>();
  render(
    <Provider store={store}>
      <MatrixClientProvider value={mx}>
        <MemoryRouter initialEntries={['/home/']}>
          <ScreenSizeProvider value={ScreenSize.Desktop}>
            <CrossRoomThreadIndexFeature />
            <HomeAllThreadsPage welcome={<p ref={welcomeMounted}>Welcome</p>} />
          </ScreenSizeProvider>
        </MemoryRouter>
      </MatrixClientProvider>
    </Provider>
  );
  const waitForListRequest = () =>
    act(async () => {
      await vi.waitFor(() => {
        expect(listRequest).toHaveBeenCalled();
        expect(store.get(crossRoomThreadIndexAtom).bootstrapped).toBe(true);
      });
    });
  return { room, waitForListRequest, welcomeMounted, reply };
}

it('waits for the SDK fallback list and shows its thread without mounting Welcome', async () => {
  const { room, waitForListRequest, welcomeMounted, reply } = renderHome(FeatureSupport.None);
  await waitForListRequest();
  expect(room.getLiveTimeline().getEvents()).toHaveLength(0);
  expect(screen.getByText('Loading threads...')).toBeTruthy();

  const now = Date.now();
  const root: IEvent = {
    event_id: '$workshop',
    room_id: ROOM,
    sender: WRITER,
    type: 'm.room.message',
    origin_server_ts: now - 1,
    content: { msgtype: 'm.text', body: TITLE },
    unsigned: {
      'm.relations': {
        'm.thread': {
          count: 1,
          current_user_participated: false,
          latest_event: {
            event_id: '$workshop-reply',
            room_id: ROOM,
            sender: WRITER,
            type: 'm.room.message',
            origin_server_ts: now,
            content: {
              msgtype: 'm.text',
              body: 'Bring a notebook',
              'm.relates_to': { rel_type: 'm.thread', event_id: '$workshop' },
            },
          },
        },
      },
    },
  };
  await act(async () => reply(json({ chunk: [root] })));

  expect(await screen.findByRole('button', { name: /Workshop notes/ })).toBeTruthy();
  expect(screen.getByText('All threads')).toBeTruthy();
  expect(screen.queryByText('Loading threads...')).toBeNull();
  expect(welcomeMounted).not.toHaveBeenCalled();
});

it('leaves loading when the server refuses the initial thread list', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  const { waitForListRequest, reply } = renderHome(FeatureSupport.Stable);
  await waitForListRequest();
  expect(screen.getByText('Loading threads...')).toBeTruthy();

  await act(async () => reply(json({ errcode: 'M_FORBIDDEN', error: 'Not allowed' }, 403)));

  expect(await screen.findByText('Welcome')).toBeTruthy();
  expect(screen.queryByText('Loading threads...')).toBeNull();
});
