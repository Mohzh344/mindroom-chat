// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { Provider, createStore } from 'jotai';
import type { MatrixClient } from 'matrix-js-sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MatrixClientProvider } from '../../matrix/hooks/useMatrixClient';
import { runShortcut } from '../../shortcuts/useShortcut';
import { DialogFrame, NOTICE_LEAVE_MS, NoticeSlot } from '../../ui/noticeSlots';
import { PageMain } from '../../ui/page/Page';
import { ThreadResolveUndoNotice } from './ThreadResolveUndoNotice';
import {
  BatchUndoError,
  clearThreadResolveUndo,
  threadResolveUndoStackAtom,
  type ThreadResolveUndoEntry,
} from './threadResolveUndo';
import { undoThreadResolve } from './useMutateThreadTags';

vi.mock('./useMutateThreadTags', () => ({ undoThreadResolve: vi.fn() }));

const mx = {} as MatrixClient;
const first = { roomId: '!studio', threadRootId: '$proof' };
const second = { roomId: '!studio', threadRootId: '$cover', title: 'Choose a cover illustration' };
const pill = () => document.querySelector<HTMLElement>('[data-thread-resolve-undo="true"]');
const undo = () => screen.getByRole('button', { name: 'Undo' });
const dismiss = () => screen.getByRole('button', { name: 'Dismiss notice' });
const track = () => pill()?.querySelector<HTMLElement>('div[aria-hidden="true"]');
const advance = (ms: number) =>
  act(() => {
    vi.advanceTimersByTime(ms);
  });

function setup() {
  const store = createStore();
  const tree = (composer = true, cover?: 'dialog' | 'drawer') => (
    <Provider store={store}>
      <section aria-label="Shell top">
        <NoticeSlot place="page" />
      </section>
      <PageMain>
        {composer && (
          <section aria-label="Conversation">
            <NoticeSlot place="composer" />
          </section>
        )}
      </PageMain>
      {cover === 'drawer' && (
        <section aria-label="Navigation drawer">
          <NoticeSlot place="drawer" />
        </section>
      )}
      {cover === 'dialog' && <DialogFrame aria-label="Resolve dialog" />}
      <MatrixClientProvider value={mx}>
        <ThreadResolveUndoNotice />
      </MatrixClientProvider>
    </Provider>
  );
  const { rerender } = render(tree());
  return {
    store,
    place: (composer: boolean, cover?: 'dialog' | 'drawer') => rerender(tree(composer, cover)),
    show: (...entries: ThreadResolveUndoEntry[]) =>
      act(() => store.set(threadResolveUndoStackAtom, entries)),
  };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  vi.mocked(undoThreadResolve).mockResolvedValue(undefined);
});
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('ThreadResolveUndoNotice', () => {
  it('moves between composer, dialog, drawer, and main without restarting the clock', () => {
    const { place, show, store } = setup();
    show(first);
    const inRegion = (name: string) => screen.getByRole('region', { name }).contains(pill());
    expect(inRegion('Conversation')).toBe(true);
    advance(3_000);
    fireEvent.pointerOver(pill()!);
    expect(track()?.style.animationPlayState).toBe('paused');
    advance(6_000);

    place(true, 'dialog');
    expect(screen.getByRole('dialog', { name: 'Resolve dialog' }).contains(pill())).toBe(true);
    expect(undo().hasAttribute('aria-keyshortcuts')).toBe(false);
    expect(undo().querySelector('kbd')).toBeNull();
    act(() => {
      expect(runShortcut('undoResolve', new KeyboardEvent('keydown'))).toBe(false);
    });
    expect(store.get(threadResolveUndoStackAtom)).toEqual([first]);
    expect(track()?.style.animationPlayState).toBe('running');
    place(true, 'drawer');
    expect(inRegion('Navigation drawer')).toBe(true);
    expect(undo().hasAttribute('aria-keyshortcuts')).toBe(true);
    expect(undo().querySelector('kbd')).not.toBeNull();
    expect(track()?.style.animationDelay).toBe('-3000ms');
    place(false);
    expect(pill()?.parentElement?.parentElement).toBe(screen.getByRole('main'));
    expect(inRegion('Shell top')).toBe(false);
    advance(2_999);
    expect(pill()?.hasAttribute('data-leaving')).toBe(false);
    advance(1);
    expect(pill()?.hasAttribute('data-leaving')).toBe(true);
  });

  it('resets on push and pop, with the latest resolve popped before undo is invoked', () => {
    const { show, store } = setup();
    expect(pill()).toBeNull();
    show(first);
    expect(screen.getByText('Thread resolved')).toBeTruthy();
    const firstTrack = track();
    advance(5_000);
    show(first, second);
    expect(screen.getByText(second.title)).toBeTruthy();
    expect(screen.getByText('+1')).toBeTruthy();
    const secondTrack = track();
    expect(secondTrack).not.toBe(firstTrack);
    expect(secondTrack?.style.animationDelay).toBe('0ms');
    advance(5_000);

    vi.mocked(undoThreadResolve).mockImplementationOnce(() => {
      expect(store.get(threadResolveUndoStackAtom)).toEqual([first]);
      return Promise.resolve();
    });
    const button = undo();
    // jsdom cannot distinguish pointer focus from keyboard focus.
    const matches = button.matches.bind(button);
    vi.spyOn(button, 'matches').mockImplementation(
      (selector) => selector !== ':focus-visible' && matches(selector)
    );
    fireEvent.pointerOver(button);
    act(() => button.focus());
    fireEvent.click(button);
    fireEvent.pointerOut(button);
    expect(undoThreadResolve).toHaveBeenNthCalledWith(1, mx, second);
    expect(screen.queryByText('+1')).toBeNull();
    expect(track()).not.toBe(secondTrack);
    expect(track()?.style.animationDelay).toBe('0ms');
    expect(track()?.style.animationPlayState).toBe('running');
    advance(5_999);

    act(() => {
      expect(runShortcut('undoResolve', new KeyboardEvent('keydown'))).toBe(true);
    });
    expect(undoThreadResolve).toHaveBeenNthCalledWith(2, mx, first);
    expect(store.get(threadResolveUndoStackAtom)).toEqual([]);
    expect(runShortcut('undoResolve', new KeyboardEvent('keydown'))).toBe(false);
    expect(pill()?.hasAttribute('data-leaving')).toBe(true);
    advance(NOTICE_LEAVE_MS - 1);
    expect(pill()).not.toBeNull();
    advance(1);
    expect(pill()).toBeNull();
  });

  it('shows the localized thread count and dispatches one Undo for the batch', () => {
    const { show, store } = setup();
    const { roomId, ...cover } = second;
    const batch = {
      roomId,
      threadRootId: cover.threadRootId,
      batch: [cover, { threadRootId: '$ink' }, { threadRootId: '$pen' }, { threadRootId: '$pad' }],
    };
    show(first, batch);

    expect(screen.getByText('Resolved 4 threads')).toBeTruthy();
    expect(screen.getByText('+1')).toBeTruthy();
    fireEvent.click(undo());

    expect(undoThreadResolve).toHaveBeenCalledExactlyOnceWith(mx, batch);
    expect(store.get(threadResolveUndoStackAtom)).toEqual([first]);
  });

  it.each([1, 2])('retries only the %i failed batch Undo items', async (count) => {
    const { show, store } = setup();
    const { roomId, ...cover } = second;
    const ink = { threadRootId: '$ink' };
    const pad = { threadRootId: '$pad' };
    const batch = { roomId, threadRootId: ink.threadRootId, batch: [ink, cover, pad] };
    const failedItems = count === 1 ? [cover] : [cover, pad];
    const retry =
      count === 1 ? second : { roomId, threadRootId: cover.threadRootId, batch: failedItems };
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.mocked(undoThreadResolve).mockRejectedValueOnce(
      new BatchUndoError(new Error('Reopen failed'), roomId, failedItems)
    );
    show(first, batch);

    await act(async () => fireEvent.click(undo()));

    expect(undoThreadResolve).toHaveBeenNthCalledWith(1, mx, batch);
    expect(store.get(threadResolveUndoStackAtom)).toStrictEqual([first, retry]);
    fireEvent.click(undo());
    expect(undoThreadResolve).toHaveBeenNthCalledWith(2, mx, retry);
    expect(store.get(threadResolveUndoStackAtom)).toEqual([first]);
  });

  it('does not restore failed batch Undo items after an account change', async () => {
    const { show, store } = setup();
    const { roomId, ...cover } = second;
    const batch = {
      roomId,
      threadRootId: cover.threadRootId,
      batch: [cover, { threadRootId: '$ink' }],
    };
    let fail!: (error: Error) => void;
    const pending = new Promise<void>((_, reject) => {
      fail = reject;
    });
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.mocked(undoThreadResolve).mockReturnValueOnce(pending);
    show(batch);
    fireEvent.click(undo());
    expect(store.get(threadResolveUndoStackAtom)).toEqual([]);

    act(() => clearThreadResolveUndo(store));
    show(first);
    await act(async () => fail(new BatchUndoError(new Error('Reopen failed'), roomId, [cover])));

    expect(store.get(threadResolveUndoStackAtom)).toEqual([first]);
  });

  it('pauses both countdowns on non-touch hover and keyboard focus and resumes the remaining time', () => {
    const { show, store } = setup();
    show(first);
    const card = pill()!;
    const enter = (pointerType: string) => {
      const event = new MouseEvent('pointerover', { bubbles: true });
      fireEvent(card, Object.assign(event, { pointerType }));
    };
    enter('touch');
    expect(track()?.style.animationPlayState).toBe('running');
    advance(4_000);
    enter('mouse');
    expect(track()?.style.animationPlayState).toBe('paused');
    advance(6_000);

    act(() => undo().focus());
    fireEvent.pointerOut(card);
    act(() => dismiss().focus());
    expect(track()?.style.animationPlayState).toBe('paused');
    advance(6_000);
    expect(store.get(threadResolveUndoStackAtom)).toEqual([first]);

    act(() => dismiss().blur());
    expect(track()?.style.animationPlayState).toBe('running');
    advance(1_999);
    expect(store.get(threadResolveUndoStackAtom)).toEqual([first]);
    advance(1);
    expect(store.get(threadResolveUndoStackAtom)).toEqual([]);
    expect(pill()?.hasAttribute('data-leaving')).toBe(true);
  });

  it('dismisses the whole stack without undoing, with a 180 ms exit', () => {
    const { show, store } = setup();
    show(first, second);
    fireEvent.click(dismiss());
    expect(undoThreadResolve).not.toHaveBeenCalled();
    expect(store.get(threadResolveUndoStackAtom)).toEqual([]);
    expect(pill()?.hasAttribute('data-leaving')).toBe(true);
    advance(NOTICE_LEAVE_MS);
    expect(pill()).toBeNull();
  });
});
