// @vitest-environment jsdom
import type { ReactNode } from 'react';
import { act, cleanup, render, renderHook, screen } from '@testing-library/react';
import i18next, { createInstance } from 'i18next';
import { Provider, createStore } from 'jotai';
import { createClient, MatrixEvent, Room, type IContent } from 'matrix-js-sdk';
import { I18nextProvider } from 'react-i18next';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import ar from '../i18n/locales/ar.json';
import de from '../i18n/locales/de.json';
import { tourAtom } from '../navigation/tourState';
import {
  buildCrossRoomThreadIndexEntry,
  crossRoomThreadIndexAtom,
  emptyCrossRoomThreadIndexSnapshot,
} from '../threads/cross-room/crossRoomThreadIndex';
import { CommandPaletteList } from './CommandPaletteList';
import { useCommandPaletteSource } from './commandPaletteItems';
import { commandPaletteSearchConfig, matchCommandPaletteSection } from './commandPaletteSearch';

const client = createClient({
  baseUrl: 'https://matrix.example.org',
  userId: '@alice:example.org',
});

// What the source reads from the server, the route and the screen; the tour actions use none of it.
vi.mock('../matrix/hooks/useMatrixClient', () => ({ useMatrixClient: () => client }));
vi.mock('../matrix/hooks/useMediaAuthentication', () => ({ useMediaAuthentication: () => false }));
vi.mock('../navigation/useRoomNavigate', () => ({
  useRoomNavigate: () => ({
    navigateRoom: vi.fn(),
    navigateSpace: vi.fn(),
    navigateRoomThread: vi.fn(),
  }),
}));
vi.mock('../threads/tags/useRoomThreadTags', () => ({
  useThreadResolution: () => ({ isResolved: false }),
  useToggleThreadResolution: () => ({ canToggle: false, setResolved: vi.fn() }),
}));
vi.mock('../theme/useTheme', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../theme/useTheme')>()),
  useTheme: () => ({ kind: 'light' }),
}));
vi.mock('./useCommandPaletteCommands', () => ({
  useCommandPaletteCommands: () => ({
    actions: [],
    commands: [],
    pages: {
      theme: { title: '', items: [] },
      'message-layout': { title: '', items: [] },
      language: { title: '', items: [] },
    },
  }),
}));
vi.mock('./useCommandPalettePeople', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./useCommandPalettePeople')>()),
  useStartDirectChat: () => vi.fn(),
}));

afterEach(cleanup);

const renderSource = (i18n = i18next, content?: IContent) => {
  const store = createStore();
  if (content) {
    const room = new Room('!studio:example.org', client, client.getSafeUserId());
    const root = new MatrixEvent({ event_id: '$root', type: 'm.room.message', content });
    const entry = buildCrossRoomThreadIndexEntry({
      room,
      threadRootId: '$root',
      threadRootEvent: root,
    })!;
    const snapshot = emptyCrossRoomThreadIndexSnapshot();
    snapshot.entries.set(entry.key, entry);
    store.set(crossRoomThreadIndexAtom, snapshot);
  }
  const wrapper = ({ children }: { children: ReactNode }) => (
    <Provider store={store}>
      <I18nextProvider i18n={i18n}>
        <MemoryRouter>{children}</MemoryRouter>
      </I18nextProvider>
    </Provider>
  );
  const { result } = renderHook(() => useCommandPaletteSource(), { wrapper });
  return { store, ...result.current };
};

describe('useCommandPaletteSource tour actions', () => {
  it.each([
    ['take-quick-tour', 'Take the quick tour', 'quick'],
    ['take-full-tour', 'Take the full tour', 'full'],
  ] as const)('lists %s as "%s", and choosing it opens the %s tour', (id, title, level) => {
    const { store, actions } = renderSource();
    const action = actions.find((item) => item.id === id);

    expect(action?.title).toBe(title);
    expect(store.get(tourAtom)).toBeUndefined();
    act(() => action?.onSelect?.());
    expect(store.get(tourAtom)).toEqual({ level });
  });
});

it('matches and marks the localized thread title in the palette', async () => {
  const i18n = createInstance();
  await i18n.init({ lng: 'de', resources: { de: { translation: de } } });
  const { threads: items } = renderSource(i18n, {
    msgtype: 'm.audio',
    body: 'recording.ogg',
    'org.matrix.msc3245.voice': {},
  });
  const title = 'Sprachnachricht';
  expect(
    matchCommandPaletteSection({ items, query: title, config: commandPaletteSearchConfig.threads })
  ).toMatchObject([{ item: { summaryText: title }, marks: { summaryText: [[0, title.length]] } }]);
});

it('keeps Arabic tool count isolates while revealing a control in thread prose', async () => {
  const i18n = createInstance();
  await i18n.init({ lng: 'ar', resources: { ar: { translation: ar } } });
  const { threads: items } = renderSource(i18n, {
    msgtype: 'm.text',
    body: '🔧 `lookup` [1]\n\nItem\u202e.txt',
  });
  render(
    <CommandPaletteList
      id="palette"
      label="Results"
      sections={[{ id: 'threads', title: 'Threads', items }]}
      onHighlight={vi.fn()}
      onSelect={vi.fn()}
    />
  );
  const count = new Intl.NumberFormat('ar').format(1);
  expect(screen.getByRole('option').textContent).toContain(`🔧 ⁨${count}⁩ أداة · Item<U+202E>.txt`);
});
