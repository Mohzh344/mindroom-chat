// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { createStore, Provider } from 'jotai';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  effectiveIgnoredThreadsAtom,
  ignoreThread,
  ignoredThreadsAccountAtom,
  pendingIgnoredThreadsAtom,
} from '../../preferences/roamingIgnoredThreads';
import { NoticeSlot } from '../../ui/noticeSlots';
import { ThreadIgnoreUndoNotice } from './ThreadIgnoreUndoNotice';
import { showThreadIgnoreUndo } from './threadIgnoreUndo';

const roomId = '!garden:example.org';
const rootId = '$seedlings';
const userId = '@gardener:example.org';

function setup(covered = false) {
  const store = createStore();
  store.set(ignoredThreadsAccountAtom, { userId, rooms: {} });
  store.set(pendingIgnoredThreadsAtom, { userId, deviceId: 'garden', edits: {} });
  ignoreThread(store, roomId, rootId, { ignored_at: 10, watermark_ts: 10 });

  render(
    <Provider store={store}>
      <NoticeSlot place="page" />
      {covered && (
        <section aria-label="Garden tools">
          <NoticeSlot place="sheet" />
        </section>
      )}
      <ThreadIgnoreUndoNotice />
    </Provider>
  );
  const ignored = () => Boolean(store.get(effectiveIgnoredThreadsAtom)[roomId]?.[rootId]);
  const show = () => act(() => showThreadIgnoreUndo(store, roomId, rootId));
  return { store, ignored, show };
}

const copy = 'Thread ignored — wakes on @mention or reply';
const undoButton = () => screen.getByRole('button', { name: 'Undo' });
const dismissButton = () => screen.getByRole('button', { name: 'Dismiss notice' });

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('ThreadIgnoreUndoNotice', () => {
  it('shows only after an explicit action, in the covering slot, and undoes the pending ignore', () => {
    const { store, ignored, show } = setup(true);
    expect(ignored()).toBe(true);
    expect(screen.queryByText(copy)).toBeNull();

    show();
    expect(screen.getByRole('region', { name: 'Garden tools' }).contains(undoButton())).toBe(true);
    fireEvent.click(undoButton());
    expect(ignored()).toBe(false);
    expect(store.get(pendingIgnoredThreadsAtom)?.edits).toEqual({});
    expect(screen.queryByText(copy)).toBeNull();
  });

  it('dismisses without undoing and pauses the six-second countdown on hover and keyboard focus', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const { ignored, show } = setup();
    show();
    fireEvent.click(dismissButton());
    expect(ignored()).toBe(true);
    expect(screen.queryByText(copy)).toBeNull();

    show();
    const toast = undoButton().closest<HTMLElement>('[data-thread-ignore-undo]')!;
    const advance = (ms: number) =>
      act(() => {
        vi.advanceTimersByTime(ms);
      });
    advance(4_000);
    fireEvent.pointerEnter(toast, { pointerType: 'mouse' });
    advance(6_000);
    expect(screen.getByText(copy)).toBeTruthy();

    act(() => undoButton().focus());
    fireEvent.pointerLeave(toast, { pointerType: 'mouse' });
    act(() => dismissButton().focus());
    advance(6_000);
    expect(screen.getByText(copy)).toBeTruthy();

    act(() => dismissButton().blur());
    advance(1_999);
    expect(screen.getByText(copy)).toBeTruthy();
    advance(1);
    expect(screen.queryByText(copy)).toBeNull();
    expect(ignored()).toBe(true);
  });
});
