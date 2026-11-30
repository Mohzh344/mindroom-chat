// @vitest-environment jsdom
import { EventEmitter } from 'node:events';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { createStore, Provider, useAtom, useAtomValue } from 'jotai';
import type { MatrixClient, Room } from 'matrix-js-sdk';
import type { ComponentProps, ReactNode } from 'react';
import { Node } from 'slate';
import { afterEach, expect, it, vi } from 'vitest';
import {
  getSpaceThreadsDraftKey,
  keepStagedFileNames,
  readKeptFileNames,
  roomIdToMsgDraftAtomFamily,
  roomIdToUploadItemsAtomFamily,
  spaceThreadsDestinationAtomFamily,
  spaceThreadsHasDraftAtom,
} from '../../composer/roomInputDrafts';
import { ScreenSize, ScreenSizeProvider } from '../../lib/hooks/useScreenSize';
import { MatrixClientProvider } from '../../matrix/hooks/useMatrixClient';
import { AllThreadsComposer } from './AllThreadsComposer';
import { clearAllThreadsLastDestinationStore } from './allThreadsLastDestination';
import { ALL_THREADS_SCOPE, ALL_THREADS_SCOPE_KEY, type ThreadRoomItem } from './roomCatalog';
import { makeFakeRoom } from './test-utils/fakeRoom';

// jsdom doesn't lay out the room menu's focus targets.
vi.mock('focus-trap-react', () => ({
  FocusTrap: ({ children }: { children: ReactNode }) => children,
}));

vi.mock('../../matrix/hooks/useRoomThreadMode', () => ({
  useRoomThreadMode: (roomId: string) => (roomId === '!room-mode' ? 'room' : undefined),
}));

vi.mock('../../composer/RoomInput', () => ({
  RoomInput: ({
    roomId,
    stagedDraftKey,
    threadingEnabled,
    onRoomMessageSent,
  }: {
    roomId: string;
    stagedDraftKey: string;
    threadingEnabled: boolean;
    onRoomMessageSent: (eventId: string) => void;
  }) => {
    const [draft, setDraft] = useAtom(roomIdToMsgDraftAtomFamily(stagedDraftKey));
    return (
      <>
        <textarea
          aria-label="Draft"
          value={draft.map((node) => Node.string(node)).join('\n')}
          onChange={(event) =>
            setDraft([{ type: 'paragraph', children: [{ text: event.target.value }] }])
          }
        />
        <button
          type="button"
          data-threading-enabled={threadingEnabled}
          onClick={() => {
            setDraft([]);
            onRoomMessageSent('$sent:example.org');
          }}
        >
          Send to {roomId}
        </button>
      </>
    );
  },
}));

const ME = '@example:example.org';
const draftKey = getSpaceThreadsDraftKey(ME, ALL_THREADS_SCOPE_KEY);
const client = Object.assign(new EventEmitter(), {
  getSafeUserId: () => ME,
}) as unknown as MatrixClient;

const hasDraftAtom = spaceThreadsHasDraftAtom(draftKey);
function Composer(props: Omit<ComponentProps<typeof AllThreadsComposer>, 'draftKey' | 'hasDraft'>) {
  return (
    <AllThreadsComposer {...props} draftKey={draftKey} hasDraft={useAtomValue(hasDraftAtom)} />
  );
}

const makeDock = (store = createStore()) => {
  const onThreadCreated = vi.fn();
  const dock = (
    roomIds: string[],
    activeRoomIds = roomIds,
    roomOverride?: Room,
    agentFilter?: ComponentProps<typeof Composer>['agentFilter']
  ) => {
    const rooms = roomIds.map((roomId): ThreadRoomItem => ({
      room: roomOverride?.roomId === roomId ? roomOverride : ({ roomId } as Room),
      name: roomId,
      badgeLabel: roomId,
      kind: 'room',
      ancestorSpaceIds: [],
      accentColor: '#123456',
    }));
    return (
      <Provider store={store}>
        <MatrixClientProvider value={client}>
          <ScreenSizeProvider value={ScreenSize.Desktop}>
            <Composer
              scope={ALL_THREADS_SCOPE}
              roomsById={new Map(rooms.map((item) => [item.room.roomId, item]))}
              activeRoomIds={activeRoomIds}
              agentFilter={agentFilter}
              fileDropContainerRef={{ current: null }}
              onThreadCreated={onThreadCreated}
            />
          </ScreenSizeProvider>
        </MatrixClientProvider>
      </Provider>
    );
  };
  return { dock, onThreadCreated };
};

afterEach(() => {
  cleanup();
  clearAllThreadsLastDestinationStore(ME);
  localStorage.clear();
});

it('offers and sends only to surviving destinations after the chosen room is excluded', () => {
  const { dock, onThreadCreated } = makeDock();
  const rooms = ['!alpha', '!beta'];
  const view = render(dock(rooms));
  fireEvent.click(screen.getByRole('button', { name: '!beta' }));
  expect(screen.getByRole('button', { name: 'Send to !beta' })).toBeTruthy();
  view.rerender(dock(rooms, ['!alpha']));
  expect(screen.queryByRole('button', { name: /!beta/ })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Send to !alpha' }));
  expect(onThreadCreated).toHaveBeenCalledExactlyOnceWith('!alpha', '$sent:example.org');
  view.rerender(dock(rooms, []));
  expect(screen.queryByRole('button', { name: /^Send/ })).toBeNull();
  expect(screen.getByRole('status').textContent).toContain('No rooms in the current scope.');
});

it.each(['leaves the scope', 'loses send permissions'])(
  'keeps a draft blocked across reopening when its room %s until explicitly moved',
  (reason) => {
    const { dock, onThreadCreated } = makeDock();
    const survivingRooms = ['!gamma', '!beta'];
    const roomIds = ['!alpha', ...survivingRooms];
    const view = render(dock(roomIds));
    expect(screen.getByRole('button', { name: 'Send to !alpha' })).toBeTruthy();
    const draft = 'A note for the next planning session';
    fireEvent.change(screen.getByRole('textbox', { name: 'Draft' }), { target: { value: draft } });
    const readOnlyRoom = makeFakeRoom('!alpha', '!alpha', { canSend: false });
    const remainingRooms = reason === 'leaves the scope' ? survivingRooms : roomIds;
    view.rerender(dock(remainingRooms, remainingRooms, readOnlyRoom));
    expect(screen.queryByRole('button', { name: /^Send/ })).toBeNull();
    expect(onThreadCreated).not.toHaveBeenCalled();
    view.unmount();

    const reopened = makeDock();
    render(reopened.dock(remainingRooms, remainingRooms, readOnlyRoom));
    expect(screen.getByRole('status').textContent).toContain('Draft for !alpha');
    expect(screen.queryByRole('button', { name: /^Send/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Move draft to…' }));
    expect(screen.getAllByRole('menuitemradio').map((option) => option.textContent)).toEqual([
      '!beta',
      '!gamma',
    ]);
    fireEvent.click(screen.getByRole('menuitemradio', { name: '!beta' }));

    expect(reopened.onThreadCreated).not.toHaveBeenCalled();
    expect(screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Draft' }).value).toBe(draft);
    fireEvent.click(screen.getByRole('button', { name: 'Send to !beta' }));
    expect(reopened.onThreadCreated).toHaveBeenCalledExactlyOnceWith('!beta', '$sent:example.org');
  }
);

it('clears a parked draft even with no remaining rooms', () => {
  const store = createStore();
  const destination = spaceThreadsDestinationAtomFamily(draftKey);
  const draft = roomIdToMsgDraftAtomFamily(draftKey);
  const uploads = roomIdToUploadItemsAtomFamily(draftKey);
  const file = new File(['sample'], 'notes.txt');
  const item = {
    file,
    originalFile: file,
    encInfo: undefined,
    metadata: { markedAsSpoiler: false },
  };
  store.set(destination, '!alpha');
  store.set(draft, [{ type: 'paragraph', children: [{ text: 'Parked note' }] }]);
  store.set(uploads, { type: 'PUT', item });
  keepStagedFileNames(draftKey, [item], store);
  const { dock } = makeDock(store);
  render(dock([]));

  expect(screen.queryByRole('button', { name: 'Move draft to…' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Clear draft' }));

  expect(screen.queryByRole('button', { name: 'Clear draft' })).toBeNull();
  expect(store.get(uploads)).toEqual([]);
  expect(readKeptFileNames(draftKey)).toEqual([]);
  const reopened = createStore();
  expect(reopened.get(destination)).toBeUndefined();
  expect(reopened.get(draft)).toEqual([]);
});

it('disables threading for plain room-mode destinations', () => {
  const { dock } = makeDock();
  render(dock(['!thread-mode', '!room-mode']));
  expect(screen.getByRole('button', { name: 'Send to !room-mode' }).dataset.threadingEnabled).toBe(
    'false'
  );
  fireEvent.click(screen.getByRole('button', { name: '!thread-mode' }));
  expect(
    screen.getByRole('button', { name: 'Send to !thread-mode' }).dataset.threadingEnabled
  ).toBe('true');
});

const agentRoom = makeFakeRoom('!alpha', 'Alpha', { hasAgent: true });
const audienceRooms = ['!alpha', '!beta'];

it('remembers where a message was sent across reload, without overriding Agents only', () => {
  const store = createStore();
  const { dock, onThreadCreated } = makeDock(store);
  const view = render(dock(audienceRooms));
  fireEvent.click(screen.getByRole('button', { name: '!beta' }));
  fireEvent.click(screen.getByRole('button', { name: 'Send to !beta' }));
  expect(onThreadCreated).toHaveBeenCalledExactlyOnceWith('!beta', '$sent:example.org');
  expect(store.get(spaceThreadsDestinationAtomFamily(draftKey))).toBeUndefined();
  view.unmount();

  // Simulate the atom registry and Jotai store being recreated with only localStorage retained.
  const key = `allThreadsLastDestination:${ME}`;
  const saved = localStorage.getItem(key)!;
  clearAllThreadsLastDestinationStore(ME);
  localStorage.setItem(key, saved);
  const reopened = makeDock();
  const reload = render(reopened.dock(audienceRooms));
  expect(screen.getByRole('button', { name: 'Send to !beta' })).toBeTruthy();
  reload.rerender(reopened.dock(audienceRooms, audienceRooms, agentRoom, 'include'));
  expect(screen.getByRole('button', { name: 'Send to !alpha' })).toBeTruthy();
});

it('resets an unsent manual choice on audience changes only when the composer is empty', () => {
  const { dock } = makeDock();
  const view = render(dock(audienceRooms));
  const agentsOnly = () => dock(audienceRooms, audienceRooms, agentRoom, 'include');
  fireEvent.click(screen.getByRole('button', { name: '!beta' }));
  view.rerender(agentsOnly());
  expect(screen.getByRole('button', { name: 'Send to !alpha' })).toBeTruthy();

  view.rerender(dock(audienceRooms));
  fireEvent.click(screen.getByRole('button', { name: '!beta' }));
  const text = 'A note for Beta';
  fireEvent.change(screen.getByRole('textbox', { name: 'Draft' }), { target: { value: text } });
  view.rerender(agentsOnly());
  expect(screen.getByRole('button', { name: 'Send to !beta' })).toBeTruthy();
  expect(screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Draft' }).value).toBe(text);
});

it('keeps the selected human room pinned in Agents only when a send leaves a staged upload', () => {
  const store = createStore();
  const { dock, onThreadCreated } = makeDock(store);
  render(dock(audienceRooms, audienceRooms, agentRoom, 'include'));
  expect(screen.getByRole('button', { name: 'Send to !alpha' })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '!beta' }));

  const file = new File(['sample'], 'notes.txt');
  const uploads = roomIdToUploadItemsAtomFamily(draftKey);
  act(() =>
    store.set(uploads, {
      type: 'PUT',
      item: { file, originalFile: file, encInfo: undefined, metadata: { markedAsSpoiler: false } },
    })
  );
  const draft = screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Draft' });
  fireEvent.change(draft, { target: { value: 'A note for Beta' } });
  fireEvent.click(screen.getByRole('button', { name: 'Send to !beta' }));

  expect(onThreadCreated).toHaveBeenCalledExactlyOnceWith('!beta', '$sent:example.org');
  expect(draft.value).toBe('');
  expect(store.get(uploads)).toHaveLength(1);
  expect(store.get(spaceThreadsDestinationAtomFamily(draftKey))).toBe('!beta');
  expect(screen.getByRole('button', { name: 'Send to !beta' })).toBeTruthy();
});
