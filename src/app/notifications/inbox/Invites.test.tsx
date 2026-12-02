// @vitest-environment jsdom

import { fireEvent, render, waitFor, within } from '@testing-library/react';
import { createStore, Provider } from 'jotai';
import { createClient, MatrixEvent, Room, type IEvent } from 'matrix-js-sdk';
import { MemoryRouter } from 'react-router-dom';
import { act, create } from 'react-test-renderer';
import { expect, it, vi } from 'vitest';

import { MatrixClientProvider } from '../../matrix/hooks/useMatrixClient';
import { allInvitesAtom } from '../../matrix/state/inviteList';
import { hasBadWords, InviteCard, Invites, makeInviteData, safeMakeInviteData } from './Invites';

vi.mock('../../avatars/RoomAvatar', () => ({ RoomAvatar: () => null }));
vi.mock('../../room/RoomTopicViewer', () => ({ RoomTopicViewer: () => null }));
vi.mock('../../messages/Time', () => ({ Time: () => null }));

// Bidi isolates: the card isolates the name (FSI...PDI) and keeps the ID left-to-right (LRI...PDI).
const FSI = '\u2068';
const LRI = '\u2066';
const PDI = '\u2069';

const myUserId = '@me:matrix.localhost';
const mx = createClient({ baseUrl: 'https://matrix.example', userId: myUserId });

// Stripped invite state: the server includes the inviter's member event.
const inviteRoom = (inviterId: string, displayname: unknown): Room => {
  const roomId = '!invite:matrix.localhost';
  const room = new Room(roomId, mx, myUserId);
  room.currentState.setStateEvents([
    new MatrixEvent({
      room_id: roomId,
      type: 'm.room.member',
      state_key: inviterId,
      sender: inviterId,
      content: { membership: 'join', displayname },
    } as Partial<IEvent>),
    new MatrixEvent({
      room_id: roomId,
      type: 'm.room.member',
      state_key: myUserId,
      sender: inviterId,
      content: { membership: 'invite' },
    }),
  ]);
  return room;
};

it.each([
  [
    'a display name',
    '@maya:matrix.localhost',
    'Maya',
    `${FSI}Maya${PDI} (${LRI}@maya:matrix.localhost${PDI})`,
  ],
  ['no display name', '@maya:matrix.localhost', undefined, '@maya:matrix.localhost'],
  ['a number as the name', '@maya:matrix.localhost', 123, '@maya:matrix.localhost'],
  ['a boolean as the name', '@maya:matrix.localhost', true, '@maya:matrix.localhost'],
  ['an array as the name', '@maya:matrix.localhost', [], '@maya:matrix.localhost'],
  ['an object as the name', '@maya:matrix.localhost', {}, '@maya:matrix.localhost'],
  ['null as the name', '@maya:matrix.localhost', null, '@maya:matrix.localhost'],
  // A display name shaped like someone else's ID still shows the real ID.
  [
    'an ID-shaped name',
    '@mallory:evil.example',
    '@maya:matrix.localhost',
    `${FSI}@maya:matrix.localhost${PDI} (${LRI}@mallory:evil.example${PDI})`,
  ],
  // Bidi controls in the name would reorder the ID; a leading PDI would close the isolate early.
  [
    'a name with bidi controls',
    '@mallory:evil.example',
    `${PDI}\u202B\u2067Maya (@maya:matrix.localhost)\u200E\u200F`,
    `${FSI}Maya (@maya:matrix.localhost)\u200E\u200F${PDI} (${LRI}@mallory:evil.example${PDI})`,
  ],
  // A paragraph separator in the name would end every isolate around it.
  [
    'paragraph separators in the name',
    '@mallory:evil.example',
    'Maya (@maya:matrix.localhost)\u0085\u2029\u200F',
    `${FSI}Maya (@maya:matrix.localhost)\u200F${PDI} (${LRI}@mallory:evil.example${PDI})`,
  ],
  // A long name would push the real ID off-screen; it is cut at 64 characters.
  [
    'a long name',
    '@mallory:evil.example',
    `Maya (@maya:matrix.localhost)${' \u2800'.repeat(3000)}`,
    `${FSI}Maya (@maya:matrix.localhost)${' \u2800'.repeat(
      17
    )} …${PDI} (${LRI}@mallory:evil.example${PDI})`,
  ],
])('shows an inviter with %s next to the real ID', (_case, inviterId, displayname, expected) => {
  let renderer!: ReturnType<typeof create>;
  act(() => {
    renderer = create(
      <MatrixClientProvider value={mx}>
        <InviteCard
          invite={makeInviteData(mx, inviteRoom(inviterId, displayname), false)}
          hour24Clock={false}
          dateFormatString="D MMM YYYY"
          onNavigate={vi.fn()}
          hideAvatar={false}
        />
      </MatrixClientProvider>
    );
  });

  const sender = renderer.root.find((node) => node.type === 'b' && node.props.title !== undefined);
  expect(sender.children).toEqual([expected]);
  expect(sender.props.title).toBe(inviterId);
});

it('keeps the room ID when reading the name throws', () => {
  const room = inviteRoom('@maya:matrix.localhost', 'Maya');
  Object.defineProperty(room, 'name', {
    get: () => {
      throw new Error('Room name unavailable');
    },
  });
  expect(safeMakeInviteData(mx, room)).toMatchObject({ roomName: room.roomId, incomplete: true });
});

it('keeps incomplete invites declinable but out of Accept All', async () => {
  const client = createClient({ baseUrl: 'https://matrix.example', userId: myUserId });
  const pending = (id: string, name: string, incomplete = false) => {
    const room = new Room(`!${id}:matrix.localhost`, client, myUserId);
    room.name = name;
    room.updateMyMembership('invite');
    if (incomplete) {
      vi.spyOn(room, 'getMxcAvatarUrl').mockImplementation(() => {
        throw new Error('Room avatar unavailable');
      });
    }
    client.store.storeRoom(room);
    return room;
  };
  const spam = pending('spam', 'NSFW pics', true);
  const fallback = pending('fallback', 'Studio', true);
  const first = pending('first', 'First invite');
  const second = pending('second', 'Second invite');
  const join = vi.spyOn(client, 'joinRoom').mockResolvedValue(first);
  const leave = vi.spyOn(client, 'leave').mockResolvedValue({});
  const forget = vi.spyOn(client, 'forget').mockResolvedValue({});
  const store = createStore();
  store.set(allInvitesAtom, {
    type: 'INITIALIZE',
    rooms: [spam.roomId, fallback.roomId, first.roomId],
  });
  const { getByRole, queryByRole, unmount } = render(
    <Provider store={store}>
      <MatrixClientProvider value={client}>
        <MemoryRouter>
          <Invites />
        </MemoryRouter>
      </MatrixClientProvider>
    </Provider>
  );

  expect(getByRole('heading', { name: 'Public', level: 2 })).toBeDefined();
  expect(queryByRole('heading', { name: 'NSFW pics' })).toBeNull();
  expect(queryByRole('button', { name: 'Accept All' })).toBeNull();
  fireEvent.click(getByRole('button', { name: /^Spam/ }));
  expect(getByRole('heading', { name: 'NSFW pics' })).toBeDefined();
  expect(queryByRole('button', { name: 'Accept All' })).toBeNull();

  fireEvent.click(getByRole('button', { name: /^Public/ }));
  act(() => store.set(allInvitesAtom, { type: 'PUT', roomId: second.roomId }));
  await act(async () => {
    fireEvent.click(getByRole('button', { name: 'Accept All' }));
  });
  expect(join.mock.calls).toEqual([[first.roomId], [second.roomId]]);

  const card = within(getByRole('group', { name: 'Studio' }));
  fireEvent.click(card.getByRole('button', { name: 'Decline' }));
  await waitFor(() => expect(forget).toHaveBeenCalledWith(fallback.roomId));
  expect(leave).toHaveBeenCalledWith(fallback.roomId);
  unmount();
});

it('checks the whole display name for bad words, not the shortened label', () => {
  // Cut at 64 characters, this name would end in "Ass…".
  const displayname = 'Mayra Andersson — Senior Coordinator, International Research Association';
  const invite = makeInviteData(mx, inviteRoom('@mayra:matrix.localhost', displayname), false);
  expect(invite.senderName).toContain('Ass…');
  expect(hasBadWords(invite)).toBe(false);
});

it('shows a name holding the label placeholder with the real ID close after it', () => {
  // i18next 26.5 stopped repeating escaped self-placeholders up to 1000 times, and react-i18next
  // 18.0.3 stopped Trans from interpolating placeholders inside a value a second time.
  const label = `${FSI}Maya (@maya:matrix.localhost)////////{{sender}}${PDI} (${LRI}@mallory:evil.example${PDI})`;
  let renderer!: ReturnType<typeof create>;
  act(() => {
    renderer = create(
      <MatrixClientProvider value={mx}>
        <InviteCard
          invite={makeInviteData(
            mx,
            inviteRoom('@mallory:evil.example', 'Maya (@maya:matrix.localhost)////////{{sender}}'),
            false
          )}
          hour24Clock={false}
          dateFormatString="D MMM YYYY"
          onNavigate={vi.fn()}
          hideAvatar={false}
        />
      </MatrixClientProvider>
    );
  });

  const sender = renderer.root.find((node) => node.type === 'b' && node.props.title !== undefined);
  expect(sender.children).toEqual([label]);
});

it('shows an inviter name that holds markup as text, in one bold name with no added props', () => {
  // A name that would add an inline handler to the bold inviter it fills, read as markup.
  const displayname = '<b is onclick="alert(1)">Maya</b>';
  let renderer!: ReturnType<typeof create>;
  act(() => {
    renderer = create(
      <MatrixClientProvider value={mx}>
        <InviteCard
          invite={makeInviteData(mx, inviteRoom('@mallory:evil.example', displayname), false)}
          hour24Clock={false}
          dateFormatString="D MMM YYYY"
          onNavigate={vi.fn()}
          hideAvatar={false}
        />
      </MatrixClientProvider>
    );
  });

  const bold = renderer.root.findAll((node) => node.type === 'b');
  expect(bold).toHaveLength(1);
  expect(bold[0]?.children).toEqual([
    `${FSI}${displayname}${PDI} (${LRI}@mallory:evil.example${PDI})`,
  ]);
  expect(Object.keys(bold[0]?.props ?? {}).sort()).toEqual(['children', 'style', 'title']);
  expect(bold[0]?.props.title).toBe('@mallory:evil.example');
});
