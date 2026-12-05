import React from 'react';
import { act, create } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Provider, createStore } from 'jotai';
import {
  noteThreadColumnKey,
  noteThreadViewKey,
  useRoomEscapeReadReceipts,
} from './useRoomEscapeReadReceipts';
import { phoneNavDrawerOpenAtom } from '../navigation/phoneNavDrawer';
import { shownConversationViewsAtom } from '../navigation/conversationView';
import {
  conversationBehindPanelAtom,
  conversationCoveredAtom,
  conversationUnderThreadAtom,
} from '../navigation/conversationCover';

const { markMainTimelineAsReadMock, markRoomAndThreadsAsReadMock, markThreadAsReadMock, state } =
  vi.hoisted(() => ({
    markMainTimelineAsReadMock: vi.fn(),
    markRoomAndThreadsAsReadMock: vi.fn(),
    markThreadAsReadMock: vi.fn(),
    state: {
      handler: undefined as ((evt: KeyboardEvent) => void) | undefined,
      mx: { userId: '@user:server' },
    },
  }));

vi.mock('../lib/hooks/useKeyDown', () => ({
  useKeyDown: (_target: Window, handler: (evt: KeyboardEvent) => void) => {
    state.handler = handler;
  },
}));

vi.mock('../matrix/hooks/useMatrixClient', () => ({
  useMatrixClient: () => state.mx,
}));

vi.mock('../notifications/readReceipts', () => ({
  markMainTimelineAsRead: markMainTimelineAsReadMock,
  markRoomAndThreadsAsRead: markRoomAndThreadsAsReadMock,
  markThreadAsRead: markThreadAsReadMock,
}));

const escapeKey = () => ({ key: 'Escape' }) as KeyboardEvent;

const Harness = ({
  hideActivity = false,
  threadId,
}: {
  hideActivity?: boolean;
  threadId?: string;
}) => {
  useRoomEscapeReadReceipts({
    hideActivity,
    roomId: '!room:server',
    threadId,
  });
  return null;
};

describe('useRoomEscapeReadReceipts', () => {
  beforeEach(() => {
    vi.stubGlobal('window', {});
    markMainTimelineAsReadMock.mockReset();
    markRoomAndThreadsAsReadMock.mockReset();
    markThreadAsReadMock.mockReset();
    state.handler = undefined;
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each([
    ["a phone's navigation drawer covers", phoneNavDrawerOpenAtom],
    ["a plugin's cover hides", conversationCoveredAtom],
    ['a side panel takes the place of', conversationBehindPanelAtom],
  ])('marks nothing read while %s the conversation', (_what, atom) => {
    // Its own store: other cases' harnesses stay mounted on the default one.
    const store = createStore();
    store.set(atom, true);
    let renderer!: ReturnType<typeof create>;
    act(() => {
      renderer = create(
        React.createElement(
          Provider,
          { store },
          React.createElement(Harness, { threadId: '$thread' })
        )
      );
    });
    act(() => {
      state.handler?.(escapeKey());
    });
    expect(markThreadAsReadMock).not.toHaveBeenCalled();
    expect(markMainTimelineAsReadMock).not.toHaveBeenCalled();
    act(() => renderer.unmount());
  });

  it.each([
    ["marks the thread read under a plugin's cover", [conversationCoveredAtom], true],
    [
      'marks the thread read under the column that fills the page',
      [conversationUnderThreadAtom],
      true,
    ],
    ["marks nothing read under a phone's navigation drawer", [phoneNavDrawerOpenAtom], false],
  ] as const)('while its column shows the thread, %s', (_what, hiding, marks) => {
    const store = createStore();
    hiding.forEach((atom) => store.set(atom, true));
    store.set(shownConversationViewsAtom, [
      { view: 'column', roomId: '!room:server', threadId: '$thread' },
    ]);
    let renderer!: ReturnType<typeof create>;
    act(() => {
      renderer = create(
        React.createElement(
          Provider,
          { store },
          React.createElement(Harness, { threadId: '$thread' })
        )
      );
    });
    act(() => {
      state.handler?.(escapeKey());
    });
    expect(markThreadAsReadMock).toHaveBeenCalledTimes(marks ? 1 : 0);
    expect(markMainTimelineAsReadMock).not.toHaveBeenCalled();
    act(() => renderer.unmount());
  });

  it("marks nothing read under a plugin's cover while another thread's view shows", () => {
    const store = createStore();
    store.set(conversationCoveredAtom, true);
    store.set(shownConversationViewsAtom, [
      { view: 'panel', roomId: '!room:server', threadId: '$other' },
    ]);
    let renderer!: ReturnType<typeof create>;
    act(() => {
      renderer = create(
        React.createElement(
          Provider,
          { store },
          React.createElement(Harness, { threadId: '$thread' })
        )
      );
    });
    act(() => {
      state.handler?.(escapeKey());
    });
    expect(markThreadAsReadMock).not.toHaveBeenCalled();
    act(() => renderer.unmount());
  });

  it.each([
    ['the room messages read with the focus outside the column', false],
    ['the thread read with the focus in its column', true],
  ])('beside the room messages, Escape marks %s', (_what, inColumn) => {
    const store = createStore();
    store.set(shownConversationViewsAtom, [
      { view: 'room-messages', roomId: '!room:server' },
      { view: 'column', roomId: '!room:server', threadId: '$thread' },
    ]);
    // The key was pressed in the column, which noted it as it passed, or outside it.
    const evt = escapeKey();
    if (inColumn) noteThreadColumnKey({ nativeEvent: evt } as React.KeyboardEvent);
    let renderer!: ReturnType<typeof create>;
    act(() => {
      renderer = create(
        React.createElement(
          Provider,
          { store },
          React.createElement(Harness, { threadId: '$thread' })
        )
      );
    });
    act(() => {
      state.handler?.(evt);
    });
    expect(markThreadAsReadMock).toHaveBeenCalledTimes(inColumn ? 1 : 0);
    expect(markMainTimelineAsReadMock).toHaveBeenCalledTimes(inColumn ? 0 : 1);
    act(() => renderer.unmount());
  });

  it('Escape noted in a second thread view marks that thread read', () => {
    const store = createStore();
    // The open thread fills the page; the second one shows in a side panel beside it.
    store.set(conversationUnderThreadAtom, true);
    store.set(shownConversationViewsAtom, [
      { view: 'column', roomId: '!room:server', threadId: '$a' },
      { view: 'panel', roomId: '!room:server', threadId: '$b' },
    ]);
    const evt = escapeKey();
    noteThreadViewKey({ nativeEvent: evt } as React.KeyboardEvent, '$b');
    let renderer!: ReturnType<typeof create>;
    act(() => {
      renderer = create(
        React.createElement(Provider, { store }, React.createElement(Harness, { threadId: '$a' }))
      );
    });
    act(() => {
      state.handler?.(evt);
    });
    expect(markThreadAsReadMock).toHaveBeenCalledTimes(1);
    expect(markThreadAsReadMock).toHaveBeenCalledWith(state.mx, '!room:server', '$b', false);
    expect(markMainTimelineAsReadMock).not.toHaveBeenCalled();
    act(() => renderer.unmount());
  });

  it.each([
    ['marks it read under a cover over the messages', [conversationCoveredAtom], true],
    ["marks nothing read under a phone's navigation drawer", [phoneNavDrawerOpenAtom], false],
  ] as const)(
    'Escape noted in a shown second thread with no open thread %s',
    (_what, hiding, marks) => {
      const store = createStore();
      hiding.forEach((atom) => store.set(atom, true));
      store.set(shownConversationViewsAtom, [
        { view: 'panel', roomId: '!room:server', threadId: '$b' },
      ]);
      const evt = escapeKey();
      noteThreadViewKey({ nativeEvent: evt } as React.KeyboardEvent, '$b');
      let renderer!: ReturnType<typeof create>;
      act(() => {
        renderer = create(React.createElement(Provider, { store }, React.createElement(Harness)));
      });
      act(() => {
        state.handler?.(evt);
      });
      expect(markThreadAsReadMock).toHaveBeenCalledTimes(marks ? 1 : 0);
      if (marks)
        expect(markThreadAsReadMock).toHaveBeenCalledWith(state.mx, '!room:server', '$b', false);
      expect(markMainTimelineAsReadMock).not.toHaveBeenCalled();
      act(() => renderer.unmount());
    }
  );

  it('marks only the main timeline read on Escape outside a thread, never the threads', () => {
    act(() => {
      create(React.createElement(Harness));
    });

    act(() => {
      state.handler?.(escapeKey());
    });

    expect(markMainTimelineAsReadMock).toHaveBeenCalledWith(state.mx, '!room:server', false);
    expect(markRoomAndThreadsAsReadMock).not.toHaveBeenCalled();
    expect(markThreadAsReadMock).not.toHaveBeenCalled();
  });

  it('marks only the active thread read on Escape inside a thread', () => {
    act(() => {
      create(React.createElement(Harness, { hideActivity: true, threadId: '$thread' }));
    });

    act(() => {
      state.handler?.(escapeKey());
    });

    expect(markThreadAsReadMock).toHaveBeenCalledWith(state.mx, '!room:server', '$thread', true);
    expect(markRoomAndThreadsAsReadMock).not.toHaveBeenCalled();
  });

  it('ignores non-Escape key events', () => {
    act(() => {
      create(React.createElement(Harness));
    });

    act(() => {
      state.handler?.({ key: 'a' } as KeyboardEvent);
    });

    expect(markRoomAndThreadsAsReadMock).not.toHaveBeenCalled();
    expect(markThreadAsReadMock).not.toHaveBeenCalled();
  });
});
