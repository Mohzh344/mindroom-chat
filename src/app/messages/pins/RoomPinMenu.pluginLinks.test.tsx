// @vitest-environment jsdom
import type { ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { createClient, MatrixEvent, Room } from 'matrix-js-sdk';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import type { ClientPlugin } from '../../../client-sdk/core';
import { ClientConfigProvider } from '../../config/useClientConfig';
import { MatrixClientProvider } from '../../matrix/hooks/useMatrixClient';
import { getSettings, setSettings } from '../../preferences/settings';
import { MessageLinkCards } from '../../room/MessageLinkCards';
import { getHomeRoomPath } from '../../routes/pathUtils';
import { HOME_ROOM_PATH } from '../../routes/paths';
import { RoomPinMenu } from './RoomPinMenu';

// jsdom does not lay out the pop-out, so the focus trap cannot find a focusable element in it.
vi.mock('focus-trap-react', () => ({
  FocusTrap: ({ children }: { children: ReactNode }) => children,
}));
vi.mock('../../plugins/pluginEntries', () => ({
  pluginEntries: [
    {
      id: 'pull-request',
      version: '1.0.0',
      plugin: {
        messageLinks: [
          {
            match: (url) => url.protocol === 'https:' && url.hostname === 'github.com',
            Component: ({ href }) => <span>Pull request card for {href}</span>,
          },
        ],
      } satisfies ClientPlugin,
    },
  ],
}));

afterEach(() => {
  cleanup();
  localStorage.removeItem('settings');
  vi.restoreAllMocks();
});

it('opens a plugin card for a pinned plain-text link without a homeserver preview', async () => {
  const href = 'https://github.com/owner/repo/pull/7';
  const userId = '@reader:example.org';
  const mx = createClient({ baseUrl: 'https://example.org', userId });
  const getUrlPreview = vi.spyOn(mx, 'getUrlPreview').mockResolvedValue({
    'og:title': 'Preview',
    'og:type': 'website',
    'og:url': href,
  });
  const room = new Room('!room:example.org', mx, userId);
  const eventId = '$pin:example.org';
  await room.addLiveEvents(
    [
      new MatrixEvent({
        type: 'm.room.message',
        room_id: room.roomId,
        event_id: eventId,
        sender: '@alice:example.org',
        origin_server_ts: 42,
        content: { msgtype: 'm.text', body: `See ${href}` },
      }),
    ],
    { addToState: false }
  );
  room.currentState.setStateEvents([
    new MatrixEvent({
      event_id: '$pinned-events:example.org',
      room_id: room.roomId,
      type: 'm.room.pinned_events',
      state_key: '',
      content: { pinned: [eventId] },
    }),
  ]);
  setSettings({ ...getSettings(), urlPreview: true });
  const requestClose = vi.fn();

  render(
    <QueryClientProvider client={new QueryClient()}>
      <MatrixClientProvider value={mx}>
        <ClientConfigProvider value={{}}>
          <MemoryRouter initialEntries={[getHomeRoomPath(room.roomId)]}>
            <Routes>
              <Route
                path={HOME_ROOM_PATH}
                element={
                  <MessageLinkCards roomId={room.roomId}>
                    <RoomPinMenu room={room} requestClose={requestClose} />
                  </MessageLinkCards>
                }
              />
            </Routes>
          </MemoryRouter>
        </ClientConfigProvider>
      </MatrixClientProvider>
    </QueryClientProvider>
  );

  const link = screen.getByRole('link', { name: href });
  expect(getUrlPreview).not.toHaveBeenCalled();
  expect(fireEvent.click(link)).toBe(false);
  expect(await screen.findByText(`Pull request card for ${href}`)).toBeTruthy();
  expect(requestClose).not.toHaveBeenCalled();
});
