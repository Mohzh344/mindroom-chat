import React from 'react';
import { Provider, createStore } from 'jotai';
import { createClient, EventStatus, MatrixEvent, PendingEventOrdering, Room } from 'matrix-js-sdk';
import { act, create } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ROOM_THREAD_EXIT_TARGET_STATE_KEY,
  setRoomThreadExitTargetForHistoryState,
  withRoomThreadExitTargetState,
} from '../../routes/roomNavigateState';
import type { ScrollAnchorMemory } from '../../ui/scrollAnchorMemory';
import { RETURN_TO_ROOM_STATE } from '../../routes/historyStack';
import { importBeforeTests } from '../../../test/utils/importBeforeTests';

type MockThreadContextBannerProps = {
  onExitThread?: () => void;
  summaryInfo?: { summaryText?: string; generatedTs?: number; messageCount?: number };
};

type MockPageProps = React.ComponentProps<'div'>;

const {
  syncEngine,
  bumpRecentThreadMock,
  compactRoomTimelineState,
  edgeSwipeBackState,
  edgeSwipeForwardState,
  editorFocusMock,
  historyBackMock,
  historyForwardMock,
  historyGoMock,
  isIOSStandaloneWebAppMock,
  isNativeIOSMock,
  navigatePathMock,
  pageState,
  passthrough,
  permissionState,
  roomTimelineType,
  navigateRoomFocusEventMock,
  navigateRoomMock,
  navigateRoomThreadMock,
  threadContextBannerState,
  useKeyDownMock,
  useThreadRootEventMock,
} = vi.hoisted(() => ({
  syncEngine: { noteRoomFocused: vi.fn(), clearRoomFocus: vi.fn() },
  bumpRecentThreadMock: vi.fn(),
  compactRoomTimelineState: {
    enabled: false,
    onThreadClick: vi.fn(),
    threadRootIds: ['$thread'],
  },
  edgeSwipeBackState: {
    enabled: undefined as boolean | undefined,
    onBack: undefined as (() => void) | undefined,
  },
  edgeSwipeForwardState: {
    enabled: undefined as boolean | undefined,
    onForward: undefined as (() => void) | undefined,
  },
  editorFocusMock: vi.fn(),
  historyBackMock: vi.fn(),
  historyForwardMock: vi.fn(),
  historyGoMock: vi.fn(),
  isIOSStandaloneWebAppMock: vi.fn(() => false),
  isNativeIOSMock: vi.fn(() => false),
  navigatePathMock: vi.fn(),
  pageState: {
    props: undefined as MockPageProps | undefined,
  },
  passthrough: 'div',
  permissionState: { canMessage: true },
  roomTimelineType: 'room-timeline',
  navigateRoomFocusEventMock: vi.fn(),
  navigateRoomMock: vi.fn(),
  navigateRoomThreadMock: vi.fn(),
  threadContextBannerState: {
    props: undefined as MockThreadContextBannerProps | undefined,
  },
  useKeyDownMock: vi.fn(),
  useThreadRootEventMock: vi.fn((): string | undefined => undefined),
}));

const storageState = new Map<string, string>();

vi.stubGlobal('localStorage', {
  get length() {
    return storageState.size;
  },
  clear: () => {
    storageState.clear();
  },
  getItem: (key: string) => storageState.get(key) ?? null,
  key: (index: number) => Array.from(storageState.keys())[index] ?? null,
  setItem: (key: string, value: string) => {
    storageState.set(key, value);
  },
  removeItem: (key: string) => {
    storageState.delete(key);
  },
});
vi.stubGlobal('sessionStorage', {
  get length() {
    return storageState.size;
  },
  clear: () => {
    storageState.clear();
  },
  getItem: (key: string) => storageState.get(key) ?? null,
  key: (index: number) => Array.from(storageState.keys())[index] ?? null,
  setItem: (key: string, value: string) => {
    storageState.set(key, value);
  },
  removeItem: (key: string) => {
    storageState.delete(key);
  },
});
const historyStub = {
  back: historyBackMock,
  forward: historyForwardMock,
  go: historyGoMock,
  state: null as unknown,
};
vi.stubGlobal('window', {
  addEventListener: () => undefined,
  history: historyStub,
  localStorage,
  removeEventListener: () => undefined,
  sessionStorage,
  navigator: {
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)',
  },
});

vi.mock(
  '../../triggers/useRoomTriggers',
  () => import('../../triggers/useRoomTriggers.test.shared')
);
vi.mock('../../threads/useInitializeShownThread', () => ({
  useInitializeShownThread: () => undefined,
}));
vi.mock('../../event-store/engine/engineContext', () => ({ useSyncEngine: () => syncEngine }));

vi.mock('folds', async (importOriginal) => {
  const actual = await importOriginal<typeof import('folds')>();
  return {
    ...actual,
    Badge: passthrough,
    Box: passthrough,
    Chip: passthrough,
    Icon: passthrough,
    IconButton: passthrough,
    Icons: {
      ArrowLeft: 'ArrowLeft',
      Check: 'Check',
      CheckTwice: 'CheckTwice',
    },
    Spinner: passthrough,
    Text: passthrough,
    color: {
      ...actual.color,
      Critical: {
        ...actual.color.Critical,
        Main: '#c00',
      },
      Success: {
        ...actual.color.Success,
        Container: '#0a0',
        ContainerLine: '#070',
        OnContainer: '#fff',
      },
      SurfaceVariant: {
        ...actual.color.SurfaceVariant,
        Container: '#ddd',
        ContainerLine: '#bbb',
      },
    },
    config: {
      ...actual.config,
      borderWidth: {
        ...actual.config.borderWidth,
        B300: '1px',
      },
      space: {
        ...actual.config.space,
        S400: '16px',
      },
    },
  };
});

vi.mock('../../plugins/registry', () => ({ registeredPlugins: [] }));
// The Compact room's sections read the threads' signals, whose modules load the app's translations.
vi.mock('../../threads/overview/useCompactThreadSections', () => ({
  useCompactThreadSections: () => undefined,
}));

vi.mock('react-i18next', async () => {
  const { translateFromEn } = await import('../../../test/utils/i18n');
  return {
    useTranslation: () => ({ t: translateFromEn }),
  };
});

vi.mock('slate-react', () => ({
  ReactEditor: {
    focus: editorFocusMock,
  },
}));

vi.mock('../../matrix/hooks/useStateEvent', () => ({
  useStateEvent: () => undefined,
}));

vi.mock('../../matrix/hooks/usePowerLevels', () => {
  // The thread column's view reads the room's levels itself, the same ones every render.
  const levels = {};
  return {
    usePowerLevelsContext: () => ({}),
    usePowerLevels: () => levels,
    PowerLevelsContextProvider: ({ children }: { children: React.ReactNode }) => children,
  };
});

vi.mock('../../matrix/hooks/useMatrixClient', () => ({
  useMatrixClient: () => ({
    getRooms: () => [],
    getHomeserverUrl: () => 'https://mindroom.chat',
    getSafeUserId: () => '@alice:example.org',
    getRoom: () => null,
    on: () => undefined,
    removeListener: () => undefined,
  }),
}));

vi.mock('../../editor/Editor', () => ({
  useEditor: () => ({}),
}));

vi.mock('../../threads/overview/compactThreadCardViewModel', () => ({
  useCompactThreadCardViewModels: ({
    room,
    threadRootIds,
  }: {
    room: { roomId: string };
    threadRootIds: string[];
  }) =>
    threadRootIds.map((threadRootId) => ({
      id: { roomId: room.roomId, threadRootId },
      recentThreadSummaryText: `Summary for ${threadRootId}`,
    })),
}));

vi.mock('../../threads/overview/CompactThreadCard', () => ({
  CompactThreadCard: ({
    viewModel,
    onClick,
  }: {
    viewModel: { id: { threadRootId: string } };
    onClick: (threadRootId: string) => void;
  }) =>
    React.createElement(
      'button',
      {
        'data-thread-root-id': viewModel.id.threadRootId,
        onClick: () => onClick(viewModel.id.threadRootId),
        type: 'button',
      },
      viewModel.id.threadRootId
    ),
}));

vi.mock('../../threads/overview/CompactRoomView.css', () => ({
  CardAction: 'CardAction',
  CardQuickAction: 'CardQuickAction',
  CardMenuButton: 'CardMenuButton',
  CardShell: 'CardShell',
  CardMotion: 'CardMotion',
  Cards: 'Cards',
  ScrollExtentStrut: 'ScrollExtentStrut',
  EmptyState: 'EmptyState',
  Host: 'Host',
  View: 'View',
  ViewColumns: 'ViewColumns',
}));

vi.mock('../../threads/overview/CompactCardSwipe.css', () => ({
  IgnoreButton: 'IgnoreButton',
  ResolveButton: 'ResolveButton',
  SnoozeButton: 'SnoozeButton',
  SwipeAction: 'SwipeAction',
  SwipeList: 'SwipeList',
  SwipeTrack: 'SwipeTrack',
  SwipeTrackSettling: 'SwipeTrackSettling',
  SwipeTray: 'SwipeTray',
  TrayButton: 'TrayButton',
  TrayLabel: 'TrayLabel',
}));

vi.mock('../../timeline/RoomTimeline', async () => {
  const ReactModule = await import('react');
  const { CompactRoomView } = await import('../../threads/overview/CompactRoomView');

  type MockRoomTimelineProps = {
    compactRoomScrollStateRef: React.MutableRefObject<ScrollAnchorMemory>;
    room: { roomId: string };
    threadId?: string;
    threadHeader?: React.ReactNode;
  };

  return {
    RoomTimeline: ({ threadHeader, ...props }: MockRoomTimelineProps) =>
      ReactModule.createElement(
        roomTimelineType,
        props,
        threadHeader,
        compactRoomTimelineState.enabled && !props.threadId
          ? ReactModule.createElement(CompactRoomView, {
              compactRoomScrollStateRef: props.compactRoomScrollStateRef,
              onThreadClick: compactRoomTimelineState.onThreadClick,
              room: props.room as never,
              threadRecordMap: new Map(),
              threadRootIds: compactRoomTimelineState.threadRootIds,
            })
          : null
      ),
  };
});

vi.mock('../../timeline/typing/RoomViewTyping', () => ({
  RoomViewTyping: passthrough,
}));

vi.mock('../RoomTombstone', () => ({
  RoomTombstone: passthrough,
}));

vi.mock('../../composer/RoomInput', () => ({
  RoomInput: 'room-input',
}));

vi.mock('../../timeline/RoomViewFollowing', () => ({
  RoomViewFollowing: passthrough,
}));

vi.mock('../../ui/page/Page', () => ({
  Page: ({ ref, ...props }: MockPageProps & { ref?: React.Ref<HTMLDivElement> }) => {
    pageState.props = props;
    return React.createElement('div', { ...props, ref });
  },
}));

vi.mock('../RoomViewHeader', () => ({
  RoomViewHeader: passthrough,
}));

vi.mock('../../threads/ThreadContextBanner', () => ({
  ThreadContextBanner: (props: MockThreadContextBannerProps) => {
    threadContextBannerState.props = props;
    return React.createElement('div');
  },
}));

vi.mock('../../lib/hooks/useKeyDown', () => ({
  useKeyDown: useKeyDownMock,
}));

vi.mock('../../lib/dom', () => ({
  editableActiveElement: () => false,
}));

vi.mock('../../preferences/settings', () => ({
  settingsAtom: {},
}));

vi.mock('../../preferences/useSetting', () => ({
  useSetting: () => [false],
}));

vi.mock('../../matrix/hooks/useRoomPermissions', () => ({
  useRoomPermissions: () => ({
    event: () => permissionState.canMessage,
  }),
}));

vi.mock('../../matrix/hooks/useRoomCreators', () => ({
  useRoomCreators: () => [],
}));

vi.mock('../../navigation/useRoomNavigate', () => ({
  useRoomNavigate: () => ({
    navigatePath: navigatePathMock,
    navigateRoom: navigateRoomMock,
    navigateRoomFocusEvent: navigateRoomFocusEventMock,
    navigateRoomThread: navigateRoomThreadMock,
  }),
}));

vi.mock('../../native/nativeSso', () => ({
  isMobileTouchPlatform: () => false,
  isIOSStandaloneWebApp: isIOSStandaloneWebAppMock,
  isNativeIOS: isNativeIOSMock,
}));

vi.mock('../../navigation/useEdgeSwipeBack', () => ({
  useEdgeSwipeBack: vi.fn((onBack: () => void, enabled: boolean) => {
    edgeSwipeBackState.onBack = onBack;
    edgeSwipeBackState.enabled = enabled;
  }),
}));

vi.mock('../../navigation/useEdgeSwipeForward', () => ({
  useEdgeSwipeForward: vi.fn((onForward: () => void, enabled: boolean) => {
    edgeSwipeForwardState.onForward = onForward;
    edgeSwipeForwardState.enabled = enabled;
  }),
}));

vi.mock('../../threads/tags/useRoomThreadTags', () => ({
  useThreadResolution: () => ({ isResolved: false, isPending: false, tags: null }),
  useToggleThreadResolution: () => ({
    canToggle: false,
    setResolved: vi.fn(),
    updating: false,
    updatingThreadRootIds: new Set(),
    error: undefined,
  }),
}));
vi.mock('../../event-store/threads/useThreadPinning', () => ({
  useThreadPinning: () => ({
    pinnedEventIds: [],
    canPin: false,
    setPinned: vi.fn(),
    updating: false,
    error: undefined,
  }),
}));

vi.mock('../../threads/useThreadRootEvent', () => ({
  useThreadRootEvent: useThreadRootEventMock,
}));

vi.mock('../../event-store/threads/useRoomThreadSummaryState', () => ({
  useRoomThreadSummaryState: () => ({
    summaryMap: new Map(),
    storeThreadSummary: vi.fn(),
  }),
}));

vi.mock('../../event-store/threads/recentThreads', () => ({
  bumpRecentThread: bumpRecentThreadMock,
}));

const makeRoom = (roomId: string) => ({
  roomId,
  getThread: () => undefined,
  findEventById: () => undefined,
  getUnfilteredTimelineSet: () => ({ findEventById: () => undefined }),
  on: vi.fn(),
  removeListener: vi.fn(),
});
let roomIdSeed = 0;
const nextRoomId = (label: string) => `!${label}-${roomIdSeed++}:example.org`;

type ThreadStateHarnessProps = {
  eventId?: string;
  onState: (state: import('../useRoomViewThreadState').RoomViewThreadState) => void;
  room: ReturnType<typeof makeRoom>;
  threadId?: string;
};

const createThreadStateHarness =
  (useRoomViewThreadState: typeof import('../useRoomViewThreadState').useRoomViewThreadState) =>
  ({ eventId, onState, room, threadId }: ThreadStateHarnessProps) => {
    onState(useRoomViewThreadState({ eventId, room: room as never, threadId }));
    return null;
  };

const getTimeline = (renderer: ReturnType<typeof create>) =>
  renderer.root.findByType(roomTimelineType as never) as unknown as {
    props: {
      findEnabled: boolean;
      onAddTag: (tag: string) => void;
      onSearchQueryChange: (query: string) => void;
      onSortDirectionChange: () => void;
      onToggleThreadSortFreeze: () => void;
      onReset: () => void;
      compactRoomScrollStateRef: React.MutableRefObject<ScrollAnchorMemory>;
      threadId?: string;
      threadFilterState: {
        resolved: string;
        streaming: string;
        scheduled: string;
        unread: string;
        idle: string;
        sortBy: string;
        sortDirection: string;
        freeText: string;
        tags: Map<string, string>;
      };
      threadSortFreezeState: {
        controlSignature: string | null;
        orderedRootIds: string[];
      } | null;
    };
  };

// The compact overview measures its cards when it saves its position; these
// tests render none, so it saves the plain offset.
const createCompactScrollElement = () => ({
  scrollTop: 0,
  getBoundingClientRect: () => ({ top: 0, bottom: 0 }),
  querySelectorAll: () => [],
  addEventListener: () => {},
  removeEventListener: () => {},
});

importBeforeTests(() => import('../RoomView'));

/** The app's Back where it does not step back in history: the room, as a return to it. */
const RETURN = { replace: true, state: RETURN_TO_ROOM_STATE };

// Every test resets the module registry and imports RoomView again, which evaluates its whole
// module graph: well under a second, but over 5 s on a loaded machine, so each test gets 30 s.
describe('RoomView', { timeout: 30_000 }, () => {
  const originalResizeObserver = globalThis.ResizeObserver;
  beforeEach(() => {
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}

        disconnect() {}
      }
    );
    vi.useRealTimers();
    storageState.clear();
    syncEngine.noteRoomFocused.mockReset();
    syncEngine.clearRoomFocus.mockReset();
    bumpRecentThreadMock.mockReset();
    compactRoomTimelineState.enabled = false;
    compactRoomTimelineState.onThreadClick.mockReset();
    compactRoomTimelineState.threadRootIds = ['$thread'];
    edgeSwipeBackState.enabled = undefined;
    edgeSwipeBackState.onBack = undefined;
    edgeSwipeForwardState.enabled = undefined;
    edgeSwipeForwardState.onForward = undefined;
    editorFocusMock.mockReset();
    historyBackMock.mockReset();
    historyForwardMock.mockReset();
    historyGoMock.mockReset();
    isIOSStandaloneWebAppMock.mockReset();
    isIOSStandaloneWebAppMock.mockReturnValue(false);
    isNativeIOSMock.mockReset();
    isNativeIOSMock.mockReturnValue(false);
    navigatePathMock.mockReset();
    navigateRoomFocusEventMock.mockReset();
    navigateRoomMock.mockReset();
    navigateRoomThreadMock.mockReset();
    pageState.props = undefined;
    permissionState.canMessage = true;
    threadContextBannerState.props = undefined;
    useKeyDownMock.mockClear();
    useThreadRootEventMock.mockReset();
    useThreadRootEventMock.mockReturnValue(undefined);
    historyStub.state = null;
    vi.resetModules();
  });

  afterEach(() => {
    vi.stubGlobal('ResizeObserver', originalResizeObserver);
    vi.useRealTimers();
  });

  it.each(['conversationCoveredAtom', 'conversationBehindPanelAtom'] as const)(
    'disables room Find while %s is active',
    async (cover) => {
      const atoms = await import('../../navigation/conversationCover');
      const { RoomView } = await import('../RoomView');
      const store = createStore();
      const room = makeRoom(nextRoomId('covered-find'));
      let renderer!: ReturnType<typeof create>;
      await act(async () => {
        renderer = create(
          React.createElement(
            Provider,
            { store },
            React.createElement(RoomView, { room: room as never })
          )
        );
      });
      try {
        expect(getTimeline(renderer).props.findEnabled).toBe(true);
        act(() => store.set(atoms[cover], true));
        expect(getTimeline(renderer).props.findEnabled).toBe(false);
        act(() => store.set(atoms[cover], false));
        expect(getTimeline(renderer).props.findEnabled).toBe(true);
      } finally {
        act(() => renderer.unmount());
      }
    }
  );

  it('keeps the room download allowance and Cancel intact across thread navigation', async () => {
    const { createRoomOfflineController } = await import('../../event-store/engine/roomOffline');
    const { createBackfillScheduler } = await import('../../event-store/engine/backfillScheduler');
    const { resolvePrefetchConfig } = await import('../../event-store/engine/prefetchPolicy');
    const { RoomView } = await import('../RoomView');
    const room = makeRoom(nextRoomId('offline-focus'));
    const scheduler = createBackfillScheduler();
    const offline = createRoomOfflineController({
      mx: { getRoom: () => null } as never,
      sessionId: 'focus-test',
      scheduler,
      connection: {
        getSnapshot: () => ({ connected: true, unmetered: false }),
        subscribe: () => () => undefined,
      },
      getPrefetchConfig: () => resolvePrefetchConfig({}),
      onChanged: () => undefined,
    });
    syncEngine.noteRoomFocused.mockImplementation((id: string) => offline.focus(id));
    syncEngine.clearRoomFocus.mockImplementation((id: string) => offline.blur(id));
    offline.start();
    let renderer: ReturnType<typeof create> | undefined;
    try {
      await act(async () => {
        renderer = create(React.createElement(RoomView, { room: room as never }));
      });
      expect(offline.allowance(room.roomId)).toBe(200);
      offline.reservePage(room.roomId)!.settle(200);
      for (const threadId of ['$one', '$two', undefined]) {
        await act(async () => {
          renderer!.update(React.createElement(RoomView, { room: room as never, threadId }));
        });
        expect(offline.allowance(room.roomId)).toBe(0);
      }
      expect(syncEngine.clearRoomFocus).not.toHaveBeenCalled();
      offline.controller.cancel(room.roomId);
      await act(async () => {
        renderer!.update(
          React.createElement(RoomView, { room: room as never, threadId: '$three' })
        );
      });
      expect(offline.allowance(room.roomId)).toBe(0);
      await act(async () => {
        renderer!.unmount();
      });
      expect(syncEngine.clearRoomFocus).toHaveBeenCalledWith(room.roomId);
      await act(async () => {
        renderer = create(React.createElement(RoomView, { room: room as never }));
      });
      expect(offline.allowance(room.roomId)).toBe(0);
      offline.controller.download(room.roomId);
      expect(offline.allowance(room.roomId)).toBe(200);
    } finally {
      await act(async () => {
        renderer?.unmount();
      });
      offline.stop();
    }
  });

  it('persists the thread filter state across thread enter/exit', async () => {
    vi.useFakeTimers();
    const { RoomView } = await import('../RoomView');
    const room = makeRoom(nextRoomId('room-a'));
    let renderer: ReturnType<typeof create> | undefined;

    await act(async () => {
      renderer = create(React.createElement(RoomView, { room: room as never }));
    });

    // The retained DSL can still select resolved threads.
    await act(async () => {
      getTimeline(renderer!).props.onSearchQueryChange('');
      vi.advanceTimersByTime(300);
    });
    await act(async () => {
      getTimeline(renderer!).props.onSearchQueryChange('is:resolved');
      vi.advanceTimersByTime(300);
    });

    expect(getTimeline(renderer!).props.threadFilterState.resolved).toBe('include');

    // Enter thread — filter should persist
    await act(async () => {
      renderer?.update(React.createElement(RoomView, { room: room as never, threadId: '$thread' }));
    });

    // The thread fills the page; the room's timeline goes from under it.
    expect(renderer!.root.findAllByType(roomTimelineType as never)).toHaveLength(0);

    // Exit thread — filter should persist
    await act(async () => {
      renderer?.update(React.createElement(RoomView, { room: room as never }));
    });

    expect(getTimeline(renderer!).props.threadFilterState.resolved).toBe('include');
  });

  it('restores compact scroll after a card open and history-back thread exit', async () => {
    const { RoomView } = await import('../RoomView');
    const room = makeRoom(nextRoomId('room-a'));
    compactRoomTimelineState.enabled = true;
    compactRoomTimelineState.onThreadClick.mockImplementation((threadRootId: string) => {
      navigateRoomThreadMock(room.roomId, threadRootId);
    });
    let scrollElement = createCompactScrollElement();
    const createNodeMock = (element: React.ReactElement<any>) => {
      if (element.props['data-compact-room-view'] === 'true') return scrollElement;
      return null;
    };
    let renderer: ReturnType<typeof create> | undefined;

    await act(async () => {
      renderer = create(React.createElement(RoomView, { room: room as never }), {
        createNodeMock,
      });
    });

    scrollElement.scrollTop = 418;
    await act(async () => {
      renderer?.root.findByProps({ 'data-thread-root-id': '$thread' }).props.onClick();
    });

    expect(navigateRoomThreadMock).toHaveBeenCalledWith(room.roomId, '$thread');

    await act(async () => {
      renderer?.update(React.createElement(RoomView, { room: room as never, threadId: '$thread' }));
    });

    historyStub.state = {
      usr: {
        [ROOM_THREAD_EXIT_TARGET_STATE_KEY]: {
          exitPath: `/home/${encodeURIComponent(room.roomId)}`,
          roomId: room.roomId,
          threadId: '$thread',
          useHistoryBack: true,
        },
      },
    };

    await act(async () => {
      threadContextBannerState.props?.onExitThread?.();
    });

    expect(historyBackMock).toHaveBeenCalledOnce();

    scrollElement = createCompactScrollElement();
    await act(async () => {
      renderer?.update(React.createElement(RoomView, { room: room as never }));
    });

    expect(scrollElement.scrollTop).toBe(418);
  });

  it('restores compact scroll after a native-iOS replacement thread exit', async () => {
    isNativeIOSMock.mockReturnValue(true);
    compactRoomTimelineState.enabled = true;
    const { RoomView } = await import('../RoomView');
    const room = makeRoom(nextRoomId('room-a'));
    const exitPath = `/home/${encodeURIComponent(room.roomId)}`;
    let scrollElement = createCompactScrollElement();
    const createNodeMock = (element: React.ReactElement<any>) => {
      if (element.props['data-compact-room-view'] === 'true') return scrollElement;
      return null;
    };
    let renderer: ReturnType<typeof create> | undefined;

    await act(async () => {
      renderer = create(React.createElement(RoomView, { room: room as never }), {
        createNodeMock,
      });
    });

    scrollElement.scrollTop = 512;
    await act(async () => {
      renderer?.root.findByProps({ 'data-thread-root-id': '$thread' }).props.onClick();
      renderer?.update(React.createElement(RoomView, { room: room as never, threadId: '$thread' }));
    });

    historyStub.state = {
      usr: {
        [ROOM_THREAD_EXIT_TARGET_STATE_KEY]: {
          exitPath,
          roomId: room.roomId,
          threadId: '$thread',
          useHistoryBack: false,
        },
      },
    };

    await act(async () => {
      threadContextBannerState.props?.onExitThread?.();
    });

    expect(navigatePathMock).toHaveBeenCalledWith(exitPath, RETURN);

    scrollElement = createCompactScrollElement();
    await act(async () => {
      renderer?.update(React.createElement(RoomView, { room: room as never }));
    });

    expect(scrollElement.scrollTop).toBe(512);
  });

  it('does not restore one room compact scroll position into another room', async () => {
    compactRoomTimelineState.enabled = true;
    const { RoomView } = await import('../RoomView');
    const roomA = makeRoom(nextRoomId('room-a'));
    const roomB = makeRoom(nextRoomId('room-b'));
    let scrollElement = createCompactScrollElement();
    const createNodeMock = (element: React.ReactElement<any>) => {
      if (element.props['data-compact-room-view'] === 'true') return scrollElement;
      return null;
    };
    let renderer: ReturnType<typeof create> | undefined;

    await act(async () => {
      renderer = create(React.createElement(RoomView, { room: roomA as never }), {
        createNodeMock,
      });
    });

    scrollElement.scrollTop = 733;
    await act(async () => {
      renderer?.update(
        React.createElement(RoomView, { room: roomA as never, threadId: '$thread' })
      );
    });

    scrollElement = createCompactScrollElement();
    await act(async () => {
      renderer?.update(React.createElement(RoomView, { room: roomB as never }));
    });

    expect(scrollElement.scrollTop).toBe(0);
  });

  it('keeps thread filter state isolated per room when switching rooms', async () => {
    vi.useFakeTimers();
    const { RoomView } = await import('../RoomView');
    const roomA = makeRoom(nextRoomId('room-a'));
    const roomB = makeRoom(nextRoomId('room-b'));
    let renderer: ReturnType<typeof create> | undefined;

    await act(async () => {
      renderer = create(React.createElement(RoomView, { room: roomA as never }));
    });

    // Clear the room's filter through the retained search control.
    await act(async () => {
      getTimeline(renderer!).props.onSearchQueryChange('');
      vi.advanceTimersByTime(300);
    });

    expect(getTimeline(renderer!).props.threadFilterState.resolved).toBe('any');

    // Switch rooms; room B starts with its own default state.
    await act(async () => {
      renderer?.update(React.createElement(RoomView, { room: roomB as never }));
    });

    expect(getTimeline(renderer!).props.threadFilterState.resolved).toBe('exclude');

    // Give room B a different persisted value through the DSL.
    await act(async () => {
      getTimeline(renderer!).props.onSearchQueryChange('');
      vi.advanceTimersByTime(300);
    });

    await act(async () => {
      getTimeline(renderer!).props.onSearchQueryChange('is:resolved');
      vi.advanceTimersByTime(300);
    });

    expect(getTimeline(renderer!).props.threadFilterState.resolved).toBe('include');

    // Switch back; room A should keep its own persisted value.
    await act(async () => {
      renderer?.update(React.createElement(RoomView, { room: roomA as never }));
    });

    expect(getTimeline(renderer!).props.threadFilterState.resolved).toBe('any');

    // Room B should also keep its own persisted value when revisited.
    await act(async () => {
      renderer?.update(React.createElement(RoomView, { room: roomB as never }));
    });

    expect(getTimeline(renderer!).props.threadFilterState.resolved).toBe('include');
  });

  it('persists the freeze state across thread enter/exit in the same room', async () => {
    const { RoomView } = await import('../RoomView');
    const room = makeRoom(nextRoomId('room-a'));
    let renderer: ReturnType<typeof create> | undefined;

    await act(async () => {
      renderer = create(React.createElement(RoomView, { room: room as never }));
    });

    await act(async () => {
      getTimeline(renderer!).props.onToggleThreadSortFreeze();
    });

    expect(getTimeline(renderer!).props.threadSortFreezeState).not.toBeNull();

    await act(async () => {
      renderer?.update(React.createElement(RoomView, { room: room as never, threadId: '$thread' }));
    });

    expect(renderer!.root.findAllByType(roomTimelineType as never)).toHaveLength(0);

    await act(async () => {
      renderer?.update(React.createElement(RoomView, { room: room as never }));
    });

    expect(getTimeline(renderer!).props.threadSortFreezeState).not.toBeNull();
  });

  it('ignores agent statuses but retains sort freeze when the room becomes agentless', async () => {
    vi.useFakeTimers();
    const { RoomView } = await import('../RoomView');
    const { getRoomViewModeStorageKey } = await import('../../navigation/roomViewMode');
    const { createSessionId } = await import('../../matrix/session/sessions');
    const room = makeRoom(nextRoomId('room-a'));
    const sessionId = createSessionId('https://mindroom.chat', '@alice:example.org');
    // A stored Threads choice keeps the same view when the agent leaves.
    localStorage.setItem(
      getRoomViewModeStorageKey(sessionId, room.roomId),
      JSON.stringify('threaded')
    );
    let renderer: ReturnType<typeof create> | undefined;

    await act(async () => {
      renderer = create(
        React.createElement(RoomView, { room: room as never, hasMindroomAgents: true })
      );
    });

    // The retained DSL can still select working threads.
    await act(async () => {
      getTimeline(renderer!).props.onSortDirectionChange();
      getTimeline(renderer!).props.onSearchQueryChange('');
      vi.advanceTimersByTime(300);
    });
    await act(async () => {
      getTimeline(renderer!).props.onSearchQueryChange('is:streaming');
      vi.advanceTimersByTime(300);
      getTimeline(renderer!).props.onToggleThreadSortFreeze();
    });
    expect(getTimeline(renderer!).props.threadFilterState.streaming).toBe('include');
    expect(getTimeline(renderer!).props.threadSortFreezeState).not.toBeNull();

    await act(async () => {
      renderer?.update(
        React.createElement(RoomView, { room: room as never, hasMindroomAgents: false })
      );
    });
    expect(getTimeline(renderer!).props.threadFilterState.streaming).toBe('any');
    expect(getTimeline(renderer!).props.threadFilterState.sortBy).toBe('lastReply');
    expect(getTimeline(renderer!).props.threadSortFreezeState).not.toBeNull();

    await act(async () => {
      renderer?.update(
        React.createElement(RoomView, { room: room as never, hasMindroomAgents: true })
      );
    });
    expect(getTimeline(renderer!).props.threadFilterState.streaming).toBe('include');
    expect(getTimeline(renderer!).props.threadSortFreezeState).not.toBeNull();
  });

  it('preserves selected facets when searching in an agentless room', async () => {
    vi.useFakeTimers();
    const { RoomView } = await import('../RoomView');
    const room = makeRoom(nextRoomId('room-a'));
    let renderer: ReturnType<typeof create> | undefined;

    await act(async () => {
      renderer = create(
        React.createElement(RoomView, { room: room as never, hasMindroomAgents: true })
      );
    });

    // The retained DSL can still select resolved threads.
    await act(async () => {
      getTimeline(renderer!).props.onSearchQueryChange('');
      vi.advanceTimersByTime(300);
    });
    await act(async () => {
      getTimeline(renderer!).props.onSearchQueryChange('is:resolved');
      vi.advanceTimersByTime(300);
    });
    await act(async () => {
      getTimeline(renderer!).props.onAddTag('saved');
    });

    await act(async () => {
      renderer?.update(
        React.createElement(RoomView, { room: room as never, hasMindroomAgents: false })
      );
    });

    await act(async () => {
      getTimeline(renderer!).props.onSearchQueryChange('hello is:streaming tag:priority');
      await vi.advanceTimersByTimeAsync(300);
    });

    expect(getTimeline(renderer!).props.threadFilterState.freeText).toBe(
      'hello is:streaming tag:priority'
    );
    expect(getTimeline(renderer!).props.threadFilterState.resolved).toBe('include');
    expect(getTimeline(renderer!).props.threadFilterState.tags).toEqual(
      new Map([['saved', 'include']])
    );

    await act(async () => {
      renderer?.update(
        React.createElement(RoomView, { room: room as never, hasMindroomAgents: true })
      );
    });

    expect(getTimeline(renderer!).props.threadFilterState.freeText).toBe(
      'hello is:streaming tag:priority'
    );
    expect(getTimeline(renderer!).props.threadFilterState.resolved).toBe('include');
    expect(getTimeline(renderer!).props.threadFilterState.streaming).toBe('any');
    expect(getTimeline(renderer!).props.threadFilterState.tags).toEqual(
      new Map([['saved', 'include']])
    );
  });

  it('resets the freeze state when switching rooms', async () => {
    const { RoomView } = await import('../RoomView');
    const roomA = makeRoom(nextRoomId('room-a'));
    const roomB = makeRoom(nextRoomId('room-b'));
    let renderer: ReturnType<typeof create> | undefined;

    await act(async () => {
      renderer = create(React.createElement(RoomView, { room: roomA as never }));
    });

    await act(async () => {
      getTimeline(renderer!).props.onToggleThreadSortFreeze();
    });

    expect(getTimeline(renderer!).props.threadSortFreezeState).not.toBeNull();

    await act(async () => {
      renderer?.update(React.createElement(RoomView, { room: roomB as never }));
    });

    expect(getTimeline(renderer!).props.threadSortFreezeState).toBeNull();
  });

  it('clears the freeze state when sort cycles back to natural', async () => {
    const { RoomView } = await import('../RoomView');
    const room = makeRoom(nextRoomId('room-a'));
    let renderer: ReturnType<typeof create> | undefined;

    await act(async () => {
      renderer = create(React.createElement(RoomView, { room: room as never }));
    });

    await act(async () => {
      getTimeline(renderer!).props.onToggleThreadSortFreeze();
    });

    expect(getTimeline(renderer!).props.threadSortFreezeState).not.toBeNull();
    expect(getTimeline(renderer!).props.threadFilterState.sortBy).toBe('lastReply');

    await act(async () => {
      getTimeline(renderer!).props.onSortDirectionChange();
    });

    await act(async () => {
      getTimeline(renderer!).props.onSortDirectionChange();
    });

    expect(getTimeline(renderer!).props.threadFilterState.sortBy).toBe('natural');
    expect(getTimeline(renderer!).props.threadSortFreezeState).toBeNull();
  });

  it('resets all filters on onReset', async () => {
    vi.useFakeTimers();
    const { RoomView } = await import('../RoomView');
    const room = makeRoom(nextRoomId('room-a'));
    let renderer: ReturnType<typeof create> | undefined;

    await act(async () => {
      renderer = create(React.createElement(RoomView, { room: room as never }));
    });

    await act(async () => {
      getTimeline(renderer!).props.onSearchQueryChange('is:resolved is:streaming');
      vi.advanceTimersByTime(300);
    });

    expect(getTimeline(renderer!).props.threadFilterState.resolved).toBe('include');
    expect(getTimeline(renderer!).props.threadFilterState.streaming).toBe('include');

    await act(async () => {
      getTimeline(renderer!).props.onReset();
    });

    const state = getTimeline(renderer!).props.threadFilterState;
    expect(state.resolved).toBe('exclude');
    expect(state.streaming).toBe('any');
    expect(state.sortDirection).toBe('desc');
  });

  it('exits a thread with history back when it was opened from the room timeline', async () => {
    const room = makeRoom(nextRoomId('room-a'));
    historyStub.state = {
      usr: {
        [ROOM_THREAD_EXIT_TARGET_STATE_KEY]: {
          exitPath: `/home/${encodeURIComponent(room.roomId)}/`,
          roomId: room.roomId,
          threadId: '$thread',
        },
      },
    };

    const { RoomView } = await import('../RoomView');

    await act(async () => {
      create(React.createElement(RoomView, { room: room as never, threadId: '$thread' }));
    });

    expect(threadContextBannerState.props?.onExitThread).toBeTypeOf('function');

    await act(async () => {
      threadContextBannerState.props?.onExitThread?.();
    });

    expect(historyBackMock).toHaveBeenCalledOnce();
    expect(navigateRoomFocusEventMock).not.toHaveBeenCalled();
  });

  it("leaves a thread for its room when its exit target is another account's", async () => {
    // Another account opened the thread from the room, and a browser back step after the switch
    // returned to it: that account's way back is its own history, not this one's.
    const { createSessionId, putSession } = await import('../../matrix/session/sessions');
    putSession({
      baseUrl: 'https://mindroom.chat',
      userId: '@alice:example.org',
      deviceId: 'ALICE',
      accessToken: 'alice-token',
    });
    const room = makeRoom(nextRoomId('room-a'));
    const target = {
      roomId: room.roomId,
      threadId: '$thread',
      exitPath: `/home/${encodeURIComponent(room.roomId)}/`,
      useHistoryBack: true,
    };
    historyStub.state = {
      usr: {
        [ROOM_THREAD_EXIT_TARGET_STATE_KEY]: {
          ...target,
          sessionId: createSessionId('https://example.org', '@bob:example.org'),
        },
      },
    };
    const { RoomView } = await import('../RoomView');
    await act(async () => {
      create(React.createElement(RoomView, { room: room as never, threadId: '$thread' }));
    });

    await act(async () => {
      threadContextBannerState.props?.onExitThread?.();
    });

    expect(historyBackMock).not.toHaveBeenCalled();
    expect(navigatePathMock).not.toHaveBeenCalled();
    expect(navigateRoomFocusEventMock).toHaveBeenCalledWith(room.roomId, '$thread', {
      replace: true,
    });

    // The same target recorded by this account still leads back.
    navigateRoomFocusEventMock.mockClear();
    historyStub.state = {
      usr: {
        [ROOM_THREAD_EXIT_TARGET_STATE_KEY]: {
          ...target,
          sessionId: createSessionId('https://mindroom.chat', '@alice:example.org'),
        },
      },
    };
    await act(async () => {
      threadContextBannerState.props?.onExitThread?.();
    });
    expect(historyBackMock).toHaveBeenCalledOnce();
    expect(navigateRoomFocusEventMock).not.toHaveBeenCalled();
  });

  it('exits a thread with history back when the exit target is stored by history entry key', async () => {
    const room = makeRoom(nextRoomId('room-a'));
    historyStub.state = {
      key: `thread-entry-key:${room.roomId}`,
    };
    setRoomThreadExitTargetForHistoryState(window.history.state, {
      exitPath: `/home/${encodeURIComponent(room.roomId)}/`,
      roomId: room.roomId,
      threadId: '$thread',
    });

    const { RoomView } = await import('../RoomView');

    await act(async () => {
      create(React.createElement(RoomView, { room: room as never, threadId: '$thread' }));
    });

    expect(threadContextBannerState.props?.onExitThread).toBeTypeOf('function');

    await act(async () => {
      threadContextBannerState.props?.onExitThread?.();
    });

    expect(historyBackMock).toHaveBeenCalledOnce();
    expect(navigateRoomFocusEventMock).not.toHaveBeenCalled();
  });

  it('sets the last exited thread before taking the history back exit branch', async () => {
    const { lastExitedThreadAtom } = await import('../../threads/lastExitedThread');
    const { useRoomViewThreadState } = await import('../useRoomViewThreadState');
    const ThreadStateHarness = createThreadStateHarness(useRoomViewThreadState);
    const store = createStore();
    const room = makeRoom(nextRoomId('room-a'));
    let renderer: ReturnType<typeof create> | undefined;
    let threadState: import('../useRoomViewThreadState').RoomViewThreadState | undefined;
    historyStub.state = {
      key: `thread-entry-key:${room.roomId}`,
    };
    setRoomThreadExitTargetForHistoryState(window.history.state, {
      exitPath: `/home/${encodeURIComponent(room.roomId)}/`,
      roomId: room.roomId,
      threadId: '$thread',
      useHistoryBack: true,
    });

    await act(async () => {
      renderer = create(
        React.createElement(
          Provider,
          { store },
          React.createElement(ThreadStateHarness, {
            onState: (state) => {
              threadState = state;
            },
            room,
            threadId: '$thread',
          })
        )
      );
    });

    await act(async () => {
      threadState?.handleExitThread();
      renderer?.update(
        React.createElement(
          Provider,
          { store },
          React.createElement(ThreadStateHarness, {
            onState: (state) => {
              threadState = state;
            },
            room,
          })
        )
      );
    });

    expect(historyBackMock).toHaveBeenCalledOnce();
    expect(store.get(lastExitedThreadAtom)).toEqual({
      roomId: room.roomId,
      threadId: '$thread',
    });
  });

  it('exits a thread with replace navigation instead of history back in standalone iOS web apps', async () => {
    isIOSStandaloneWebAppMock.mockReturnValue(true);
    const room = makeRoom(nextRoomId('room-a'));
    historyStub.state = {
      key: `thread-entry-key:${room.roomId}`,
    };
    setRoomThreadExitTargetForHistoryState(window.history.state, {
      exitPath: `/home/${encodeURIComponent(room.roomId)}`,
      roomId: room.roomId,
      threadId: '$thread',
      useHistoryBack: true,
    });

    const { RoomView } = await import('../RoomView');

    await act(async () => {
      create(React.createElement(RoomView, { room: room as never, threadId: '$thread' }));
    });

    expect(threadContextBannerState.props?.onExitThread).toBeTypeOf('function');

    await act(async () => {
      threadContextBannerState.props?.onExitThread?.();
    });

    expect(historyBackMock).not.toHaveBeenCalled();
    expect(navigatePathMock).toHaveBeenCalledWith(
      `/home/${encodeURIComponent(room.roomId)}`,
      RETURN
    );
    expect(navigateRoomFocusEventMock).not.toHaveBeenCalled();
  });

  it('sets the last exited thread before taking the exit path replace branch', async () => {
    const { lastExitedThreadAtom } = await import('../../threads/lastExitedThread');
    const { useRoomViewThreadState } = await import('../useRoomViewThreadState');
    const ThreadStateHarness = createThreadStateHarness(useRoomViewThreadState);
    const store = createStore();
    const room = makeRoom(nextRoomId('room-a'));
    const exitPath = `/home/${encodeURIComponent(room.roomId)}`;
    let renderer: ReturnType<typeof create> | undefined;
    let threadState: import('../useRoomViewThreadState').RoomViewThreadState | undefined;
    historyStub.state = {
      key: `thread-entry-key:${room.roomId}`,
    };
    setRoomThreadExitTargetForHistoryState(window.history.state, {
      exitPath,
      roomId: room.roomId,
      threadId: '$thread',
      useHistoryBack: false,
    });

    await act(async () => {
      renderer = create(
        React.createElement(
          Provider,
          { store },
          React.createElement(ThreadStateHarness, {
            onState: (state) => {
              threadState = state;
            },
            room,
            threadId: '$thread',
          })
        )
      );
    });

    await act(async () => {
      threadState?.handleExitThread();
      renderer?.update(
        React.createElement(
          Provider,
          { store },
          React.createElement(ThreadStateHarness, {
            onState: (state) => {
              threadState = state;
            },
            room,
          })
        )
      );
    });

    expect(navigatePathMock).toHaveBeenCalledWith(exitPath, RETURN);
    expect(store.get(lastExitedThreadAtom)).toEqual({
      roomId: room.roomId,
      threadId: '$thread',
    });
  });

  it('exits a thread by navigating to the stored exit path on native iOS', async () => {
    isNativeIOSMock.mockReturnValue(true);
    const room = makeRoom(nextRoomId('room-a'));
    historyStub.state = {
      key: `thread-entry-key:${room.roomId}`,
    };
    setRoomThreadExitTargetForHistoryState(window.history.state, {
      exitPath: `/home/${encodeURIComponent(room.roomId)}`,
      roomId: room.roomId,
      threadId: '$thread',
      useHistoryBack: false,
    });

    const { RoomView } = await import('../RoomView');

    await act(async () => {
      create(React.createElement(RoomView, { room: room as never, threadId: '$thread' }));
    });

    expect(threadContextBannerState.props?.onExitThread).toBeTypeOf('function');

    await act(async () => {
      threadContextBannerState.props?.onExitThread?.();
    });

    expect(historyBackMock).not.toHaveBeenCalled();
    expect(navigatePathMock).toHaveBeenCalledWith(
      `/home/${encodeURIComponent(room.roomId)}`,
      RETURN
    );
    expect(navigateRoomFocusEventMock).not.toHaveBeenCalled();
  });

  it('falls back to the focused room event route for deep-linked threads', async () => {
    const { RoomView } = await import('../RoomView');
    const room = makeRoom(nextRoomId('room-a'));

    await act(async () => {
      create(React.createElement(RoomView, { room: room as never, threadId: '$thread' }));
    });

    expect(threadContextBannerState.props?.onExitThread).toBeTypeOf('function');

    await act(async () => {
      threadContextBannerState.props?.onExitThread?.();
    });

    expect(historyBackMock).not.toHaveBeenCalled();
    expect(navigateRoomFocusEventMock).toHaveBeenCalledWith(room.roomId, '$thread', {
      replace: true,
    });
  });

  it.each([
    ['Activity', '/activity/'],
    ['the search results', '/home/search/?term=crane'],
    ['another room', '/home/!other:example.org/'],
    ['another thread of the room', '?threadId=%24other'],
  ])('leaves a thread opened from %s for its room, not for that page', async (_from, path) => {
    const room = makeRoom(nextRoomId('room-a'));
    const exitPath = path.startsWith('?')
      ? `/home/${encodeURIComponent(room.roomId)}/${path}`
      : path;
    historyStub.state = {
      usr: {
        [ROOM_THREAD_EXIT_TARGET_STATE_KEY]: {
          exitPath,
          roomId: room.roomId,
          threadId: '$thread',
          useHistoryBack: true,
        },
      },
    };
    const { RoomView } = await import('../RoomView');
    await act(async () => {
      create(React.createElement(RoomView, { room: room as never, threadId: '$thread' }));
    });

    await act(async () => {
      threadContextBannerState.props?.onExitThread?.();
    });

    expect(historyBackMock).not.toHaveBeenCalled();
    expect(navigatePathMock).not.toHaveBeenCalled();
    expect(navigateRoomFocusEventMock).toHaveBeenCalledWith(room.roomId, '$thread', {
      replace: true,
    });
  });

  it('leaves a thread for its room on native iOS when it was opened from another page', async () => {
    isNativeIOSMock.mockReturnValue(true);
    const room = makeRoom(nextRoomId('room-a'));
    historyStub.state = {
      usr: {
        [ROOM_THREAD_EXIT_TARGET_STATE_KEY]: {
          exitPath: '/activity/',
          roomId: room.roomId,
          threadId: '$thread',
          useHistoryBack: false,
        },
      },
    };
    const { RoomView } = await import('../RoomView');
    await act(async () => {
      create(React.createElement(RoomView, { room: room as never, threadId: '$thread' }));
    });

    await act(async () => {
      threadContextBannerState.props?.onExitThread?.();
    });

    expect(navigatePathMock).not.toHaveBeenCalled();
    expect(navigateRoomFocusEventMock).toHaveBeenCalledWith(room.roomId, '$thread', {
      replace: true,
    });
  });

  it('returns to Space All threads via exitTarget after a reload', async () => {
    const room = makeRoom(nextRoomId('room-a'));
    historyStub.state = {
      usr: {
        [ROOM_THREAD_EXIT_TARGET_STATE_KEY]: {
          exitPath: '/%21space%3Aexample.org/threads/',
          roomId: room.roomId,
          threadId: '$thread',
          useHistoryBack: true,
          returnToOrigin: true,
        },
      },
    };
    const { RoomView } = await import('../RoomView');
    await act(async () => {
      create(React.createElement(RoomView, { room: room as never, threadId: '$thread' }));
    });
    await act(async () => {
      threadContextBannerState.props?.onExitThread?.();
    });

    expect(historyBackMock).toHaveBeenCalledOnce();
    expect(navigatePathMock).not.toHaveBeenCalled();
    expect(navigateRoomFocusEventMock).not.toHaveBeenCalled();
  });

  it('leaves for the room after a reload when Space All threads exitTarget lacks returnToOrigin', async () => {
    const room = makeRoom(nextRoomId('room-a'));
    historyStub.state = {
      usr: {
        [ROOM_THREAD_EXIT_TARGET_STATE_KEY]: {
          exitPath: '/%21space%3Aexample.org/threads/',
          roomId: room.roomId,
          threadId: '$thread',
          useHistoryBack: true,
        },
      },
    };
    const { RoomView } = await import('../RoomView');
    await act(async () => {
      create(React.createElement(RoomView, { room: room as never, threadId: '$thread' }));
    });
    await act(async () => {
      threadContextBannerState.props?.onExitThread?.();
    });

    expect(historyBackMock).not.toHaveBeenCalled();
    expect(navigatePathMock).not.toHaveBeenCalled();
    expect(navigateRoomFocusEventMock).toHaveBeenCalledWith(room.roomId, '$thread', {
      replace: true,
    });
  });

  it.each([
    ['native iOS', () => isNativeIOSMock.mockReturnValue(true), false],
    ['iOS standalone web apps', () => isIOSStandaloneWebAppMock.mockReturnValue(true), true],
  ])(
    'replaces with Space All threads without RETURN_TO_ROOM_STATE in %s',
    async (_platform, enablePlatform, useHistoryBack) => {
      enablePlatform();
      const room = makeRoom(nextRoomId('room-a'));
      const spaceThreadsPath = '/%23eng%3Aexample.org/threads/';
      historyStub.state = {
        usr: {
          [ROOM_THREAD_EXIT_TARGET_STATE_KEY]: {
            exitPath: spaceThreadsPath,
            roomId: room.roomId,
            threadId: '$thread',
            useHistoryBack,
            returnToOrigin: true,
          },
        },
      };
      const { RoomView } = await import('../RoomView');
      await act(async () => {
        create(React.createElement(RoomView, { room: room as never, threadId: '$thread' }));
      });
      await act(async () => {
        threadContextBannerState.props?.onExitThread?.();
      });

      expect(historyBackMock).not.toHaveBeenCalled();
      expect(navigatePathMock).toHaveBeenCalledWith(spaceThreadsPath, { replace: true });
      expect(navigateRoomFocusEventMock).not.toHaveBeenCalled();
    }
  );

  describe('with the pages the app has shown', () => {
    /** Shows `pages` one after another, as the app's router does, recording them as the app does. */
    const showPages = async (pages: Array<string | { path: string; state?: unknown }>) => {
      const { useHistoryStackRecorder } = await import('../../routes/historyStack');
      const { MemoryRouter, useNavigate } = await import('react-router-dom');
      let navigate: ReturnType<typeof useNavigate> | undefined;
      function Recorder() {
        useHistoryStackRecorder(undefined);
        navigate = useNavigate();
        return null;
      }
      const [first, ...rest] = pages;
      const firstEntry =
        typeof first === 'string'
          ? first
          : first
            ? { pathname: first.path, state: first.state }
            : '/home/';
      let recorder: ReturnType<typeof create> | undefined;
      await act(async () => {
        recorder = create(
          React.createElement(
            MemoryRouter,
            { initialEntries: [firstEntry] },
            React.createElement(Recorder)
          )
        );
      });
      for (const page of rest) {
        // eslint-disable-next-line no-await-in-loop
        await act(async () => {
          if (typeof page === 'string') void navigate?.(page);
          else void navigate?.(page.path, { state: page.state });
        });
      }
      return recorder;
    };

    const exitThread = async (room: ReturnType<typeof makeRoom>) => {
      const { RoomView } = await import('../RoomView');
      await act(async () => {
        create(React.createElement(RoomView, { room: room as never, threadId: '$thread' }));
      });
      await act(async () => {
        threadContextBannerState.props?.onExitThread?.();
      });
    };

    it("steps back past the thread's own pages to the room it was opened from", async () => {
      const room = makeRoom(nextRoomId('room-a'));
      const roomPath = `/home/${encodeURIComponent(room.roomId)}/`;
      const recorder = await showPages([
        roomPath,
        `${roomPath}?threadId=%24thread`,
        `${roomPath}%24reply?threadId=%24thread`,
      ]);

      await exitThread(room);

      expect(historyGoMock).toHaveBeenCalledWith(-2);
      expect(historyBackMock).not.toHaveBeenCalled();
      expect(navigateRoomFocusEventMock).not.toHaveBeenCalled();
      recorder?.unmount();
    });

    it('leaves for the room when the page before was another, whatever the exit target says', async () => {
      const room = makeRoom(nextRoomId('room-a'));
      const roomPath = `/home/${encodeURIComponent(room.roomId)}/`;
      const recorder = await showPages(['/activity/', `${roomPath}?threadId=%24thread`]);
      historyStub.state = {
        usr: {
          [ROOM_THREAD_EXIT_TARGET_STATE_KEY]: {
            exitPath: roomPath,
            roomId: room.roomId,
            threadId: '$thread',
            useHistoryBack: true,
          },
        },
      };

      await exitThread(room);

      expect(historyGoMock).not.toHaveBeenCalled();
      expect(historyBackMock).not.toHaveBeenCalled();
      expect(navigateRoomFocusEventMock).toHaveBeenCalledWith(room.roomId, '$thread', {
        replace: true,
      });
      recorder?.unmount();
    });

    it('steps back to Space All threads when the thread was opened from there', async () => {
      const room = makeRoom(nextRoomId('room-a'));
      const spaceThreadsPath = '/%21space%3Aexample.org/threads/';
      const roomPath = `/%21space%3Aexample.org/${encodeURIComponent(room.roomId)}/`;
      const recorder = await showPages([
        spaceThreadsPath,
        {
          path: `${roomPath}?threadId=%24thread`,
          state: withRoomThreadExitTargetState(undefined, {
            exitPath: spaceThreadsPath,
            roomId: room.roomId,
            threadId: '$thread',
            useHistoryBack: true,
            returnToOrigin: true,
          }),
        },
      ]);

      await exitThread(room);

      expect(historyBackMock).toHaveBeenCalledOnce();
      expect(historyGoMock).not.toHaveBeenCalled();
      expect(navigatePathMock).not.toHaveBeenCalled();
      expect(navigateRoomFocusEventMock).not.toHaveBeenCalled();
      recorder?.unmount();
    });

    it('steps back past thread reply entries to Space All threads', async () => {
      const room = makeRoom(nextRoomId('room-a'));
      const spaceThreadsPath = '/%21space%3Aexample.org/threads/';
      const roomPath = `/%21space%3Aexample.org/${encodeURIComponent(room.roomId)}/`;
      const recorder = await showPages([
        spaceThreadsPath,
        {
          path: `${roomPath}?threadId=%24thread`,
          state: withRoomThreadExitTargetState(undefined, {
            exitPath: spaceThreadsPath,
            roomId: room.roomId,
            threadId: '$thread',
            useHistoryBack: true,
            returnToOrigin: true,
          }),
        },
        `${roomPath}%24reply?threadId=%24thread`,
      ]);

      await exitThread(room);

      expect(historyGoMock).toHaveBeenCalledWith(-2);
      expect(historyBackMock).not.toHaveBeenCalled();
      expect(navigateRoomFocusEventMock).not.toHaveBeenCalled();
      recorder?.unmount();
    });

    it('leaves for the room when a thread is opened over Space All threads without returnToOrigin (e.g. Activity bell or Command Palette)', async () => {
      const room = makeRoom(nextRoomId('room-a'));
      const spaceThreadsPath = '/%21space%3Aexample.org/threads/';
      const roomPath = `/home/${encodeURIComponent(room.roomId)}/`;
      const recorder = await showPages([
        spaceThreadsPath,
        {
          path: `${roomPath}?threadId=%24thread`,
          state: withRoomThreadExitTargetState(undefined, {
            exitPath: spaceThreadsPath,
            roomId: room.roomId,
            threadId: '$thread',
            useHistoryBack: true,
          }),
        },
      ]);

      await exitThread(room);

      expect(historyGoMock).not.toHaveBeenCalled();
      expect(historyBackMock).not.toHaveBeenCalled();
      expect(navigatePathMock).not.toHaveBeenCalled();
      expect(navigateRoomFocusEventMock).toHaveBeenCalledWith(room.roomId, '$thread', {
        replace: true,
      });
      recorder?.unmount();
    });
  });

  it('F1: preserves the last exited thread across same-instance exit rerender and reopens it on swipe-forward', async () => {
    const { lastExitedThreadAtom } = await import('../../threads/lastExitedThread');
    const { useRoomViewThreadState } = await import('../useRoomViewThreadState');
    const ThreadStateHarness = createThreadStateHarness(useRoomViewThreadState);
    const store = createStore();
    const room = makeRoom(nextRoomId('room-a'));
    let renderer: ReturnType<typeof create> | undefined;
    let threadState: import('../useRoomViewThreadState').RoomViewThreadState | undefined;

    await act(async () => {
      renderer = create(
        React.createElement(
          Provider,
          { store },
          React.createElement(ThreadStateHarness, {
            onState: (state) => {
              threadState = state;
            },
            room,
            threadId: '$thread',
          })
        )
      );
    });

    expect(threadState?.handleExitThread).toBeTypeOf('function');

    await act(async () => {
      threadState?.handleExitThread();
      renderer?.update(
        React.createElement(
          Provider,
          { store },
          React.createElement(ThreadStateHarness, {
            onState: (state) => {
              threadState = state;
            },
            room,
          })
        )
      );
    });

    expect(navigateRoomFocusEventMock).toHaveBeenCalledWith(room.roomId, '$thread', {
      replace: true,
    });
    expect(store.get(lastExitedThreadAtom)).toEqual({
      roomId: room.roomId,
      threadId: '$thread',
    });
    expect(edgeSwipeForwardState.enabled).toBe(true);
    expect(edgeSwipeForwardState.onForward).toBeTypeOf('function');

    await act(async () => {
      edgeSwipeForwardState.onForward?.();
    });

    expect(store.get(lastExitedThreadAtom)).toBeNull();
    expect(navigateRoomThreadMock).toHaveBeenCalledWith(room.roomId, '$thread');
    expect(historyForwardMock).not.toHaveBeenCalled();
  });

  it('seeds thread exit history before clearing swipe-forward state', async () => {
    const { lastExitedThreadAtom } = await import('../../threads/lastExitedThread');
    const { useRoomViewThreadState } = await import('../useRoomViewThreadState');
    const ThreadStateHarness = createThreadStateHarness(useRoomViewThreadState);
    const store = createStore();
    const room = makeRoom(nextRoomId('room-a'));
    let renderer: ReturnType<typeof create> | undefined;
    let threadState: import('../useRoomViewThreadState').RoomViewThreadState | undefined;

    store.set(lastExitedThreadAtom, {
      roomId: room.roomId,
      threadId: '$thread',
    });
    navigateRoomThreadMock.mockImplementation((navigatedRoomId, navigatedThreadId) => {
      if (store.get(lastExitedThreadAtom)?.threadId !== navigatedThreadId) return;

      historyStub.state = {
        usr: {
          [ROOM_THREAD_EXIT_TARGET_STATE_KEY]: {
            exitPath: `/home/${encodeURIComponent(navigatedRoomId)}/`,
            roomId: navigatedRoomId,
            threadId: navigatedThreadId,
          },
        },
      };
    });

    await act(async () => {
      renderer = create(
        React.createElement(
          Provider,
          { store },
          React.createElement(ThreadStateHarness, {
            onState: (state) => {
              threadState = state;
            },
            room,
          })
        )
      );
    });

    expect(edgeSwipeForwardState.enabled).toBe(true);

    await act(async () => {
      edgeSwipeForwardState.onForward?.();
      renderer?.update(
        React.createElement(
          Provider,
          { store },
          React.createElement(ThreadStateHarness, {
            onState: (state) => {
              threadState = state;
            },
            room,
            threadId: '$thread',
          })
        )
      );
    });

    expect(threadState?.effectiveThreadId).toBe('$thread');
    expect(store.get(lastExitedThreadAtom)).toBeNull();
    expect(edgeSwipeBackState.enabled).toBe(true);

    await act(async () => {
      edgeSwipeBackState.onBack?.();
    });

    expect(historyBackMock).toHaveBeenCalledOnce();
    expect(navigateRoomFocusEventMock).not.toHaveBeenCalled();
  });

  it('clears the last exited thread when a thread is mounted', async () => {
    const { lastExitedThreadAtom } = await import('../../threads/lastExitedThread');
    const { useRoomViewThreadState } = await import('../useRoomViewThreadState');
    const ThreadStateHarness = createThreadStateHarness(useRoomViewThreadState);
    const store = createStore();
    const room = makeRoom(nextRoomId('room-a'));
    store.set(lastExitedThreadAtom, {
      roomId: room.roomId,
      threadId: '$previous',
    });

    await act(async () => {
      create(
        React.createElement(
          Provider,
          { store },
          React.createElement(ThreadStateHarness, {
            onState: () => undefined,
            room,
            threadId: '$current',
          })
        )
      );
    });

    expect(store.get(lastExitedThreadAtom)).toBeNull();
  });

  it('clears the last exited thread when switching rooms', async () => {
    const { lastExitedThreadAtom } = await import('../../threads/lastExitedThread');
    const { useRoomViewThreadState } = await import('../useRoomViewThreadState');
    const ThreadStateHarness = createThreadStateHarness(useRoomViewThreadState);
    const store = createStore();
    const room = makeRoom(nextRoomId('room-a'));
    store.set(lastExitedThreadAtom, {
      roomId: '!other:example.org',
      threadId: '$previous',
    });

    await act(async () => {
      create(
        React.createElement(
          Provider,
          { store },
          React.createElement(ThreadStateHarness, {
            onState: () => undefined,
            room,
          })
        )
      );
    });

    expect(store.get(lastExitedThreadAtom)).toBeNull();
  });

  it('clears the last exited thread on true unmount', async () => {
    const { lastExitedThreadAtom } = await import('../../threads/lastExitedThread');
    const { useRoomViewThreadState } = await import('../useRoomViewThreadState');
    const ThreadStateHarness = createThreadStateHarness(useRoomViewThreadState);
    const store = createStore();
    const room = makeRoom(nextRoomId('room-a'));
    let renderer: ReturnType<typeof create> | undefined;
    store.set(lastExitedThreadAtom, {
      roomId: room.roomId,
      threadId: '$previous',
    });

    await act(async () => {
      renderer = create(
        React.createElement(
          Provider,
          { store },
          React.createElement(ThreadStateHarness, {
            onState: () => undefined,
            room,
          })
        )
      );
    });

    expect(store.get(lastExitedThreadAtom)).toEqual({
      roomId: room.roomId,
      threadId: '$previous',
    });

    await act(async () => {
      renderer?.unmount();
    });

    expect(store.get(lastExitedThreadAtom)).toBeNull();
  });

  it('lets the app shell own the viewport height (ISSUE-132)', async () => {
    const { RoomView } = await import('../RoomView');
    const room = makeRoom('!room-a:example.org');

    await act(async () => {
      create(React.createElement(RoomView, { room: room as never }));
    });

    // #root is the visual-viewport follower; a second --app-height authority
    // here is what left a gap between the composer and the iOS keyboard.
    expect(JSON.stringify(pageState.props?.style ?? {})).not.toContain('--app-height');
  });

  it('marks the room header for its short-screen place, and leaves it to the thread view inside a thread', async () => {
    const { RoomView } = await import('../RoomView');
    const room = makeRoom(nextRoomId('short-screen'));
    let renderer: ReturnType<typeof create> | undefined;
    const headerClass = () =>
      renderer!.root.find(
        (node) =>
          node.type === 'div' && String(node.props.className ?? '').startsWith('room-header')
      ).props.className;

    await act(async () => {
      renderer = create(React.createElement(RoomView, { room: room as never }));
    });
    const { HeaderInShortArea } = await import('../RoomView.css');
    expect(headerClass()).toBe(`room-header ${HeaderInShortArea}`);

    await act(async () => {
      renderer?.update(React.createElement(RoomView, { room: room as never, threadId: '$thread' }));
    });
    // Inside a thread, which fills the page, the thread's view has the room's header
    // (ConversationLayout marks it for the banner, ConversationLayout.test.tsx).
    expect(() => headerClass()).toThrow();
    expect(renderer!.root.findByType('thread-view' as never).props.threadId).toBe('$thread');
  });

  it('forwards the computer and canvas state to the room header', async () => {
    const { RoomView } = await import('../RoomView');
    const room = makeRoom(nextRoomId('header-panels'));
    const onComputerToggle = vi.fn();
    const onCanvasOpen = vi.fn();
    const onCanvasClose = vi.fn();
    const canvases = [{ canvasId: '$canvas' }];
    let renderer: ReturnType<typeof create> | undefined;

    await act(async () => {
      renderer = create(
        React.createElement(RoomView, {
          room: room as never,
          computerAvailable: true,
          computerOpen: true,
          computerShown: true,
          onComputerToggle,
          shownPanel: 'canvas',
          canvases: canvases as never,
          openCanvasId: '$canvas',
          onCanvasOpen,
          onCanvasClose,
          threadId: '$thread',
        })
      );
    });

    const header = renderer!.root.find(
      (node) => node.type === 'div' && 'hasMindroomAgents' in node.props
    );
    expect(header.props).toMatchObject({
      computerAvailable: true,
      computerOpen: true,
      computerShown: true,
      onComputerToggle,
      shownPanel: 'canvas',
      canvases,
      openCanvasId: '$canvas',
      onCanvasOpen,
      onCanvasClose,
      threadId: '$thread',
    });
  });

  it('does not move computer keyboard input into the room composer', async () => {
    const { RoomView } = await import('../RoomView');
    const room = makeRoom('!computer-focus:example.org');

    await act(async () => {
      create(React.createElement(RoomView, { room: room as never }));
    });
    const keyDown = useKeyDownMock.mock.calls[0]?.[1] as
      ((event: KeyboardEvent) => void) | undefined;
    const computerSurface = {
      closest: (selector: string) =>
        selector === '[data-mindroom-computer-input]' ? computerSurface : null,
    };

    keyDown?.({
      code: 'KeyA',
      composedPath: () => [computerSurface],
      target: computerSurface,
    } as unknown as KeyboardEvent);
    expect(editorFocusMock).not.toHaveBeenCalled();

    keyDown?.({
      code: 'KeyA',
      composedPath: () => [],
      target: null,
    } as unknown as KeyboardEvent);
    expect(editorFocusMock).toHaveBeenCalledOnce();
  });

  it('canonicalizes resolved thread ids and passes them through the thread view', async () => {
    const { RoomView } = await import('../RoomView');
    const room = makeRoom(nextRoomId('room-a'));
    useThreadRootEventMock.mockReturnValue('$confirmed-thread');

    let renderer: ReturnType<typeof create> | undefined;

    await act(async () => {
      renderer = create(
        React.createElement(RoomView, {
          room: room as never,
          threadId: '~pending-thread',
          eventId: '$focus',
        })
      );
    });

    expect(navigateRoomThreadMock).toHaveBeenCalledWith(
      room.roomId,
      '$confirmed-thread',
      '$focus',
      { replace: true }
    );
    expect(renderer!.root.findByType('thread-view' as never).props.threadId).toBe(
      '$confirmed-thread'
    );
  });

  it('replaces a local route while translating its browser-back exit target', async () => {
    const { RoomView } = await import('../RoomView');
    const room = makeRoom(nextRoomId('room-a'));
    const localThreadId = `~${room.roomId}:txn-local`;
    const exitPath = `/home/${encodeURIComponent(room.roomId)}`;
    useThreadRootEventMock.mockReturnValue('$confirmed-thread');
    historyStub.state = {
      idx: 4,
      key: `thread-entry-key:${room.roomId}`,
      usr: {
        preservedUserState: 'keep-me',
        [ROOM_THREAD_EXIT_TARGET_STATE_KEY]: {
          exitPath,
          roomId: room.roomId,
          threadId: localThreadId,
          useHistoryBack: true,
        },
      },
    };

    await act(async () => {
      create(
        React.createElement(RoomView, {
          room: room as never,
          threadId: localThreadId,
        })
      );
    });

    const navigateOptions = navigateRoomThreadMock.mock.calls[0]?.[3];
    expect(navigateRoomThreadMock).toHaveBeenCalledWith(
      room.roomId,
      '$confirmed-thread',
      undefined,
      {
        replace: true,
        state: {
          preservedUserState: 'keep-me',
          [ROOM_THREAD_EXIT_TARGET_STATE_KEY]: {
            exitPath,
            roomId: room.roomId,
            threadId: '$confirmed-thread',
            useHistoryBack: true,
          },
        },
      }
    );
    expect(navigateOptions?.state).not.toHaveProperty('usr');
    expect(navigateOptions?.state).not.toHaveProperty('idx');

    historyStub.state = {
      idx: 4,
      key: `thread-entry-key:${room.roomId}`,
      usr: navigateOptions?.state,
    };
    await act(async () => {
      threadContextBannerState.props?.onExitThread?.();
    });

    expect(historyBackMock).toHaveBeenCalledOnce();
    expect(navigateRoomFocusEventMock).not.toHaveBeenCalled();
  });

  it('bumps the recent-thread list from the canonical open thread id', async () => {
    const { RoomView } = await import('../RoomView');
    const room = makeRoom(nextRoomId('room-a'));
    useThreadRootEventMock.mockReturnValue('$confirmed-thread');

    await act(async () => {
      create(
        React.createElement(RoomView, {
          room: room as never,
          threadId: '~pending-thread',
        })
      );
    });

    expect(bumpRecentThreadMock).toHaveBeenCalledWith(
      room.roomId,
      '$confirmed-thread',
      undefined,
      undefined
    );
  });

  it('opens a successful compact room message send as a thread', async () => {
    const { useRoomViewThreadState } = await import('../useRoomViewThreadState');
    const ThreadStateHarness = createThreadStateHarness(useRoomViewThreadState);
    const room = makeRoom(nextRoomId('room-a'));
    let threadState: import('../useRoomViewThreadState').RoomViewThreadState | undefined;

    await act(async () => {
      create(
        React.createElement(ThreadStateHarness, {
          onState: (state) => {
            threadState = state;
          },
          room,
        })
      );
    });

    await act(async () => {
      threadState?.handleRoomMessageSent('$sent');
    });

    expect(navigateRoomThreadMock).toHaveBeenCalledWith(room.roomId, '$sent');
  });

  it('does not open successful sends as new threads outside the compact room overview', async () => {
    const { useRoomViewThreadState } = await import('../useRoomViewThreadState');
    const ThreadStateHarness = createThreadStateHarness(useRoomViewThreadState);
    const room = makeRoom(nextRoomId('room-a'));
    let threadState: import('../useRoomViewThreadState').RoomViewThreadState | undefined;

    await act(async () => {
      create(
        React.createElement(ThreadStateHarness, {
          onState: (state) => {
            threadState = state;
          },
          room,
          threadId: '$thread-a',
        })
      );
    });

    await act(async () => {
      threadState?.handleRoomMessageSent('$sent');
    });

    expect(navigateRoomThreadMock).not.toHaveBeenCalled();
  });

  it('does not open successful sends when only an effective thread id is active', async () => {
    const { useRoomViewThreadState } = await import('../useRoomViewThreadState');
    const ThreadStateHarness = createThreadStateHarness(useRoomViewThreadState);
    const room = makeRoom(nextRoomId('room-a'));
    let threadState: import('../useRoomViewThreadState').RoomViewThreadState | undefined;

    useThreadRootEventMock.mockReturnValue('$thread-from-state');

    await act(async () => {
      create(
        React.createElement(ThreadStateHarness, {
          onState: (state) => {
            threadState = state;
          },
          room,
        })
      );
    });

    expect(threadState?.effectiveThreadId).toBe('$thread-from-state');

    await act(async () => {
      threadState?.handleRoomMessageSent('$sent');
    });

    expect(navigateRoomThreadMock).not.toHaveBeenCalled();
  });

  it('opens unresolved local-echo sends as compact threads', async () => {
    const { useRoomViewThreadState } = await import('../useRoomViewThreadState');
    const ThreadStateHarness = createThreadStateHarness(useRoomViewThreadState);
    const room = makeRoom(nextRoomId('room-a'));
    let threadState: import('../useRoomViewThreadState').RoomViewThreadState | undefined;

    await act(async () => {
      create(
        React.createElement(ThreadStateHarness, {
          onState: (state) => {
            threadState = state;
          },
          room,
        })
      );
    });

    let accepted = false;
    await act(async () => {
      accepted = threadState?.handleRoomMessageSent('~local-echo') ?? false;
    });

    expect(accepted).toBe(true);
    expect(navigateRoomThreadMock).toHaveBeenCalledWith(room.roomId, '~local-echo');
  });

  const renderFailedLocalRoot = async () => {
    const { RoomView } = await import('../RoomView');
    const roomId = nextRoomId('room-a');
    const mx = createClient({ baseUrl: 'https://example.org', userId: '@alice:example.org' });
    const room = new Room(roomId, mx, '@alice:example.org', {
      pendingEventOrdering: PendingEventOrdering.Chronological,
    });
    const root = new MatrixEvent({
      event_id: `~${roomId}:txn-root`,
      room_id: roomId,
      sender: '@alice:example.org',
      type: 'm.room.message',
      content: { msgtype: 'm.text', body: 'Hello' },
    });
    root.setStatus(EventStatus.SENDING);
    room.addPendingEvent(root, 'txn-root');
    room.updatePendingEvent(root, EventStatus.NOT_SENT);
    useThreadRootEventMock.mockReturnValue(root.getId());

    let renderer: ReturnType<typeof create> | undefined;
    await act(async () => {
      renderer = create(React.createElement(RoomView, { room, threadId: root.getId()! }));
    });
    return { renderer: renderer!, room, root };
  };

  it('leaves the thread when its unsent local-echo root is deleted', async () => {
    const { room, root } = await renderFailedLocalRoot();
    expect(navigateRoomMock).not.toHaveBeenCalled();

    await act(async () => {
      room.updatePendingEvent(root, EventStatus.CANCELLED);
    });

    // The root is gone, so neither focus it in the room nor offer it to swipe-forward.
    const { getDefaultStore } = await import('jotai');
    const { lastExitedThreadAtom } = await import('../../threads/lastExitedThread');
    expect(navigateRoomMock).toHaveBeenCalledWith(room.roomId, undefined, { replace: true });
    expect(navigateRoomFocusEventMock).not.toHaveBeenCalled();
    expect(getDefaultStore().get(lastExitedThreadAtom)).toBeNull();
  });

  it('does not open successful sends as new threads in classic mode', async () => {
    const { useRoomViewThreadState } = await import('../useRoomViewThreadState');
    const { getRoomViewModeStorageKey } = await import('../../navigation/roomViewMode');
    const { createSessionId } = await import('../../matrix/session/sessions');
    const ThreadStateHarness = createThreadStateHarness(useRoomViewThreadState);
    const room = makeRoom(nextRoomId('room-a'));
    // The reader chose Classic for the room.
    localStorage.setItem(
      getRoomViewModeStorageKey(
        createSessionId('https://mindroom.chat', '@alice:example.org'),
        room.roomId
      ),
      JSON.stringify('classic')
    );
    let threadState: import('../useRoomViewThreadState').RoomViewThreadState | undefined;

    await act(async () => {
      create(
        React.createElement(ThreadStateHarness, {
          onState: (state) => {
            threadState = state;
          },
          room,
        })
      );
    });

    expect(threadState?.viewMode).toBe('classic');
    await act(async () => {
      threadState?.handleRoomMessageSent('$sent');
    });

    expect(navigateRoomThreadMock).not.toHaveBeenCalled();
  });

  it('does not persist unresolved local-echo ids in the recent-thread list', async () => {
    const { RoomView } = await import('../RoomView');
    const room = makeRoom(nextRoomId('room-a'));
    useThreadRootEventMock.mockReturnValue('~pending-thread');

    await act(async () => {
      create(
        React.createElement(RoomView, {
          room: room as never,
          threadId: '~pending-thread',
        })
      );
    });

    expect(bumpRecentThreadMock).not.toHaveBeenCalled();
  });
});

vi.mock('../../approvals/ThreadApprovalControls', () => ({ ThreadApprovalQueue: () => null }));
vi.mock('../../background-jobs/BackgroundJobsBar', () => ({ BackgroundJobsBar: () => null }));
vi.mock('../../approvals/ThreadApprovalProvider', () => ({
  ThreadApprovalProvider: 'thread-approval-provider',
}));
// The thread column's view has tests of its own (ThreadView.test.tsx).
vi.mock('../ThreadView', () => ({
  ThreadView: ({
    header,
    roomHeader,
    ...props
  }: {
    header?: React.ReactNode;
    roomHeader?: (headerRef: React.RefObject<HTMLDivElement | null>) => React.ReactNode;
  }) => React.createElement('thread-view', props, roomHeader?.({ current: null }), header),
}));
