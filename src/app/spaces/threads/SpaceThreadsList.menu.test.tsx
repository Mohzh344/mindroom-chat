// @vitest-environment jsdom
import type { ComponentProps, ReactNode } from 'react';
import { act, cleanup, fireEvent, screen, within } from '@testing-library/react';
import type { FocusTrap } from 'focus-trap-react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { makeSpaceThreadEntry } from '../../threads/all/allThreads.test.shared';
import {
  makeFakeListClient,
  makeFakeListRoom,
} from '../../threads/all/test-utils/fakeListRoom';
import { renderAllThreadsList } from '../../threads/all/test-utils/renderAllThreadsList';

// Render PopOut content inline and bypass jsdom zero-layout visibility check on FocusTrap,
// keeping the real ThreadActionsMenu, PowerLevelsContextProvider, useThreadTags, and Escape handling.
vi.mock('folds', async (importOriginal) => ({
  ...(await importOriginal<typeof import('folds')>()),
  PopOut: ({ content }: { content: ReactNode }) => content,
}));

vi.mock('focus-trap-react', async (importOriginal) => {
  const { FocusTrap: RealTrap } = await importOriginal<{ FocusTrap: typeof FocusTrap }>();
  return {
    FocusTrap: ({ focusTrapOptions, ...props }: ComponentProps<typeof FocusTrap>) => (
      <RealTrap
        {...props}
        focusTrapOptions={{ ...focusTrapOptions, tabbableOptions: { displayCheck: 'none' } }}
      />
    ),
  };
});

const ROOM_MOD = '!eng:example.org';
const ROOM_READONLY = '!ann:example.org';

afterEach(() => {
  cleanup();
});

describe('AllThreadsList real ThreadActionsMenu integration', () => {
  it('opens the real ThreadActionsMenu with each card room power levels and restores focus on Escape', async () => {
    const rooms = [
      makeFakeListRoom(ROOM_MOD, 'Engineering', { knownRootIds: ['$mod-root'] }),
      makeFakeListRoom(ROOM_READONLY, 'Announcements', { userLevel: 0, knownRootIds: ['$ro-root'] }),
    ];

    const modEntry = makeSpaceThreadEntry({
      roomId: ROOM_MOD,
      roomName: 'Engineering',
      threadRootId: '$mod-root',
      summaryText: 'Deploy pipeline',
    });
    const roEntry = makeSpaceThreadEntry({
      roomId: ROOM_READONLY,
      roomName: 'Announcements',
      threadRootId: '$ro-root',
      summaryText: 'Release notes',
    });
    const { shellOf } = renderAllThreadsList({
      mx: makeFakeListClient(rooms),
      rooms,
      entries: [modEntry, roEntry],
      initialPath: '/!space:example.org/threads',
    });

    // 1. Moderator room card: real menu opens without PowerLevelsContext error and shows write actions.
    const modMore = shellOf(ROOM_MOD, '$mod-root').querySelector<HTMLButtonElement>(
      '[data-compact-thread-more]'
    )!;
    fireEvent.click(modMore);
    const modMenu = await screen.findByRole('menu', {}, { timeout: 4000 });
    expect(within(modMenu).getByRole('menuitem', { name: 'Open thread' })).toBeTruthy();
    expect(within(modMenu).getByRole('menuitem', { name: 'Resolve' })).toBeTruthy();
    expect(within(modMenu).getByRole('menuitem', { name: /Pin thread/i })).toBeTruthy();
    expect(within(modMenu).getByRole('menuitem', { name: /Edit tags/i })).toBeTruthy();
    expect(within(modMenu).getByRole('menuitem', { name: 'Copy thread link' })).toBeTruthy();

    const openItem = within(modMenu).getByRole('menuitem', { name: 'Open thread' });
    act(() => openItem.focus());
    await act(async () => {
      openItem.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
      );
      await Promise.resolve();
    });
    expect(screen.queryByRole('menu')).toBeNull();
    expect(document.activeElement).toBe(modMore);

    // 2. Read-only room card: real menu reflects that room's level-0 permissions (omits write items).
    const roMore = shellOf(ROOM_READONLY, '$ro-root').querySelector<HTMLButtonElement>(
      '[data-compact-thread-more]'
    )!;
    fireEvent.click(roMore);
    const roMenu = await screen.findByRole('menu');
    expect(within(roMenu).getByRole('menuitem', { name: 'Open thread' })).toBeTruthy();
    expect(within(roMenu).getByRole('menuitem', { name: 'Copy thread link' })).toBeTruthy();
    expect(within(roMenu).queryByRole('menuitem', { name: 'Resolve' })).toBeNull();
    expect(within(roMenu).queryByRole('menuitem', { name: /Pin thread/i })).toBeNull();
    expect(within(roMenu).queryByRole('menuitem', { name: /Edit tags/i })).toBeNull();

    const roOpenItem = within(roMenu).getByRole('menuitem', { name: 'Open thread' });
    act(() => roOpenItem.focus());
    await act(async () => {
      roOpenItem.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
      );
      await Promise.resolve();
    });
    expect(screen.queryByRole('menu')).toBeNull();
    expect(document.activeElement).toBe(roMore);
  });
});
