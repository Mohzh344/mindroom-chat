import React from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MatrixEvent } from 'matrix-js-sdk';
import { Capacitor } from '@capacitor/core';
import type { ClientConfig } from '../../config/useClientConfig';
import type { CanvasListEntry } from '../../canvas/canvasIndexStore';
import { useKeyDown } from '../../lib/hooks/useKeyDown';
import { markRoomAndThreadsAsRead, markThreadAsRead } from '../../notifications/readReceipts';
import { importBeforeTests } from '../../../test/utils/importBeforeTests';

type MockRoomViewProps = {
  computerAvailable?: boolean;
  computerOpen?: boolean;
  computerShown?: boolean;
  shownPanel?: string;
  canvases?: CanvasListEntry[];
  openCanvasId?: string;
  onCanvasOpen?: (canvasId: string) => void;
  onCanvasClose?: () => void;
  hasMindroomAgents?: boolean;
  joinRequestCount?: number;
  eventId?: string;
  focusEventInRoom?: boolean;
  threadId?: string;
  forkAt?: string;
  crossRoomFork?: { sourceRoom: { roomId: string }; threadId: string; forkAt: string };
  onThreadLoadError?: (threadId: string) => void;
  onComputerToggle?: () => void;
};

/**
 * Whether the conversation shows. Behind a side panel in its place (filling the room, or over it
 * on a phone) it stays mounted, with no room of its own (Room.sidePanels.test.tsx checks that it
 * is out of sight then).
 */
const conversationShownIn = (renderer: ReactTestRenderer): boolean => {
  expect(renderer.root.findAllByType('mock-room-view' as never)).toHaveLength(1);
  return !renderer.root
    .findAll((node) => node.type === 'div' && node.props.style?.contentVisibility === 'hidden')
    .some((node) => node.findAllByType('mock-room-view' as never).length === 1);
};

type MockComputerPanelProps = {
  requestedAgent?: { userId: string };
  onInteractionChange?: (interaction: { agentUserId?: string; locked: boolean }) => void;
  onClose?: () => void;
  expanded?: boolean;
  onToggleExpanded?: () => void;
  agents: Array<{ userId: string; name: string; serverUrl?: string }>;
  continuationReady?: boolean;
  apiUrl: string;
  roomId: string;
  threadId?: string;
};

const { mx, navigateRoomMock, navigateRoomThreadMock, removeRecentThreadMock, room, roomState } =
  vi.hoisted(() => ({
    navigateRoomMock: vi.fn(),
    navigateRoomThreadMock: vi.fn(),
    removeRecentThreadMock: vi.fn(),
    mx: {
      getUserId: () => '@alice:example.org',
      getSafeUserId: () => '@alice:example.org',
      getHomeserverUrl: () => 'https://example.org',
      getRoom: (id: string) => roomState.rooms.get(id) ?? null,
      relations: vi.fn(),
      isInitialSyncComplete: () => true,
      getSyncState: () => 'SYNCING',
      on: (name: string, handler: (...args: unknown[]) => void) =>
        roomState.mxListeners.set(name, handler),
      removeListener: (name: string) => roomState.mxListeners.delete(name),
    },
    room: {
      roomId: '!room:example.org',
      hasEncryptionStateEvent: () => roomState.roomEncrypted,
      getMembers: () => roomState.members,
      getMember: (userId: string) => roomState.members.find((member) => member.userId === userId),
      getThread: () => undefined,
      findEventById: (eventId: string) =>
        roomState.loadedEvents.get(eventId) ??
        (eventId === roomState.routedEvent?.getId() ? roomState.routedEvent : undefined),
      on: (name: string, handler: (...args: unknown[]) => void) =>
        roomState.listeners.set(name, handler),
      removeListener: (name: string) => roomState.listeners.delete(name),
    },
    roomState: {
      viewMode: 'threaded',
      setViewMode: vi.fn((mode: string) => {
        roomState.viewMode = mode;
      }),
      activateUiAction: undefined as undefined | ((event: MatrixEvent) => void),
      uiProbe: undefined as React.ComponentType | undefined,
      mxListeners: new Map<string, (...args: unknown[]) => void>(),
      listeners: new Map<string, (...args: unknown[]) => void>(),
      drawer: false,
      screenSize: 'Desktop',
      panelDisposals: 0,
      computerPanelThreads: [] as Array<string | undefined>,
      routedEvent: undefined as
        undefined | { getId: () => string; threadRootId?: string; isSending: () => boolean },
      clientConfig: { mindroom: {} },
      computerPanelProps: undefined as MockComputerPanelProps | undefined,
      canvasPanelProps: undefined as
        | undefined
        | {
            event: MatrixEvent;
            onClose: () => void;
            expanded: boolean;
            onToggleExpanded: () => void;
          },
      workflowPanelProps: undefined as
        | undefined
        | {
            run: string;
            threadId?: string | null;
            readOnly?: boolean;
          },
      eventId: undefined as string | undefined,
      members: [] as Array<{ membership: string; userId: string }>,
      search: '',
      roomEncrypted: false,
      rooms: new Map<string, unknown>(),
      loadedEvents: new Map<string, MatrixEvent>(),
      conversationCanvases: [] as CanvasListEntry[],
      conversationCanvasesFor: [] as unknown[][],
      computerShown: false,
      computerShownFor: [] as unknown[][],
      mindroomServers: [] as Array<{
        agentUserId: string;
        apiUrl: string;
        computer: boolean;
        ts: number;
      }>,
      bindsOpenIdTokens: false,
      roomViewProps: undefined as MockRoomViewProps | undefined,
      setPeopleDrawer: vi.fn(),
    },
  }));

vi.mock('folds', () => ({
  Box: ({ children, style }: { children: React.ReactNode; style?: React.CSSProperties }) =>
    React.createElement('div', { style }, children),
  Line: () => React.createElement('div'),
  Overlay: ({ children }: { children: React.ReactNode }) =>
    React.createElement(React.Fragment, null, children),
  OverlayBackdrop: () => React.createElement('div'),
}));

// The composer's helpers draw with folds, which is mocked thin here.
vi.mock('../../composer/RoomInputExtensions', () => ({
  confirmedVoiceThreadId: (_room: unknown, threadId?: string) => threadId,
}));
vi.mock('../SecondThreadPanel', () => ({ SecondThreadPanel: () => null }));
vi.mock('../SecondThreadDropZone', () => ({ SecondThreadDropZone: () => null }));
vi.mock('../MessageLinkCards', () => ({
  MessageLinkCards: ({ children }: { children: React.ReactNode }) =>
    React.createElement(React.Fragment, null, children),
}));

vi.mock('focus-trap-react', () => ({
  FocusTrap: ({ children }: { children: React.ReactNode }) =>
    React.createElement(React.Fragment, null, children),
}));
vi.mock('../../ui/panels/ResizablePanel.css', () => ({ Panel: 'panel', Handle: 'handle' }));
vi.mock('../../members/ResizableMembersPanel.css', () => ({ MobileOverlay: 'mobile-overlay' }));
vi.mock('../../ui/panels/SidePanel.css', () => ({ Panel: 'panel', Header: 'header' }));
vi.mock('../RoomSidePanelSwipe.css', () => ({
  PhoneSidePanelHost: 'phone-side-panel-host',
  PhoneSidePanelPassthrough: 'phone-side-panel-passthrough',
  PanelSwipeBackdrop: 'panel-swipe-backdrop',
  PanelSwipeDim: 'panel-swipe-dim',
}));
vi.mock('../../members/PhoneMembersSheet.css', () => ({
  Layer: 'layer',
  Scrim: 'scrim',
  Panel: 'panel',
  Members: 'sheet-members',
}));
// The sheet's notice place brings its styles; it is tested in ui/noticeSlots.test.tsx.
vi.mock('../../ui/noticeSlots', async () => {
  const { createElement } = await import('react');
  return {
    NoticeSlot: () => null,
    DialogFrame: (props: React.ComponentPropsWithRef<'div'>) =>
      createElement('div', { role: 'dialog', ...props }),
  };
});
vi.mock('../../lib/openOverlay', () => ({ hasOpenOverlay: () => false }));
// Its module reads `document` when it loads, which these tests stub.
vi.mock('../../lib/portalOverlay', () => ({
  holdModalSheet: () => () => undefined,
  modalSheetOpen: () => false,
  portalContainer: undefined,
  hasBlockingPortalOverlay: () => false,
}));
vi.mock('../../ui/panels/PanelFrame.css', () => ({ STRIP_WIDTH: 40 }));
// The call panel's failure view draws the window chrome with folds, which this test mocks.
vi.mock('../../calls/CallViewChrome', () => ({ CallViewChrome: () => null }));
// The frame's edge tab and header controls draw with folds, which this test mocks; Room.sidePanels.test.tsx presses them.
vi.mock('../../ui/panels/PanelFrame', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../ui/panels/PanelFrame')>()),
  PanelFrameStrip: () => null,
  PanelHeaderControls: () => null,
}));

vi.mock('jotai', async () => {
  const actual = await vi.importActual<typeof import('jotai')>('jotai');

  return {
    ...actual,
    useAtomValue: (atom: { mock?: string }) => {
      return actual.useAtomValue(atom as Parameters<typeof actual.useAtomValue>[0]);
    },
  };
});

vi.mock('../../navigation/useRoomRouteParams', () => ({
  useRoomRouteParams: () => ({ eventId: roomState.eventId }),
}));

vi.mock('react-router-dom', () => ({
  NavigationType: { Push: 'PUSH' },
  useNavigationType: () => 'PUSH',
  useLocation: () => ({ key: 'entry' }),
  useSearchParams: () => [new URLSearchParams(roomState.search)],
}));

vi.mock('../RoomView', () => ({
  RoomView: (props: MockRoomViewProps) => {
    roomState.roomViewProps = props;
    return React.createElement(
      'mock-room-view',
      null,
      roomState.uiProbe && React.createElement(roomState.uiProbe)
    );
  },
}));

vi.mock('../../members/MembersDrawer', () => ({
  MembersDrawer: () => React.createElement('aside', { 'aria-label': 'Members' }),
}));

vi.mock('../../lib/hooks/useScreenSize', () => ({
  ScreenSize: {
    Desktop: 'Desktop',
    Tablet: 'Tablet',
    Mobile: 'Mobile',
  },
  useScreenSizeContext: () => roomState.screenSize,
}));

vi.mock('../../preferences/useSetting', () => ({
  useSetting: (_atom: unknown, key: string) => {
    switch (key) {
      case 'hideActivity':
        return [false];
      default:
        return [false];
    }
  },
}));

vi.mock('../../members/useMembersDrawer', () => ({
  useMembersDrawer: () => [roomState.drawer, roomState.setPeopleDrawer],
}));

vi.mock('../../preferences/settings', () => ({
  settingsAtom: {},
}));

vi.mock('../../matrix/hooks/usePowerLevels', () => ({
  PowerLevelsContextProvider: ({ children }: { children: React.ReactNode }) =>
    React.createElement(React.Fragment, null, children),
  usePowerLevels: () => ({}),
}));

vi.mock('../../matrix/hooks/useRoom', () => ({
  useRoom: () => room,
}));

vi.mock('../../lib/hooks/useKeyDown', () => ({
  useKeyDown: vi.fn(),
}));

vi.mock('../../notifications/readReceipts', () => ({
  markRoomAndThreadsAsRead: vi.fn(),
  markThreadAsRead: vi.fn(),
}));

vi.mock('../../matrix/hooks/useMatrixClient', () => ({
  useMatrixClient: () => mx,
  useOptionalMatrixClient: () => mx,
}));

vi.mock('../../canvas/canvasIndex', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../canvas/canvasIndex')>()),
  useConversationCanvases: (...conversation: unknown[]) => {
    roomState.conversationCanvasesFor.push(conversation);
    return roomState.conversationCanvases;
  },
  useComputerShown: (...conversation: unknown[]) => {
    roomState.computerShownFor.push(conversation);
    return roomState.computerShown;
  },
}));

vi.mock('../../config/useClientConfig', () => ({
  useClientConfig: () => roomState.clientConfig,
  useOptionalClientConfig: () => roomState.clientConfig,
}));

vi.mock('../../computer/useAgentServers', () => ({
  useOpenIdBindingState: () => (roomState.bindsOpenIdTokens ? 'bound' : 'unbound'),
  useRoomAgentServers: () => roomState.mindroomServers,
  useBindsOpenIdTokens: () => roomState.bindsOpenIdTokens,
  useAgentServerDiscovery: () => ({ urls: [], pending: false, unavailable: false }),
}));

vi.mock('../../computer/ComputerPanel', () => ({
  ComputerPanel: (props: MockComputerPanelProps) => {
    const { threadId } = props;
    React.useEffect(() => {
      roomState.computerPanelThreads.push(threadId);
    }, [threadId]);
    React.useEffect(
      () => () => {
        roomState.panelDisposals += 1;
      },
      []
    );
    roomState.computerPanelProps = props;
    return React.createElement('mock-computer-panel');
  },
}));

vi.mock('../../canvas/RoomCanvasPanel', () => ({
  RoomCanvasPanel: (props: {
    event: MatrixEvent;
    onClose: () => void;
    expanded: boolean;
    onToggleExpanded: () => void;
  }) => {
    roomState.canvasPanelProps = props;
    return React.createElement('mock-canvas-panel');
  },
}));

vi.mock('../../subagents/workflow/WorkflowPanelPart', () => ({
  WorkflowPanelPart: (props: { run: string; threadId?: string | null; readOnly?: boolean }) => {
    roomState.workflowPanelProps = props;
    return React.createElement('mock-workflow-panel');
  },
}));

vi.mock('../../navigation/useRoomViewMode', () => ({
  useRoomViewMode: () => ({ viewMode: roomState.viewMode, setViewMode: roomState.setViewMode }),
}));

// A window swipe listener; this suite renders without a DOM.
vi.mock('../../navigation/useEdgeSwipeBack', () => ({ useEdgeSwipeBack: () => undefined }));

vi.mock('../../matrix/hooks/useRoomMembers', () => ({
  useRoomMembers: () => roomState.members,
}));

vi.mock('../../navigation/useRoomNavigate', () => ({
  useRoomNavigate: () => ({
    navigateRoom: navigateRoomMock,
    navigateRoomThread: navigateRoomThreadMock,
  }),
}));

vi.mock('../../event-store/threads/recentThreads', () => ({
  removeRecentThread: removeRecentThreadMock,
}));

vi.mock('../RoomViewHeader', () => ({
  RoomViewHeader: () => React.createElement('mock-room-view-header'),
}));

// The stubbed window below has no location, which the plugin registry reads as it loads.
vi.mock('../../plugins/registry', () => ({ registeredPlugins: [] }));

vi.stubGlobal('window', { addEventListener: vi.fn(), removeEventListener: vi.fn() });

const computerWrapper = (renderer: ReturnType<typeof create>) =>
  renderer.root.findByProps({ 'data-testid': 'resizable-computer-panel' });

importBeforeTests(() => import('../Room'));

// Every test resets the module registry and imports Room again, which evaluates its whole
// module graph: well under a second, but over 5 s on a loaded machine, so each test gets 30 s.
describe('Room', { timeout: 30_000 }, () => {
  beforeEach(() => {
    vi.resetModules();
  });

  afterEach(() => {
    roomState.viewMode = 'threaded';
    roomState.setViewMode.mockClear();
    roomState.activateUiAction = undefined;
    roomState.uiProbe = undefined;
    roomState.mxListeners.clear();
    roomState.listeners.clear();
    roomState.drawer = false;
    roomState.screenSize = 'Desktop';
    roomState.panelDisposals = 0;
    roomState.computerPanelThreads = [];
    roomState.routedEvent = undefined;
    roomState.clientConfig = { mindroom: {} };
    roomState.computerPanelProps = undefined;
    roomState.canvasPanelProps = undefined;
    roomState.workflowPanelProps = undefined;
    roomState.eventId = undefined;
    roomState.members = [];
    roomState.search = '';
    roomState.roomEncrypted = false;
    roomState.rooms.clear();
    roomState.loadedEvents.clear();
    roomState.conversationCanvases = [];
    roomState.conversationCanvasesFor = [];
    roomState.computerShown = false;
    roomState.computerShownFor = [];
    roomState.mindroomServers = [];
    roomState.bindsOpenIdTokens = false;
    mx.relations.mockReset();
    roomState.roomViewProps = undefined;
    roomState.setPeopleDrawer.mockReset();
    navigateRoomMock.mockReset();
    navigateRoomThreadMock.mockReset();
    removeRecentThreadMock.mockReset();
  });

  it('stays on the room timeline on bare room entry', async () => {
    const { Room } = await import('../Room');

    await act(async () => {
      create(React.createElement(Room));
    });

    expect(navigateRoomThreadMock).not.toHaveBeenCalled();
    expect(navigateRoomMock).not.toHaveBeenCalled();
  });

  it("hands the room view the fork point of a fork draft's address", async () => {
    roomState.search = '?threadId=%24thread&forkAt=%24point';
    roomState.routedEvent = { getId: () => '$thread', isSending: () => false };
    const { Room } = await import('../Room');

    await act(async () => {
      create(React.createElement(Room));
    });

    expect(roomState.roomViewProps).toMatchObject({ threadId: '$thread', forkAt: '$point' });
  });

  it('validates cross-room fork draft query params and rejects invalid, partial, or unjoined rooms', async () => {
    const sourceRoom = {
      roomId: '!alpha:example.org',
      name: 'Project Alpha',
      getMyMembership: () => 'join',
      isSpaceRoom: () => false,
      hasEncryptionStateEvent: () => false,
    };
    roomState.rooms.set('!alpha:example.org', sourceRoom);
    const { Room } = await import('../Room');

    // Valid tuple with joined source room opens crossRoomFork and leaves threadId unset.
    roomState.search = '?forkRoom=%21alpha%3Aexample.org&forkThread=%24parent&forkAt=%24point';
    await act(async () => {
      create(React.createElement(Room));
    });
    expect(roomState.roomViewProps?.threadId).toBeUndefined();
    expect(roomState.roomViewProps?.forkAt).toBeUndefined();
    expect(roomState.roomViewProps?.crossRoomFork).toEqual({
      sourceRoom,
      threadId: '$parent',
      forkAt: '$point',
    });

    // Invalid/partial/mixed/same-room/unjoined params never open a broken draft.
    const invalidSearches = [
      '?forkRoom=%21alpha%3Aexample.org&forkAt=%24point',
      '?forkRoom=notaroom&forkThread=%24parent&forkAt=%24point',
      '?forkRoom=%21room%3Aexample.org&forkThread=%24parent&forkAt=%24point',
      '?forkRoom=%21unjoined%3Aexample.org&forkThread=%24parent&forkAt=%24point',
      '?threadId=%24t&forkRoom=%21alpha%3Aexample.org&forkThread=%24parent&forkAt=%24point',
      '?threadId=&forkRoom=%21alpha%3Aexample.org&forkThread=%24parent&forkAt=%24point',
      '?forkRoom=%21alpha%3Aexample.org&forkThread=%24parent&forkAt=%24',
      '?forkRoom=%21alpha%3Aexample.org&forkThread=%24&forkAt=%24point',
    ];
    for (const search of invalidSearches) {
      roomState.search = search;
      roomState.roomViewProps = undefined;
      await act(async () => {
        create(React.createElement(Room));
      });
      const invalidProps = roomState.roomViewProps as MockRoomViewProps | undefined;
      expect(invalidProps?.crossRoomFork, search).toBeUndefined();
    }

    // Encrypted source room into unencrypted target room is rejected.
    sourceRoom.hasEncryptionStateEvent = () => true;
    roomState.roomEncrypted = false;
    roomState.search = '?forkRoom=%21alpha%3Aexample.org&forkThread=%24parent&forkAt=%24point';
    roomState.roomViewProps = undefined;
    await act(async () => {
      create(React.createElement(Room));
    });
    const encryptedProps = roomState.roomViewProps as MockRoomViewProps | undefined;
    expect(encryptedProps?.crossRoomFork).toBeUndefined();
  });

  it('renders the workflow panel read-only during a cross-room fork draft', async () => {
    const sourceRoom = {
      roomId: '!alpha:example.org',
      name: 'Project Alpha',
      getMyMembership: () => 'join',
      isSpaceRoom: () => false,
      hasEncryptionStateEvent: () => false,
    };
    roomState.rooms.set('!alpha:example.org', sourceRoom);
    roomState.search = '?forkRoom=%21alpha%3Aexample.org&forkThread=%24parent&forkAt=%24point';
    const { Room } = await import('../Room');
    const { getDefaultStore } = await import('jotai');
    const { closeWorkflowRunPanel, openWorkflowRunPanel } =
      await import('../../navigation/workflowPanel');
    const store = getDefaultStore();
    openWorkflowRunPanel(store, '!room:example.org', 'wf-11111111111111111111111111111111', null);
    let draftRenderer: ReturnType<typeof create> | undefined;
    let threadRenderer: ReturnType<typeof create> | undefined;
    try {
      await act(async () => {
        draftRenderer = create(React.createElement(Room));
      });
      expect(roomState.workflowPanelProps).toMatchObject({
        run: 'wf-11111111111111111111111111111111',
        readOnly: true,
      });

      // A normal thread route (not a fork draft) keeps the workflow panel interactive.
      roomState.search = '?threadId=%24thread';
      roomState.routedEvent = { getId: () => '$thread', isSending: () => false };
      roomState.workflowPanelProps = undefined;
      await act(async () => {
        threadRenderer = create(React.createElement(Room));
      });
      expect(roomState.workflowPanelProps).toMatchObject({
        run: 'wf-11111111111111111111111111111111',
        readOnly: false,
      });
    } finally {
      await act(async () => {
        draftRenderer?.unmount();
        threadRenderer?.unmount();
        closeWorkflowRunPanel(store, '!room:example.org');
      });
    }
  });

  it("hands the room view the router's key of the entry whose address focuses an event, and how it came", async () => {
    roomState.eventId = '$root';
    roomState.search = '?focusEvent=1';
    const { Room } = await import('../Room');

    await act(async () => {
      create(React.createElement(Room));
    });

    expect(roomState.roomViewProps).toMatchObject({
      eventId: '$root',
      focusEventInRoom: true,
      entryKey: 'entry',
      entryPushed: true,
    });
  });

  it.each(['Desktop', 'Tablet', 'Mobile'])(
    'shows the requested member sidebar on %s',
    async (size) => {
      roomState.screenSize = size;
      roomState.drawer = true;
      const { Room } = await import('../Room');
      let renderer: ReturnType<typeof create>;
      await act(async () => {
        renderer = create(React.createElement(Room));
      });
      expect(renderer!.root.findAllByType('aside')).toHaveLength(1);
      await act(async () => renderer!.unmount());
    }
  );

  it('passes live agent membership to the room toolbar surface', async () => {
    const { Room } = await import('../Room');
    let renderer: ReturnType<typeof create>;

    await act(async () => {
      renderer = create(React.createElement(Room));
    });
    expect(roomState.roomViewProps?.hasMindroomAgents).toBe(false);

    roomState.members = [
      { membership: 'invite', userId: '@mindroom_helper:example.org' },
      { membership: 'join', userId: '@alice:example.org' },
    ];
    await act(async () => {
      renderer!.update(React.createElement(Room));
    });
    expect(roomState.roomViewProps?.hasMindroomAgents).toBe(true);
  });

  describe('the Computer action', () => {
    const helper = '@mindroom_helper:example.org';
    const server = (computer: boolean) => ({
      agentUserId: helper,
      apiUrl: 'http://localhost:8765',
      computer,
      ts: 1,
    });
    const computerAvailable = async () => {
      roomState.members = [
        { membership: 'join', userId: helper },
        { membership: 'join', userId: '@alice:example.org' },
      ];
      const { Room } = await import('../Room');
      await act(async () => {
        create(React.createElement(Room));
      });
      return roomState.roomViewProps?.computerAvailable;
    };
    const configured = { mindroom: { computers: { apiUrl: 'https://computer.example.org' } } };

    it('uses the server the room agent published while the homeserver binds tokens', async () => {
      roomState.mindroomServers = [server(true)];
      roomState.bindsOpenIdTokens = true;
      expect(await computerAvailable()).toBe(true);
    });

    it('uses the published server when the deployment URL is unusable', async () => {
      roomState.clientConfig = {
        mindroom: { computers: { apiUrl: 'http://public.example.org/path' } },
      };
      roomState.mindroomServers = [server(true)];
      roomState.bindsOpenIdTokens = true;
      expect(await computerAvailable()).toBe(true);
    });

    it('ignores a published server on a homeserver that does not bind tokens', async () => {
      roomState.mindroomServers = [server(true)];
      expect(await computerAvailable()).toBe(false);
    });

    it('hides the action for an agent whose MindRoom says it has no computer', async () => {
      roomState.clientConfig = configured;
      roomState.mindroomServers = [server(false)];
      expect(await computerAvailable()).toBe(false);
    });

    it('gives each found agent its own server, and configured servers to none', async () => {
      const other = '@mindroom_other:example.org';
      roomState.bindsOpenIdTokens = true;
      roomState.mindroomServers = [
        server(true),
        { agentUserId: other, apiUrl: 'https://other.example.org', computer: true, ts: 2 },
      ];
      roomState.members = [
        { membership: 'join', userId: helper },
        { membership: 'join', userId: other },
        { membership: 'join', userId: '@alice:example.org' },
      ];
      const { Room } = await import('../Room');
      await act(async () => {
        create(React.createElement(Room));
      });
      await act(async () => roomState.roomViewProps?.onComputerToggle?.());
      expect(roomState.computerPanelProps?.agents.map((agent) => agent.serverUrl)).toEqual([
        'http://localhost:8765',
        'https://other.example.org',
      ]);
    });

    it('lets a configured server win over every published one', async () => {
      roomState.clientConfig = configured;
      roomState.bindsOpenIdTokens = true;
      roomState.mindroomServers = [server(true)];
      roomState.members = [
        { membership: 'join', userId: helper },
        { membership: 'join', userId: '@alice:example.org' },
      ];
      const { Room } = await import('../Room');
      await act(async () => {
        create(React.createElement(Room));
      });
      await act(async () => roomState.roomViewProps?.onComputerToggle?.());
      expect(roomState.computerPanelProps?.apiUrl).toBe('https://computer.example.org');
      expect(roomState.computerPanelProps?.agents.map((agent) => agent.serverUrl)).toEqual([
        undefined,
      ]);
    });

    it('offers no computer for an agent that publishes no server while Chat discovers servers', async () => {
      const silent = '@mindroom_silent:example.org';
      roomState.bindsOpenIdTokens = true;
      roomState.mindroomServers = [server(true)];
      roomState.members = [
        { membership: 'join', userId: helper },
        { membership: 'join', userId: silent },
        { membership: 'join', userId: '@alice:example.org' },
      ];
      const { Room } = await import('../Room');
      await act(async () => {
        create(React.createElement(Room));
      });
      await act(async () => roomState.roomViewProps?.onComputerToggle?.());
      // The silent agent would otherwise open on the helper's server, with no binding check for it.
      expect(roomState.computerPanelProps?.agents.map((agent) => agent.userId)).toEqual([helper]);
    });

    it('keeps the action for an agent whose MindRoom does not publish its server yet', async () => {
      roomState.clientConfig = configured;
      expect(await computerAvailable()).toBe(true);
    });
  });

  it('passes the live pending join request count to the room header surface', async () => {
    roomState.members = [
      { membership: 'knock', userId: '@alice:example.org' },
      { membership: 'join', userId: '@bob:example.org' },
      { membership: 'knock', userId: '@carol:example.org' },
    ];
    const { Room } = await import('../Room');

    await act(async () => {
      create(React.createElement(Room));
    });

    expect(roomState.roomViewProps?.joinRequestCount).toBe(2);
  });

  it('applies live UI requests through the existing room controls and preserves human control', async () => {
    vi.stubGlobal('document', { visibilityState: 'visible', hasFocus: () => true });
    roomState.clientConfig = {
      mindroom: {
        computers: { apiUrl: 'https://computer.example.org' },
        uiActions: { autoOpenFromHomeservers: ['example.org'] },
      },
    };
    roomState.members = [
      { membership: 'join', userId: '@mindroom_helper:example.org' },
      { membership: 'join', userId: '@alice:example.org' },
    ];
    roomState.search = '?threadId=%24thread';
    roomState.routedEvent = { getId: () => '$thread', isSending: () => false };
    const { Room } = await import('../Room');
    const { getDefaultStore } = await import('jotai');
    const { settingsModalAtom } = await import('../../navigation/settingsModal');
    const { SettingsPages } = await import('../../navigation/settingsPages');
    let renderer: ReturnType<typeof create>;
    await act(async () => {
      renderer = create(React.createElement(Room));
    });
    let serial = 0;
    const emitAction = (action: string, extra: Record<string, unknown> = {}) => {
      const event = new MatrixEvent({
        event_id: `$ui-${serial++}`,
        room_id: room.roomId,
        sender: '@mindroom_helper:example.org',
        type: 'm.room.message',
        origin_server_ts: Date.now(),
        content: {
          msgtype: 'm.notice',
          body: 'Open this view.',
          'm.relates_to': { rel_type: 'm.thread', event_id: '$thread' },
          'io.mindroom.ui_action': {
            version: 1,
            action,
            requester_id: '@alice:example.org',
            agent_user_id: '@mindroom_helper:example.org',
            room_id: room.roomId,
            thread_id: '$thread',
            ...extra,
          },
        },
      });
      roomState.mxListeners.get('Room.timeline')?.(event, room, false, false, { liveEvent: true });
      return event;
    };
    await act(async () => {
      emitAction('show_computer');
    });
    expect(roomState.roomViewProps?.computerOpen).toBe(true);
    expect(roomState.computerPanelProps?.requestedAgent?.userId).toBe(
      '@mindroom_helper:example.org'
    );
    await act(async () =>
      roomState.computerPanelProps?.onInteractionChange?.({
        agentUserId: '@mindroom_helper:example.org',
        locked: true,
      })
    );
    await act(async () => {
      emitAction('open_panel', { panel: 'members' });
    });
    expect(roomState.roomViewProps?.computerOpen).toBe(true);
    await act(async () => roomState.computerPanelProps?.onInteractionChange?.({ locked: false }));
    await act(async () => {
      emitAction('open_panel', { panel: 'members' });
    });
    expect(roomState.roomViewProps?.computerOpen).toBe(false);
    expect(roomState.setPeopleDrawer).toHaveBeenCalledWith(true);
    await act(async () => {
      emitAction('open_settings', { section: 'account' });
    });
    expect(getDefaultStore().get(settingsModalAtom)).toEqual({
      initialPage: SettingsPages.AccountPage,
      requestId: '$ui-3',
    });
    await act(async () => renderer!.unmount());
    vi.stubGlobal('document', undefined);
  });

  it('opens a live canvas request beside the conversation and yields to Members and Computer', async () => {
    vi.stubGlobal('document', { visibilityState: 'visible', hasFocus: () => true });
    roomState.clientConfig = {
      mindroom: {
        computers: { apiUrl: 'https://computer.example.org' },
        uiActions: { autoOpenFromHomeservers: ['example.org'] },
        canvas: { enabled: true },
      },
    };
    roomState.members = [
      { membership: 'join', userId: '@mindroom_helper:example.org' },
      { membership: 'join', userId: '@alice:example.org' },
    ];
    roomState.search = '?threadId=%24thread';
    roomState.routedEvent = { getId: () => '$thread', isSending: () => false };
    const { Room } = await import('../Room');
    let renderer: ReturnType<typeof create>;
    await act(async () => {
      renderer = create(React.createElement(Room));
    });
    let serial = 0;
    const emitAction = (action: string, extra: Record<string, unknown> = {}) => {
      const event = new MatrixEvent({
        event_id: `$canvas-${serial++}`,
        room_id: room.roomId,
        sender: '@mindroom_helper:example.org',
        type: 'm.room.message',
        origin_server_ts: Date.now(),
        content: {
          msgtype: 'm.notice',
          body: 'Open this view.',
          'm.relates_to': { rel_type: 'm.thread', event_id: '$thread' },
          'io.mindroom.ui_action': {
            version: 1,
            action,
            requester_id: '@alice:example.org',
            agent_user_id: '@mindroom_helper:example.org',
            room_id: room.roomId,
            thread_id: '$thread',
            ...extra,
          },
        },
      });
      roomState.mxListeners.get('Room.timeline')?.(event, room, false, false, { liveEvent: true });
      return event;
    };
    const canvasOpen = () => JSON.stringify(renderer!.toJSON()).includes('mock-canvas-panel');
    const canvas = { title: 'Choose', html: '<button>A</button>' };

    let request: MatrixEvent | undefined;
    await act(async () => {
      request = emitAction('show_canvas', { canvas });
    });
    expect(canvasOpen()).toBe(true);
    expect(roomState.canvasPanelProps?.event).toBe(request);
    expect(roomState.setPeopleDrawer).toHaveBeenCalledWith(false);
    // Expanding gives the canvas the conversation's column; the conversation stays under it, out
    // of sight, so it marks nothing read meanwhile.
    const conversationShown = () => conversationShownIn(renderer!);
    expect(roomState.canvasPanelProps?.expanded).toBe(false);
    expect(conversationShown()).toBe(true);
    await act(async () => roomState.canvasPanelProps?.onToggleExpanded());
    expect(roomState.canvasPanelProps?.expanded).toBe(true);
    expect(conversationShown()).toBe(false);
    await act(async () => roomState.canvasPanelProps?.onToggleExpanded());
    expect(conversationShown()).toBe(true);
    // Closing an expanded canvas brings the conversation back and resets Expand.
    await act(async () => roomState.canvasPanelProps?.onToggleExpanded());
    await act(async () => roomState.canvasPanelProps?.onClose());
    expect(conversationShown()).toBe(true);
    await act(async () => {
      emitAction('show_canvas', { canvas });
    });
    expect(roomState.canvasPanelProps?.expanded).toBe(false);
    // Tablets follow the same rule as desktops.
    roomState.screenSize = 'Tablet';
    await act(async () => renderer!.update(React.createElement(Room)));
    await act(async () => roomState.canvasPanelProps?.onToggleExpanded());
    expect(conversationShown()).toBe(false);
    await act(async () => roomState.canvasPanelProps?.onToggleExpanded());
    roomState.screenSize = 'Desktop';
    await act(async () => renderer!.update(React.createElement(Room)));

    await act(async () => {
      emitAction('open_panel', { panel: 'members' });
    });
    expect(canvasOpen()).toBe(false);

    await act(async () => {
      emitAction('show_canvas', { canvas });
    });
    expect(canvasOpen()).toBe(true);
    await act(async () => {
      emitAction('show_computer');
    });
    expect(canvasOpen()).toBe(false);
    expect(roomState.roomViewProps?.computerOpen).toBe(true);

    await act(async () => {
      emitAction('show_canvas', { canvas });
    });
    expect(canvasOpen()).toBe(true);
    expect(roomState.roomViewProps?.computerOpen).toBe(false);
    await act(async () => roomState.canvasPanelProps?.onClose());
    expect(canvasOpen()).toBe(false);

    await act(async () => renderer!.unmount());
    vi.stubGlobal('document', undefined);
  });

  const renderCanvasRoom = async (mindroom: ClientConfig['mindroom'] = {}) => {
    vi.stubGlobal('document', { visibilityState: 'visible', hasFocus: () => true });
    roomState.clientConfig = {
      mindroom: {
        uiActions: { autoOpenFromHomeservers: ['example.org'] },
        canvas: { enabled: true },
        ...mindroom,
      },
    };
    roomState.members = [
      { membership: 'join', userId: '@mindroom_helper:example.org' },
      { membership: 'join', userId: '@alice:example.org' },
    ];
    roomState.search = '?threadId=%24thread';
    roomState.routedEvent = { getId: () => '$thread', isSending: () => false };
    const { Room } = await import('../Room');
    let renderer: ReturnType<typeof create> | undefined;
    await act(async () => {
      renderer = create(React.createElement(Room));
    });
    const view = () => JSON.stringify(renderer!.toJSON());
    return {
      canvasOpen: () => view().includes('mock-canvas-panel'),
      conversationShown: () => conversationShownIn(renderer!),
      rerender: () => act(async () => renderer!.update(React.createElement(Room))),
      showCanvas: () =>
        act(async () => {
          roomState.mxListeners.get('Room.timeline')?.(
            new MatrixEvent({
              event_id: '$canvas-room',
              room_id: room.roomId,
              sender: '@mindroom_helper:example.org',
              type: 'm.room.message',
              origin_server_ts: Date.now(),
              content: {
                msgtype: 'm.notice',
                body: 'Open this view.',
                'm.relates_to': { rel_type: 'm.thread', event_id: '$thread' },
                'io.mindroom.ui_action': {
                  version: 1,
                  action: 'show_canvas',
                  requester_id: '@alice:example.org',
                  agent_user_id: '@mindroom_helper:example.org',
                  room_id: room.roomId,
                  thread_id: '$thread',
                  canvas: { title: 'Choose', html: '<p></p>' },
                },
              },
            }),
            room,
            false,
            false,
            { liveEvent: true }
          );
        }),
      unmount: async () => {
        await act(async () => renderer!.unmount());
        vi.stubGlobal('document', undefined);
      },
    };
  };

  const listedCanvas = () =>
    new MatrixEvent({
      event_id: '$listed',
      room_id: '!room:example.org',
      sender: '@mindroom_helper:example.org',
      type: 'm.room.message',
      origin_server_ts: Date.now(),
      content: {
        msgtype: 'm.notice',
        body: 'Open this view.',
        'm.relates_to': { rel_type: 'm.thread', event_id: '$thread' },
        'io.mindroom.ui_action': {
          version: 1,
          action: 'show_canvas',
          requester_id: '@alice:example.org',
          agent_user_id: '@mindroom_helper:example.org',
          room_id: '!room:example.org',
          thread_id: '$thread',
          canvas: { title: 'Home', html: '<p></p>' },
        },
      },
    });

  it('opens the canvas the Canvases page asked for, filling the room', async () => {
    const canvas = listedCanvas();
    roomState.loadedEvents.set('$listed', canvas);
    const { requestCanvasOpen } = await import('../../canvas/useCanvasOpenRequest');
    requestCanvasOpen('!room:example.org', '$listed');
    const room = await renderCanvasRoom();
    await act(async () => undefined);
    expect(room.canvasOpen()).toBe(true);
    expect(roomState.canvasPanelProps?.event).toBe(canvas);
    expect(roomState.canvasPanelProps?.expanded).toBe(true);
    expect(room.conversationShown()).toBe(false);
    await room.unmount();
  });

  describe('the header canvas button', () => {
    const entry = (canvasId: string): CanvasListEntry => ({
      canvasId,
      roomId: '!room:example.org',
      threadId: '$thread',
      agentUserId: '@mindroom_helper:example.org',
      title: 'Home',
      createdTs: 1,
      revisionId: canvasId,
      updatedTs: 1,
      shared: false,
    });

    it('lists the conversation’s canvases and opens, marks and closes the chosen one', async () => {
      const canvas = listedCanvas();
      roomState.loadedEvents.set('$listed', canvas);
      roomState.conversationCanvases = [entry('$listed')];
      const view = await renderCanvasRoom();

      expect(roomState.conversationCanvasesFor.at(-1)).toEqual([mx, room.roomId, '$thread']);
      expect(roomState.roomViewProps?.canvases).toBe(roomState.conversationCanvases);
      expect(roomState.roomViewProps?.openCanvasId).toBeUndefined();

      await act(async () => roomState.roomViewProps?.onCanvasOpen?.('$listed'));
      expect(view.canvasOpen()).toBe(true);
      expect(roomState.canvasPanelProps?.event).toBe(canvas);
      expect(roomState.roomViewProps?.openCanvasId).toBe('$listed');

      await act(async () => roomState.roomViewProps?.onCanvasClose?.());
      expect(view.canvasOpen()).toBe(false);
      expect(roomState.roomViewProps?.openCanvasId).toBeUndefined();
      await view.unmount();
    });

    it('opens nothing, and fails nowhere, when the chosen canvas was deleted', async () => {
      mx.relations.mockResolvedValue({ originalEvent: null, events: [] });
      roomState.conversationCanvases = [entry('$deleted')];
      const view = await renderCanvasRoom();

      await act(async () => roomState.roomViewProps?.onCanvasOpen?.('$deleted'));

      expect(mx.relations).toHaveBeenCalled();
      expect(view.canvasOpen()).toBe(false);
      expect(roomState.roomViewProps?.openCanvasId).toBeUndefined();
      await view.unmount();
    });

    describe('when the canvas must be fetched', () => {
      const deferredRelations = () => {
        const pending: Array<(found: { originalEvent: MatrixEvent; events: [] }) => void> = [];
        mx.relations.mockImplementation(
          () =>
            new Promise((resolve) => {
              pending.push(resolve);
            })
        );
        return pending;
      };

      it('drops a canvas that arrives after the user switched to another conversation', async () => {
        const pending = deferredRelations();
        roomState.conversationCanvases = [entry('$listed')];
        const view = await renderCanvasRoom();

        await act(async () => roomState.roomViewProps?.onCanvasOpen?.('$listed'));
        expect(pending).toHaveLength(1);
        // Another thread of the same room, before the fetch answers.
        roomState.search = '?threadId=%24other';
        roomState.routedEvent = { getId: () => '$other', isSending: () => false };
        await view.rerender();
        await act(async () => pending[0]!({ originalEvent: listedCanvas(), events: [] }));

        expect(view.canvasOpen()).toBe(false);
        expect(roomState.roomViewProps?.openCanvasId).toBeUndefined();
        // Without the guard the late canvas would send the user back to its own thread instead.
        expect(navigateRoomThreadMock).not.toHaveBeenCalled();
        await view.unmount();
      });

      const olderCanvas = () => new MatrixEvent({ ...listedCanvas().event, event_id: '$older' });

      it.each([
        ['the panel’s Close button', () => roomState.canvasPanelProps?.onClose()],
        ['the header’s canvas button', () => roomState.roomViewProps?.onCanvasClose?.()],
      ])(
        'keeps the panel closed when %s closed it while the canvas loaded',
        async (_name, close) => {
          const pending = deferredRelations();
          roomState.loadedEvents.set('$listed', listedCanvas());
          roomState.conversationCanvases = [entry('$listed'), entry('$older')];
          const view = await renderCanvasRoom();
          await act(async () => roomState.roomViewProps?.onCanvasOpen?.('$listed'));
          expect(view.canvasOpen()).toBe(true);

          await act(async () => roomState.roomViewProps?.onCanvasOpen?.('$older'));
          expect(pending).toHaveLength(1);
          await act(async () => close());
          expect(view.canvasOpen()).toBe(false);
          await act(async () => pending[0]!({ originalEvent: olderCanvas(), events: [] }));

          expect(view.canvasOpen()).toBe(false);
          expect(roomState.roomViewProps?.openCanvasId).toBeUndefined();
          await view.unmount();
        }
      );

      it('leaves Members open when it was opened while the canvas loaded', async () => {
        const pending = deferredRelations();
        roomState.conversationCanvases = [entry('$older')];
        const view = await renderCanvasRoom();
        await act(async () => roomState.roomViewProps?.onCanvasOpen?.('$older'));
        roomState.drawer = true;
        await view.rerender();
        await act(async () => pending[0]!({ originalEvent: olderCanvas(), events: [] }));

        expect(view.canvasOpen()).toBe(false);
        expect(roomState.setPeopleDrawer).not.toHaveBeenCalled();
        await view.unmount();
      });

      it('leaves the computer open when it was opened while the canvas loaded', async () => {
        const pending = deferredRelations();
        roomState.conversationCanvases = [entry('$older')];
        const view = await renderCanvasRoom({
          computers: { apiUrl: 'https://computer.example.org' },
        });
        await act(async () => roomState.roomViewProps?.onCanvasOpen?.('$older'));
        await act(async () => roomState.roomViewProps?.onComputerToggle?.());
        expect(roomState.roomViewProps?.computerOpen).toBe(true);
        await act(async () => pending[0]!({ originalEvent: olderCanvas(), events: [] }));

        expect(view.canvasOpen()).toBe(false);
        expect(roomState.roomViewProps?.computerOpen).toBe(true);
        await view.unmount();
      });

      it('lets a later choice win over an earlier, slower fetch', async () => {
        const pending = deferredRelations();
        const slow = listedCanvas();
        const fast = new MatrixEvent({ ...listedCanvas().event, event_id: '$fast' });
        roomState.conversationCanvases = [entry('$slow'), entry('$fast')];
        const view = await renderCanvasRoom();

        await act(async () => roomState.roomViewProps?.onCanvasOpen?.('$slow'));
        await act(async () => roomState.roomViewProps?.onCanvasOpen?.('$fast'));
        expect(pending).toHaveLength(2);
        await act(async () => pending[1]!({ originalEvent: fast, events: [] }));
        expect(roomState.canvasPanelProps?.event).toBe(fast);
        await act(async () => pending[0]!({ originalEvent: slow, events: [] }));

        expect(roomState.canvasPanelProps?.event).toBe(fast);
        expect(roomState.roomViewProps?.openCanvasId).toBe('$fast');
        await view.unmount();
      });
    });

    it('lists no canvases when the deployment turns them off', async () => {
      roomState.clientConfig = { mindroom: { canvas: { enabled: false } } };
      roomState.conversationCanvases = [entry('$listed')];
      const { Room } = await import('../Room');
      let renderer: ReturnType<typeof create>;
      await act(async () => {
        renderer = create(React.createElement(Room));
      });

      expect(roomState.roomViewProps).toBeDefined();
      expect(roomState.roomViewProps?.canvases).toBeUndefined();
      await act(async () => renderer!.unmount());
    });
  });

  it('tells the header whether this conversation showed its computer', async () => {
    roomState.members = [
      { membership: 'join', userId: '@mindroom_helper:example.org', name: 'Helper' },
    ] as never;
    roomState.search = '?threadId=%24thread';
    roomState.computerShown = true;
    const { Room } = await import('../Room');
    let renderer: ReturnType<typeof create>;

    await act(async () => {
      renderer = create(React.createElement(Room));
    });

    expect(roomState.computerShownFor.at(-1)).toEqual([mx, room.roomId, '$thread']);
    expect(roomState.roomViewProps?.computerShown).toBe(true);
    roomState.computerShown = false;
    await act(async () => renderer.update(React.createElement(Room)));
    expect(roomState.roomViewProps?.computerShown).toBe(false);
    await act(async () => renderer!.unmount());
  });

  it('keeps a canvas open across breakpoints and closes it when Members opens', async () => {
    roomState.screenSize = 'Mobile';
    const room = await renderCanvasRoom();
    await room.showCanvas();
    expect(room.canvasOpen()).toBe(true);
    // Rotating a phone to the tablet layout switches to the saved Members setting, which may be on.
    roomState.screenSize = 'Tablet';
    roomState.drawer = true;
    await room.rerender();
    expect(room.canvasOpen()).toBe(true);
    // The header knows the canvas holds the side panel, and its Members button replaces it.
    expect(roomState.roomViewProps?.shownPanel).toBe('canvas');
    await act(async () => roomState.roomViewProps?.onCanvasClose?.());
    expect(room.canvasOpen()).toBe(false);
    expect(roomState.roomViewProps?.shownPanel).not.toBe('canvas');
    await room.unmount();
  });

  it('hides the conversation under a canvas on phones', async () => {
    roomState.screenSize = 'Mobile';
    const room = await renderCanvasRoom();
    expect(room.conversationShown()).toBe(true);
    await room.showCanvas();
    expect(room.canvasOpen()).toBe(true);
    expect(room.conversationShown()).toBe(false);
    await act(async () => roomState.canvasPanelProps?.onClose());
    expect(room.conversationShown()).toBe(true);
    await room.unmount();
  });

  it('opens enabled canvases in the native apps', async () => {
    const native = vi.spyOn(Capacitor, 'isNativePlatform').mockReturnValue(true);
    const room = await renderCanvasRoom();
    await room.showCanvas();
    expect(room.canvasOpen()).toBe(true);
    expect(roomState.canvasPanelProps).toBeDefined();
    native.mockRestore();
    await room.unmount();
  });

  it('keeps canvas requests passive when the deployment turns canvases off', async () => {
    vi.stubGlobal('document', { visibilityState: 'visible', hasFocus: () => true });
    roomState.clientConfig = {
      mindroom: {
        uiActions: { autoOpenFromHomeservers: ['example.org'] },
        canvas: { enabled: false },
      },
    };
    roomState.members = [
      { membership: 'join', userId: '@mindroom_helper:example.org' },
      { membership: 'join', userId: '@alice:example.org' },
    ];
    roomState.search = '?threadId=%24thread';
    roomState.routedEvent = { getId: () => '$thread', isSending: () => false };
    const { Room } = await import('../Room');
    let renderer: ReturnType<typeof create>;
    await act(async () => {
      renderer = create(React.createElement(Room));
    });
    await act(async () => {
      roomState.mxListeners.get('Room.timeline')?.(
        new MatrixEvent({
          event_id: '$canvas-off',
          room_id: room.roomId,
          sender: '@mindroom_helper:example.org',
          type: 'm.room.message',
          origin_server_ts: Date.now(),
          content: {
            msgtype: 'm.notice',
            body: 'Open this view.',
            'm.relates_to': { rel_type: 'm.thread', event_id: '$thread' },
            'io.mindroom.ui_action': {
              version: 1,
              action: 'show_canvas',
              requester_id: '@alice:example.org',
              agent_user_id: '@mindroom_helper:example.org',
              room_id: room.roomId,
              thread_id: '$thread',
              canvas: { title: 'Choose', html: '<p></p>' },
            },
          },
        }),
        room,
        false,
        false,
        { liveEvent: true }
      );
    });
    expect(JSON.stringify(renderer!.toJSON())).not.toContain('mock-canvas-panel');
    expect(roomState.canvasPanelProps).toBeUndefined();
    await act(async () => renderer!.unmount());
    vi.stubGlobal('document', undefined);
  });

  it('opens the configured computer panel only for exact joined agent identities', async () => {
    roomState.clientConfig = {
      mindroom: { computers: { apiUrl: 'https://computer.example.org' } },
    };
    roomState.members = [
      { membership: 'join', userId: '@mindroom_helper:example.org', name: 'Helper' },
      { membership: 'invite', userId: '@mindroom_invited:example.org', name: 'Invited' },
      { membership: 'join', userId: '@alice:example.org', name: 'Alice' },
    ] as never;
    roomState.search = '?threadId=%24thread';
    const { Room } = await import('../Room');
    let renderer: ReturnType<typeof create>;

    await act(async () => {
      renderer = create(React.createElement(Room));
    });
    expect(roomState.roomViewProps?.computerAvailable).toBe(true);

    await act(async () => roomState.roomViewProps?.onComputerToggle?.());

    expect(renderer!.root.findAllByType('mock-computer-panel' as never)).toHaveLength(1);
    expect(roomState.setPeopleDrawer).toHaveBeenCalledWith(false);
    expect(roomState.computerPanelProps).toMatchObject({
      agents: [{ userId: '@mindroom_helper:example.org', name: 'Helper' }],
      apiUrl: 'https://computer.example.org',
      roomId: '!room:example.org',
      threadId: '$thread',
    });
  });

  it('shows the computer as a resizable column, 672 px wide by default', async () => {
    roomState.clientConfig = {
      mindroom: { computers: { apiUrl: 'https://computer.example.org' } },
    };
    roomState.members = [{ membership: 'join', userId: '@mindroom_helper:example.org' }];
    roomState.search = '?threadId=%24thread';
    const { Room } = await import('../Room');
    let renderer: ReturnType<typeof create>;
    await act(async () => {
      renderer = create(React.createElement(Room));
    });
    await act(async () => roomState.roomViewProps?.onComputerToggle?.());
    expect(renderer!.root.findAllByType('mock-computer-panel' as never)).toHaveLength(1);

    const json = JSON.stringify(renderer!.toJSON());
    expect(json).toContain('"data-testid":"resizable-computer-panel"');
    expect(json).toContain('"role":"separator"');
    expect(json).toContain('"aria-label":"Resize computer panel"');
    expect(computerWrapper(renderer!).props.style).toEqual({ width: 672 });
    // The conversation and the panel are the only columns: no divider Line sits between them.
    expect((renderer!.toJSON() as { children: unknown[] }).children).toHaveLength(2);

    // Phones show the panel full screen: no box and no resize handle of its own, and the
    // screen stays connected (the panel is not remounted) as the viewport changes.
    roomState.screenSize = 'Mobile';
    await act(async () => renderer.update(React.createElement(Room)));
    expect(renderer!.root.findAllByType('mock-computer-panel' as never)).toHaveLength(1);
    expect(JSON.stringify(renderer!.toJSON())).not.toContain('"role":"separator"');
    expect(roomState.panelDisposals).toBe(0);

    roomState.screenSize = 'Desktop';
    await act(async () => renderer.update(React.createElement(Room)));
    expect(renderer!.root.findAllByProps({ role: 'separator' })).toHaveLength(1);
    expect(computerWrapper(renderer!).props.style).toEqual({ width: 672 });
    expect(roomState.panelDisposals).toBe(0);
    await act(async () => renderer!.unmount());
  });

  it("reads the computer's width from its own per-account storage key", async () => {
    roomState.clientConfig = {
      mindroom: { computers: { apiUrl: 'https://computer.example.org' } },
    };
    roomState.members = [{ membership: 'join', userId: '@mindroom_helper:example.org' }];
    roomState.search = '?threadId=%24thread';
    // This file runs in Node, which has no localStorage: give the panel a small in-memory one.
    const stored = new Map<string, string>([
      ['mindroom.computer.width:@alice:example.org', '800'],
      // Other panels' widths and other accounts' computer widths must not leak in.
      ['mindroom.computer.width:@bob:example.org', '500'],
      ['mindroom.canvas.width:@alice:example.org', '450'],
    ]);
    const originalStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => stored.get(key) ?? null,
      setItem: (key: string, value: string) => stored.set(key, value),
    });
    try {
      const { Room } = await import('../Room');
      let renderer: ReturnType<typeof create>;
      await act(async () => {
        renderer = create(React.createElement(Room));
      });
      await act(async () => roomState.roomViewProps?.onComputerToggle?.());
      expect(computerWrapper(renderer!).props.style).toEqual({ width: 800 });
      await act(async () => renderer!.unmount());
    } finally {
      if (originalStorage) Object.defineProperty(globalThis, 'localStorage', originalStorage);
      else Reflect.deleteProperty(globalThis, 'localStorage');
    }
  });

  it("an expanded computer takes the conversation's column without reconnecting", async () => {
    roomState.clientConfig = {
      mindroom: { computers: { apiUrl: 'https://computer.example.org' } },
    };
    roomState.members = [{ membership: 'join', userId: '@mindroom_helper:example.org' }];
    roomState.search = '?threadId=%24thread';
    const { Room } = await import('../Room');
    let renderer: ReturnType<typeof create>;
    await act(async () => {
      renderer = create(React.createElement(Room));
    });
    const roomViewShown = () => conversationShownIn(renderer!);
    await act(async () => roomState.roomViewProps?.onComputerToggle?.());
    expect(roomState.computerPanelProps?.expanded).toBe(false);
    expect(roomViewShown()).toBe(true);

    expect(computerWrapper(renderer!).props.style).toEqual({ width: 672 });
    expect(renderer!.root.findAllByProps({ role: 'separator' })).toHaveLength(1);

    await act(async () => roomState.computerPanelProps?.onToggleExpanded?.());
    expect(roomState.computerPanelProps?.expanded).toBe(true);
    expect(roomViewShown()).toBe(false);
    expect(roomState.panelDisposals).toBe(0);
    // The panel fills the room: full width and no resize handle.
    expect(computerWrapper(renderer!).props.style).toEqual({ width: '100%' });
    expect(renderer!.root.findAllByProps({ role: 'separator' })).toHaveLength(0);

    await act(async () => roomState.computerPanelProps?.onToggleExpanded?.());
    expect(roomState.computerPanelProps?.expanded).toBe(false);
    expect(roomViewShown()).toBe(true);
    expect(roomState.panelDisposals).toBe(0);
    expect(computerWrapper(renderer!).props.style).toEqual({ width: 672 });
    expect(renderer!.root.findAllByProps({ role: 'separator' })).toHaveLength(1);

    // Closing the computer forgets the expansion.
    await act(async () => roomState.computerPanelProps?.onToggleExpanded?.());
    await act(async () => roomState.computerPanelProps?.onClose?.());
    expect(roomViewShown()).toBe(true);
    await act(async () => roomState.roomViewProps?.onComputerToggle?.());
    expect(roomState.computerPanelProps?.expanded).toBe(false);
    expect(roomViewShown()).toBe(true);

    // Phones already show the computer full screen: no Expand toggle.
    roomState.screenSize = 'Mobile';
    await act(async () => renderer.update(React.createElement(Room)));
    expect(roomState.computerPanelProps?.onToggleExpanded).toBeUndefined();

    await act(async () => renderer!.unmount());
  });

  it("hides the conversation under the phone's full-screen computer without reconnecting", async () => {
    roomState.clientConfig = {
      mindroom: { computers: { apiUrl: 'https://computer.example.org' } },
    };
    roomState.members = [{ membership: 'join', userId: '@mindroom_helper:example.org' }];
    roomState.search = '?threadId=%24thread';
    roomState.screenSize = 'Mobile';
    const { Room } = await import('../Room');
    let renderer: ReturnType<typeof create>;
    await act(async () => {
      renderer = create(React.createElement(Room));
    });
    const roomViewShown = () => conversationShownIn(renderer!);
    const pressEscape = () => {
      vi.mocked(useKeyDown).mock.lastCall?.[1]({ key: 'Escape' } as KeyboardEvent);
    };
    expect(roomViewShown()).toBe(true);

    // The phone's computer covers the conversation, which must not mark messages read unseen,
    // on Escape either.
    await act(async () => roomState.roomViewProps?.onComputerToggle?.());
    expect(renderer!.root.findAllByType('mock-computer-panel' as never)).toHaveLength(1);
    expect(roomViewShown()).toBe(false);
    expect(roomState.panelDisposals).toBe(0);
    const marked = () =>
      vi.mocked(markThreadAsRead).mock.calls.length +
      vi.mocked(markRoomAndThreadsAsRead).mock.calls.length;
    vi.mocked(markThreadAsRead).mockClear();
    vi.mocked(markRoomAndThreadsAsRead).mockClear();
    pressEscape();
    expect(marked()).toBe(0);

    // Crossing the breakpoint keeps the same panel (and its stream) either way.
    roomState.screenSize = 'Desktop';
    await act(async () => renderer.update(React.createElement(Room)));
    expect(roomViewShown()).toBe(true);
    expect(renderer!.root.findAllByType('mock-computer-panel' as never)).toHaveLength(1);
    expect(roomState.panelDisposals).toBe(0);

    roomState.screenSize = 'Mobile';
    await act(async () => renderer.update(React.createElement(Room)));
    expect(roomViewShown()).toBe(false);
    expect(renderer!.root.findAllByType('mock-computer-panel' as never)).toHaveLength(1);
    expect(roomState.panelDisposals).toBe(0);

    // Closing the computer brings the conversation back, and Escape marks it read again.
    await act(async () => roomState.computerPanelProps?.onClose?.());
    expect(renderer!.root.findAllByType('mock-computer-panel' as never)).toHaveLength(0);
    expect(roomViewShown()).toBe(true);
    pressEscape();
    expect(marked()).toBe(1);
    await act(async () => renderer!.unmount());
  });

  it.each(['$root', '$reply'])(
    'routes continuation after canonical root %s resolves',
    async (resolvedRoot) => {
      roomState.clientConfig = {
        mindroom: { computers: { apiUrl: 'https://computer.example.org' } },
      };
      roomState.members = [{ membership: 'join', userId: '@mindroom_helper:example.org' }];
      roomState.search = '?threadId=%24reply';
      const { Room } = await import('../Room');
      let renderer: ReturnType<typeof create>;
      await act(async () => {
        renderer = create(React.createElement(Room));
      });
      await act(async () => roomState.roomViewProps?.onComputerToggle?.());
      expect(roomState.computerPanelProps?.continuationReady).toBe(false);
      roomState.routedEvent = {
        getId: () => '$reply',
        threadRootId: resolvedRoot,
        isSending: () => false,
      };
      const { RoomEvent } = await import('matrix-js-sdk');
      await act(async () =>
        roomState.listeners.get(RoomEvent.Timeline)?.(roomState.routedEvent, room, false, false)
      );
      expect(roomState.computerPanelProps?.threadId).toBe(resolvedRoot);
      expect(roomState.computerPanelProps?.continuationReady).toBe(true);
      await act(async () => renderer!.unmount());
    }
  );

  it.each(['agent', 'api'])(
    'restores Members and disposes Computer when %s availability vanishes',
    async (cause) => {
      roomState.drawer = true;
      roomState.clientConfig = {
        mindroom: { computers: { apiUrl: 'https://computer.example.org' } },
      };
      const members = [{ membership: 'join', userId: '@mindroom_helper:example.org' }];
      roomState.members = members;
      const { Room } = await import('../Room');
      let renderer: ReturnType<typeof create>;
      await act(async () => {
        renderer = create(React.createElement(Room));
      });
      await act(async () => roomState.roomViewProps?.onComputerToggle?.());
      expect(renderer!.root.findAllByProps({ 'aria-label': 'Members' })).toHaveLength(0);
      if (cause === 'agent') roomState.members = [];
      else
        roomState.clientConfig = {
          mindroom: { computers: { apiUrl: 'http://remote.example.org' } },
        };
      await act(async () => renderer!.update(React.createElement(Room)));
      expect(roomState.roomViewProps?.computerOpen).toBe(false);
      expect(roomState.panelDisposals).toBe(1);
      expect(renderer!.root.findAllByProps({ 'aria-label': 'Members' })).toHaveLength(1);
      roomState.members = members;
      roomState.clientConfig = {
        mindroom: { computers: { apiUrl: 'https://computer.example.org' } },
      };
      await act(async () => renderer!.update(React.createElement(Room)));
      expect(roomState.roomViewProps?.computerOpen).toBe(false);
      await act(async () => renderer!.unmount());
    }
  );

  it('closes the computer and ignores old control callbacks when the service changes', async () => {
    roomState.clientConfig = {
      mindroom: { computers: { apiUrl: 'https://computer.example.org' } },
    };
    roomState.members = [{ membership: 'join', userId: '@mindroom_helper:example.org' }];
    const { Room } = await import('../Room');
    let renderer: ReturnType<typeof create>;
    await act(async () => {
      renderer = create(React.createElement(Room));
    });
    await act(async () => roomState.roomViewProps?.onComputerToggle?.());
    const previousInteractionChange = roomState.computerPanelProps?.onInteractionChange;
    await act(async () =>
      previousInteractionChange?.({ locked: true, agentUserId: '@mindroom_helper:example.org' })
    );
    roomState.clientConfig = {
      mindroom: { computers: { apiUrl: 'https://other-computer.example.org' } },
    };
    await act(async () => renderer!.update(React.createElement(Room)));
    expect(roomState.roomViewProps?.computerOpen).toBe(false);
    expect(roomState.panelDisposals).toBe(1);
    await act(async () => roomState.roomViewProps?.onComputerToggle?.());
    expect(roomState.computerPanelProps?.apiUrl).toBe('https://other-computer.example.org');
    await act(async () =>
      previousInteractionChange?.({ locked: true, agentUserId: '@mindroom_helper:example.org' })
    );
    await act(async () => roomState.roomViewProps?.onComputerToggle?.());
    expect(roomState.roomViewProps?.computerOpen).toBe(false);
    await act(async () => renderer!.unmount());
  });

  it('closes an open computer panel when the routed thread changes', async () => {
    roomState.clientConfig = {
      mindroom: { computers: { apiUrl: 'https://computer.example.org' } },
    };
    roomState.members = [
      { membership: 'join', userId: '@mindroom_helper:example.org', name: 'Helper' },
    ] as never;
    const { Room } = await import('../Room');
    let renderer: ReturnType<typeof create>;

    await act(async () => {
      renderer = create(React.createElement(Room));
    });
    await act(async () => roomState.roomViewProps?.onComputerToggle?.());
    expect(renderer!.root.findAllByType('mock-computer-panel' as never)).toHaveLength(1);

    roomState.search = '?threadId=%24new-thread';
    await act(async () => renderer!.update(React.createElement(Room)));

    expect(renderer!.root.findAllByType('mock-computer-panel' as never)).toHaveLength(0);
    expect(roomState.computerPanelThreads).toEqual([undefined]);
    await act(async () => renderer!.unmount());
  });

  it('ignores computer callbacks from a previous visit to the same conversation', async () => {
    roomState.clientConfig = {
      mindroom: { computers: { apiUrl: 'https://computer.example.org' } },
    };
    roomState.search = '?threadId=%24thread';
    roomState.routedEvent = { getId: () => '$thread', isSending: () => false };
    roomState.members = [
      { membership: 'join', userId: '@alice:example.org' },
      { membership: 'join', userId: '@mindroom_helper:example.org' },
    ];
    const { Room } = await import('../Room');
    const { makeUiEvent } = await import('../../ui-actions/testUtils');
    const { ChatUiActionContext } = await import('../../ui-actions/ChatUiActionProvider');
    roomState.uiProbe = function UiProbe() {
      roomState.activateUiAction = React.useContext(ChatUiActionContext)?.activate;
      return null;
    };
    let renderer: ReturnType<typeof create>;
    await act(async () => {
      renderer = create(React.createElement(Room));
    });
    await act(async () => roomState.roomViewProps?.onComputerToggle?.());
    const previousInteractionChange = roomState.computerPanelProps?.onInteractionChange;
    roomState.search = '?threadId=%24other';
    await act(async () => renderer!.update(React.createElement(Room)));
    roomState.search = '?threadId=%24thread';
    await act(async () => renderer!.update(React.createElement(Room)));
    expect(roomState.roomViewProps?.computerOpen).toBe(false);
    await act(async () => roomState.roomViewProps?.onComputerToggle?.());
    await act(async () =>
      previousInteractionChange?.({ agentUserId: '@mindroom_helper:example.org', locked: true })
    );
    await act(async () =>
      roomState.activateUiAction?.(makeUiEvent({ action: 'open_panel', panel: 'members' }))
    );
    expect(roomState.roomViewProps?.computerOpen).toBe(false);
    expect(roomState.setPeopleDrawer).toHaveBeenCalledWith(true);
    await act(async () => renderer!.unmount());
  });

  it('opens a historical UI action from classic view in its originating thread', async () => {
    roomState.viewMode = 'classic';
    roomState.clientConfig = {
      mindroom: { computers: { apiUrl: 'https://computer.example.org' } },
    };
    roomState.members = [
      { membership: 'join', userId: '@alice:example.org' },
      { membership: 'join', userId: '@mindroom_helper:example.org' },
    ];
    const { Room } = await import('../Room');
    const { makeUiEvent } = await import('../../ui-actions/testUtils');
    const { ChatUiActionContext } = await import('../../ui-actions/ChatUiActionProvider');
    roomState.uiProbe = function UiProbe() {
      roomState.activateUiAction = React.useContext(ChatUiActionContext)?.activate;
      return null;
    };
    let renderer: ReturnType<typeof create>;
    await act(async () => {
      renderer = create(React.createElement(Room));
    });
    await act(async () => roomState.activateUiAction?.(makeUiEvent()));
    expect(roomState.setViewMode).toHaveBeenCalledWith('threaded');
    expect(navigateRoomThreadMock).toHaveBeenCalledWith(room.roomId, '$thread');
    roomState.search = '?threadId=%24thread';
    roomState.routedEvent = { getId: () => '$thread', isSending: () => false };
    await act(async () => renderer!.update(React.createElement(Room)));
    expect(navigateRoomMock).not.toHaveBeenCalled();
    expect(roomState.computerPanelProps).toMatchObject({
      requestedAgent: { userId: '@mindroom_helper:example.org' },
      threadId: '$thread',
    });
    await act(async () => renderer!.unmount());
  });

  it('leaves an explicit thread in the URL untouched', async () => {
    roomState.search = '?threadId=%24explicit';
    const { Room } = await import('../Room');

    await act(async () => {
      create(React.createElement(Room));
    });

    expect(navigateRoomThreadMock).not.toHaveBeenCalled();
    expect(navigateRoomMock).not.toHaveBeenCalled();
  });

  it('does not navigate when returning to a room after leaving a thread', async () => {
    roomState.search = '?threadId=%24opened';
    const { Room } = await import('../Room');

    let renderer: ReturnType<typeof create>;
    await act(async () => {
      renderer = create(React.createElement(Room));
    });

    roomState.search = '';

    await act(async () => {
      renderer!.update(React.createElement(Room));
    });

    expect(navigateRoomThreadMock).not.toHaveBeenCalled();
    expect(navigateRoomMock).not.toHaveBeenCalled();
  });

  it('drops a thread from recent threads when it fails to load', async () => {
    roomState.search = '?threadId=%24saved';
    const { Room } = await import('../Room');

    await act(async () => {
      create(React.createElement(Room));
    });

    await act(async () => {
      roomState.roomViewProps?.onThreadLoadError?.('$saved');
    });

    expect(removeRecentThreadMock).toHaveBeenCalledWith('!room:example.org', '$saved');
    expect(navigateRoomMock).not.toHaveBeenCalled();
  });

  it('does not render a duplicate room header around RoomView in non-call rooms', async () => {
    const { Room } = await import('../Room');
    let renderer: ReturnType<typeof create>;

    await act(async () => {
      renderer = create(React.createElement(Room));
    });

    expect(renderer!.root.findAllByType('mock-room-view' as never)).toHaveLength(1);
    expect(renderer!.root.findAllByType('mock-room-view-header' as never)).toHaveLength(0);
  });
});
