/* eslint-disable react/prop-types */
import React from 'react';
import type { Atom } from 'jotai';
import {
  applyParsedThreadFilterQuery,
  parseThreadFilterQuery,
} from '../../event-store/threads/threadFilterDsl';
import {
  Direction,
  RoomEvent,
  ThreadEvent,
  type MatrixEvent,
  type SyncStateData,
} from 'matrix-js-sdk';
import { Editor } from 'slate';
import { act, create as baseCreate } from 'react-test-renderer';
import { afterEach, beforeEach, vi } from 'vitest';
import {
  createDefaultThreadFilterState,
  cycleSortMode,
} from '../../event-store/threads/roomThreadOverviewModel';
import {
  clearThreadOpenSeedSnapshotsForTests,
  getThreadOpenSeedSnapshot,
  saveThreadOpenSeedSnapshot,
} from '../../event-store/cache/threadOpenSeedCache';
import {
  createBackfillScheduler,
  createEnginePersistFacade,
  SyncEngineProvider,
  type SyncEngine,
} from '../../event-store/engine';
import type { useThreadAwareTimelineRefresh } from '../useThreadAwareTimelineRefresh';
import type { ScrollAnchorMemory } from '../../ui/scrollAnchorMemory';
import type { RenderMessageContent } from '../../messages/content/RenderMessageContent';

const {
  passthrough,
  scrollType,
  roomThreadOverviewType,
  roomIntroType,
  compactPlaceholderType,
  directRoomState,
  aliveFn,
  reactionOrEditEventMock,
  inSameDayMock,
  timeDayMonthYearMock,
  isMembershipChangedMock,
  matrixClientMock,
  mentionClickMock,
  navigatePathMock,
  navigateRoomMock,
  navigateRoomThreadMock,
  openUserRoomProfileMock,
  threadRenderStateMock,
  threadLastActivityTsMapMock,
  threadStreamingStateMock,
  threadResolutionMapMock,
  stateEventsByTypeMock,
  powerLevelsContextMock,
  roomThreadListThreadsMock,
  ignoredUsersMock,
  roomUnreadState,
  scrollToItemMock,
  scrollToElementMock,
  retryPaginationMock,
  loadCachedRoomEventsBeforeMock,
  loadCachedRoomPaginationTokenMock,
  loadLatestCachedRoomEventsMock,
  loadCachedThreadSummariesMock,
  saveRoomEventsToCacheMock,
  saveCachedThreadSummaryMock,
  isScrollNearBottomMock,
  isTimelineAtLiveEndMock,
  virtualPaginatorState,
  roomTimelineVirtualizerState,
  settingsState,
  pluginRowHiddenMock,
  messageContentMock,
} = vi.hoisted(() => ({
  passthrough: 'div',
  // The mocked components render as these host tags, which React's element types don't list.
  scrollType: 'room-timeline-scroll' as React.ElementType,
  roomThreadOverviewType: 'room-thread-overview' as React.ElementType,
  roomIntroType: 'room-intro' as React.ElementType,
  compactPlaceholderType: 'compact-placeholder' as React.ElementType,
  directRoomState: { value: false },
  aliveFn: () => true,
  reactionOrEditEventMock: vi.fn<(event: MatrixEvent) => boolean>(() => false),
  inSameDayMock: vi.fn<(ts1: number, ts2: number) => boolean>(() => true),
  timeDayMonthYearMock: vi.fn<(ts: number) => string>(() => 'time'),
  isMembershipChangedMock: vi.fn(() => false),
  matrixClientMock: {
    decryptEventIfNeeded: vi.fn<(event: MatrixEvent) => Promise<void>>(),
    fetchRelations: vi.fn(),
    fetchRoomEvent: vi.fn(),
    getCrypto: vi.fn<() => object | undefined>(),
    // Each test's event mapper reads the raw event shape it feeds the mapper.
    getEventMapper: vi.fn<() => (rawEvent: never) => unknown>(
      () => (rawEvent: unknown) => rawEvent
    ),
    getEventTimeline: vi.fn(),
    getHomeserverUrl: vi.fn(() => 'https://example.org'),
    getRoom: vi.fn(() => null),
    getSafeUserId: vi.fn(() => '@alice:example.org'),
    getSyncState: vi.fn(() => 'SYNCING'),
    getSyncStateData: vi.fn<() => SyncStateData | null>(() => null),
    getThreadTimeline: vi.fn(),
    getUserId: vi.fn(() => '@alice:example.org'),
    on: vi.fn(),
    off: vi.fn(),
    paginateEventTimeline: vi.fn(),
    processAggregatedTimelineEvents: vi.fn(),
    removeListener: vi.fn(),
    relations: vi.fn(),
  },
  mentionClickMock: vi.fn(),
  navigatePathMock: vi.fn(),
  navigateRoomMock: vi.fn(),
  navigateRoomThreadMock: vi.fn(),
  openUserRoomProfileMock: vi.fn(),
  threadRenderStateMock: {
    threadEventIndexMapRef: { current: new Map() },
    threadEvents: [] as unknown[],
    // The thread's own rows without a fork's prefix; the rows themselves when left unset.
    ownThreadEvents: undefined as ReturnType<typeof makeEvent>[] | undefined,
    // In a fork draft, the row of its fork point, the last row shown.
    forkPointIndex: undefined as number | undefined,
    threadInitialRenderMode: 'live',
    setSupplementalThreadEvents: vi.fn(),
    resetThreadRenderState: vi.fn(),
  },
  threadLastActivityTsMapMock: new Map<string, number>(),
  threadStreamingStateMock: new Map<string, boolean>(),
  threadResolutionMapMock: new Map<
    string,
    { isResolved: boolean; tags: Record<string, unknown> | null }
  >(),
  stateEventsByTypeMock: new Map<string, unknown[]>(),
  // The room's power levels the timeline reads from its context.
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-assertion -- the types do not check without it
  powerLevelsContextMock: { levels: {} as Record<string, unknown> },
  roomThreadListThreadsMock: [] as Array<{ id?: string; rootEvent?: unknown }>,
  ignoredUsersMock: [] as string[],
  roomUnreadState: { value: false },
  scrollToItemMock: vi.fn(),
  scrollToElementMock: vi.fn(),
  retryPaginationMock: vi.fn(),
  loadCachedRoomEventsBeforeMock: vi.fn<
    () => Promise<{ events: unknown[]; hasMoreBefore: boolean; beforeToken?: string | null }>
  >(async () => ({ events: [], hasMoreBefore: false })),
  loadCachedRoomPaginationTokenMock: vi.fn<() => Promise<string | null | undefined>>(
    async () => undefined
  ),
  loadLatestCachedRoomEventsMock: vi.fn<
    () => Promise<{ events: unknown[]; hasMoreBefore: boolean; beforeToken?: string | null }>
  >(async () => ({ events: [], hasMoreBefore: false })),
  loadCachedThreadSummariesMock: vi.fn(async () => new Map()),
  saveRoomEventsToCacheMock: vi.fn(async () => undefined),
  saveCachedThreadSummaryMock: vi.fn(async () => undefined),
  isScrollNearBottomMock: vi.fn(
    (_metrics?: { scrollHeight: number; scrollTop: number; clientHeight: number }) => true
  ),
  isTimelineAtLiveEndMock: vi.fn(() => true),
  settingsState: {
    prefetchDepth: 300,
    showHiddenEvents: false,
    urlPreview: false,
    encUrlPreview: false,
  },
  // What a row draws as its message content, by its event ID; nothing by default.
  messageContentMock: {
    render: undefined as
      | ((
          eventId: string,
          props: React.ComponentProps<typeof RenderMessageContent>
        ) => React.ReactNode)
      | undefined,
  },
  // The plugins' test of a row they hide (useMessageRowHidden); none by default.
  pluginRowHiddenMock: {
    test: undefined as
      ((event: { eventId?: string; content: Record<string, unknown> }) => boolean) | undefined,
  },
  virtualPaginatorState: {
    lastOptions: undefined as
      | {
          count: number;
          range: { start: number; end: number };
          onRangeChange: (range: { start: number; end: number }) => void;
          onEnd?: (backwards: boolean) => Promise<void> | void;
        }
      | undefined,
    callCount: 0,
    renderItems: true,
  },
  roomTimelineVirtualizerState: {
    lastOptions: undefined as
      | {
          count: number;
          estimateSize?: (index?: number) => number;
          getItemKey?: (index: number) => unknown;
          scrollMargin?: number;
          initialOffset?: number | ((instance: { getTotalSize: () => number }) => number);
        }
      | undefined,
    virtualIndexes: undefined as number[] | undefined,
    onResizeItem: undefined as ((index: number, size: number) => boolean) | undefined,
    totalSize: undefined as number | undefined,
    // The row at the reader's top. Like virtual-core's offset lookup, it
    // follows that row's index across renders; without it there is none.
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-assertion -- the types do not check without it
    firstVisibleKey: undefined as unknown,
    // The mock instance of the current test tree (mutant audit 2026-07-07:
    // the drop-path pins call the component-installed
    // shouldAdjustScrollPositionOnItemSizeChange hook directly).
    lastInstance: undefined as Record<string, unknown> | undefined,
    cancelScrollMock: vi.fn(),
    measureElementMock: vi.fn(),
    scrollToEndMock: vi.fn(),
    scrollToIndexMock: vi.fn(),
    scrollToOffsetMock: vi.fn(),
    getOffsetForIndexMock: vi.fn(),
    setOptionsMock: vi.fn(),
  },
}));

const mountedRenderers = new Set<ReturnType<typeof baseCreate>>();
const create: typeof baseCreate = ((...args: Parameters<typeof baseCreate>) => {
  const renderer = baseCreate(...args);
  mountedRenderers.add(renderer);
  return renderer;
}) as typeof baseCreate;

vi.mock(
  '../../triggers/useRoomTriggers',
  () => import('../../triggers/useRoomTriggers.test.shared')
);

vi.mock('../../approvals/ThreadApprovalControls', () => ({ ApprovalHistory: () => null }));

vi.mock('folds', async (importOriginal) => {
  const actual = await importOriginal<typeof import('folds')>();

  return {
    ...actual,
    Badge: passthrough,
    Box: passthrough,
    Chip: passthrough,
    ContainerColor: {},
    Icon: passthrough,
    Icons: {
      ArrowBottom: 'ArrowBottom',
      ArrowTop: 'ArrowTop',
      ChevronBottom: 'ChevronBottom',
      ChevronTop: 'ChevronTop',
      Code: 'Code',
      Search: 'Search',
    },
    Line: passthrough,
    Scroll: scrollType,
    Text: passthrough,
    as: () => passthrough,
    color: {
      ...actual.color,
      Success: {
        ...actual.color.Success,
        Main: '#0a0',
      },
      Warning: {
        ...actual.color.Warning,
        ContainerLine: '#aa0',
      },
    },
    config: {
      ...actual.config,
      space: {
        ...actual.config.space,
        S200: '8px',
        S400: '16px',
        S600: '24px',
        S700: '28px',
      },
    },
    toRem: (value: number) => `${value}rem`,
  };
});

vi.mock('../../matrix/hooks/useMatrixClient', () => ({
  useMatrixClient: () => matrixClientMock,
  useOptionalMatrixClient: () => matrixClientMock,
}));

vi.mock('../../lib/hooks/useAlive', () => ({
  useAlive: () => aliveFn,
}));

vi.mock('../../matrix/hooks/useMediaAuthentication', () => ({
  useMediaAuthentication: () => false,
}));

vi.mock('../../preferences/useSetting', () => ({
  useSetting: (_atom: unknown, key: string) => {
    switch (key) {
      case 'messageLayout':
        return ['Compact'];
      case 'messageSpacing':
        return ['400'];
      case 'dateFormatString':
        return ['MMM D'];
      case 'prefetchDepth':
        return [settingsState.prefetchDepth];
      case 'showHiddenEvents':
        return [settingsState.showHiddenEvents];
      case 'urlPreview':
        return [settingsState.urlPreview];
      case 'encUrlPreview':
        return [settingsState.encUrlPreview];
      default:
        return [false];
    }
  },
}));

vi.mock('../../preferences/settings', () => ({
  MessageLayout: {
    Compact: 'Compact',
    Bubble: 'Bubble',
    Modern: 'Modern',
  },
  settingsAtom: {},
}));

vi.mock('../../event-store/engine/prefetchSettings', () => ({
  prefetchSettingsAtom: {},
}));

vi.mock('../../matrix/hooks/useRoom', () => ({
  useIsDirectRoom: () => directRoomState.value,
}));

vi.mock('../../matrix/hooks/useIgnoredUsers', () => ({
  useIgnoredUsers: () => ignoredUsersMock,
}));

// These timelines do not mount the cross-room index, even when they list a schedule.
const roomEntriesStub = vi.hoisted(() => ({ atom: Symbol('room entries'), entries: new Map() }));
vi.mock('../../threads/cross-room/roomThreadEntries', () => ({
  noEntriesAtom: roomEntriesStub.atom,
  roomEntriesAtom: () => roomEntriesStub.atom,
}));

vi.mock('jotai', async (importOriginal) => {
  const actual = await importOriginal<typeof import('jotai')>();
  const empty: never[] = [];
  const writeAtom = vi.fn();
  return {
    ...actual,
    useAtomValue: (value: unknown, options?: Parameters<typeof actual.useAtomValue>[1]) => {
      if (options?.store) return actual.useAtomValue(value as Atom<unknown>, options);
      return value === roomEntriesStub.atom ? roomEntriesStub.entries : empty;
    },
    useSetAtom: () => writeAtom,
  };
});

vi.mock('../../matrix/hooks/usePowerLevels', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../matrix/hooks/usePowerLevels')>()),
  usePowerLevelsContext: () => powerLevelsContextMock.levels,
}));

vi.mock('../../matrix/hooks/useRoomCreators', () => ({
  useRoomCreators: () => new Set(),
}));

vi.mock('../../matrix/hooks/useRoomPermissions', () => ({
  useRoomPermissions: () => ({
    action: () => true,
    event: () => true,
    stateEvent: () => true,
  }),
  getRoomPermissionsAPI: () => ({
    action: () => true,
    event: () => true,
    stateEvent: () => true,
  }),
}));

vi.mock('../../matrix/state/useUnread', () => ({
  useRoomUnread: () => roomUnreadState.value,
}));

vi.mock('../../navigation/useRoomNavigate', () => {
  const roomNavigateMock = {
    navigatePath: navigatePathMock,
    navigateRoom: navigateRoomMock,
    navigateRoomThread: navigateRoomThreadMock,
    roomPath: (roomId: string, eventId?: string) =>
      eventId ? `/home/${roomId}/${eventId}` : `/home/${roomId}`,
  };
  return { useRoomNavigate: () => roomNavigateMock };
});

vi.mock('../../messages/useMentionClickHandler', () => ({
  useMentionClickHandler: () => mentionClickMock,
}));

vi.mock('../../navigation/useUserRoomProfileState', () => ({
  useOpenUserRoomProfile: () => openUserRoomProfileMock,
}));

vi.mock('../../matrix/hooks/useSpace', () => ({
  useSpaceOptionally: () => undefined,
}));

vi.mock('../../emoji/useImagePackRooms', () => {
  const rooms: never[] = [];
  return { useImagePackRooms: () => rooms };
});

vi.mock('../../messages/useMemberEventParser', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../messages/useMemberEventParser')>()),
  useMemberEventParser: () => () => undefined,
}));

vi.mock('../useVirtualPaginator', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../useVirtualPaginator')>()),
  useVirtualPaginator: (options: {
    count: number;
    range: { start: number; end: number };
    onRangeChange: (range: { start: number; end: number }) => void;
  }) => {
    virtualPaginatorState.callCount += 1;
    virtualPaginatorState.lastOptions = options;
    return {
      getItems: () =>
        virtualPaginatorState.renderItems
          ? Array.from(
              { length: Math.max(options.range.end - options.range.start, 0) },
              (_, index) => options.range.start + index
            )
          : [],
      scrollToItem: scrollToItemMock,
      scrollToElement: scrollToElementMock,
      retryPagination: retryPaginationMock,
      observeBackAnchor: vi.fn(),
      observeFrontAnchor: vi.fn(),
    };
  },
}));

vi.mock('../../ui/VirtualTile', () => ({
  VirtualTile: React.forwardRef<
    HTMLDivElement,
    {
      children?: React.ReactNode;
      style?: React.CSSProperties;
      virtualItem?: {
        index: number;
        size?: number;
        start?: number;
      };
    }
  >(({ children, style, virtualItem }, ref) =>
    // Match VirtualTile's placement so ledger tests see its inline top.
    React.createElement(
      'div',
      {
        ref,
        'data-virtual-index': virtualItem?.index,
        'data-virtual-size': virtualItem?.size,
        style: { top: virtualItem?.start, ...style },
      },
      children
    )
  ),
}));

vi.mock('@tanstack/react-virtual', () => {
  // The real useVirtualizer returns ONE stable instance for the component's
  // lifetime (useState-backed). The mock must match, otherwise effects that
  // list the virtualizer in their deps re-run on every render in tests but
  // not in production — which has already masked two real production bugs in
  // dep-gated timeline effects.
  // Keyed on the single shared harness state, so ALL useVirtualizer callers in
  // a test tree share one instance and one options ref. Safe while RoomTimeline
  // is the only consumer in these trees; a second consumer would silently
  // clobber __optionsRef each render — key per-consumer if that ever happens.
  const instances = new WeakMap<object, Record<string, unknown>>();
  return {
    useVirtualizer: (options: {
      count: number;
      estimateSize?: (index?: number) => number;
      getItemKey?: (index: number) => unknown;
      getScrollElement?: () => {
        scrollTo?: (opts: ScrollToOptions) => void;
        scrollHeight?: number;
      } | null;
      scrollMargin?: number;
    }) => {
      roomTimelineVirtualizerState.lastOptions = options;
      const [, renderRange] = React.useReducer((revision: number) => revision + 1, 0);
      const latestOptionsRef = { current: options, renderRange };
      const key = roomTimelineVirtualizerState as unknown as object;
      let instance = instances.get(key) as
        (Record<string, unknown> & { __optionsRef: typeof latestOptionsRef }) | undefined;
      if (instance) {
        Object.assign(instance.__optionsRef, latestOptionsRef);
        instance.options = options;
        roomTimelineVirtualizerState.lastInstance = instance;
        return instance;
      }
      const optionsRef = latestOptionsRef;
      instance = {
        __optionsRef: optionsRef,
        get scrollElement() {
          return optionsRef.current.getScrollElement?.() ?? null;
        },
        // The real instance exposes mutable `options`, an in-place
        // `setOptions`, and a per-key measured-size Map; the ledger
        // settle calls setOptions({...options, scrollMargin: 0}) inside
        // its atomic block, and the old mock's missing setOptions threw
        // an ignored unhandled rejection on EVERY healthy settle — which
        // also made settle-ordering mutants pass by accident (mutant
        // audit 2026-07-07, harness wart + survivor 6a/6b).
        options,
        setOptions: (next: typeof options) => {
          roomTimelineVirtualizerState.setOptionsMock(next);
          instance!.options = next;
        },
        itemSizeCache: new Map(),
        // No row is measured here, so none is in the cache of measured elements, and the rows
        // the list laid out are not kept.
        elementsCache: new Map(),
        measurementsCache: [],
        getVirtualItemForOffset: (offset: number) => {
          const opts = optionsRef.current;
          const { firstVisibleKey } = roomTimelineVirtualizerState;
          if (firstVisibleKey === undefined) return undefined;
          for (let index = 0; index < opts.count; index += 1) {
            if ((opts.getItemKey?.(index) ?? index) === firstVisibleKey) {
              return { index, start: offset };
            }
          }
          return undefined;
        },
        getTotalSize: () => {
          const opts = optionsRef.current;
          const estimatedSize = opts.estimateSize?.() ?? 100;
          return roomTimelineVirtualizerState.totalSize ?? opts.count * estimatedSize;
        },
        getVirtualItems: () => {
          const opts = optionsRef.current;
          const estimatedSize = opts.estimateSize?.() ?? 100;
          const virtualIndexes =
            roomTimelineVirtualizerState.virtualIndexes ??
            Array.from({ length: opts.count }, (_value, index) => index);
          return virtualIndexes
            .filter((index) => index >= 0 && index < opts.count)
            .map((index) => ({
              end: (index + 1) * estimatedSize,
              index,
              key: opts.getItemKey?.(index) ?? index,
              lane: 0,
              size:
                (instance!.itemSizeCache as Map<unknown, number>).get(
                  opts.getItemKey?.(index) ?? index
                ) ??
                opts.estimateSize?.(index) ??
                100,
              start: index * estimatedSize,
            }));
        },
        measureElement: (node: Element | null) =>
          roomTimelineVirtualizerState.measureElementMock(node),
        // Mirrors virtual-core: a resized row keeps its new size in the size cache.
        resizeItem: (index: number, size: number) => {
          const opts = optionsRef.current;
          (instance!.itemSizeCache as Map<unknown, number>).set(
            opts.getItemKey?.(index) ?? index,
            size
          );
          if (roomTimelineVirtualizerState.onResizeItem?.(index, size)) optionsRef.renderRange();
        },
        // virtual-core reads the row index from `data-index`; node mocks have none.
        indexFromElement: (node: Element) => {
          const value = node.getAttribute?.('data-index');
          const index = value == null ? Number.NaN : Number(value);
          return Number.isInteger(index) ? index : -1;
        },
        cancelScroll: (...args: unknown[]) =>
          roomTimelineVirtualizerState.cancelScrollMock(...args),
        scrollToEnd: (opts?: { behavior?: 'auto' | 'smooth' }) => {
          roomTimelineVirtualizerState.scrollToEndMock(opts);
          const el = optionsRef.current.getScrollElement?.();
          el?.scrollTo?.({
            top: el.scrollHeight ?? 0,
            behavior: opts?.behavior === 'smooth' ? 'smooth' : 'instant',
          });
        },
        scrollToIndex: (...args: unknown[]) =>
          roomTimelineVirtualizerState.scrollToIndexMock(...args),
        scrollToOffset: (...args: unknown[]) =>
          roomTimelineVirtualizerState.scrollToOffsetMock(...args),
        // Mirrors virtual-core's [offset, align] tuple; the spy records the
        // call, the estimate math supplies a deterministic offset unless a
        // test overrides the spy's return value.
        getOffsetForIndex: (index: number, align?: string) => {
          const spied = roomTimelineVirtualizerState.getOffsetForIndexMock(index, align);
          if (spied !== undefined) return spied;
          const opts = optionsRef.current;
          const estimatedSize = opts.estimateSize?.() ?? 100;
          return [index * estimatedSize, align ?? 'start'] as const;
        },
      };
      instances.set(key, instance);
      roomTimelineVirtualizerState.lastInstance = instance;
      return instance;
    },
  };
});

vi.mock('../../lib/hooks/useIntersectionObserver', () => ({
  getIntersectionObserverEntry: () => undefined,
  useIntersectionObserver: vi.fn(),
}));

vi.mock('../../lib/hooks/useDebounce', () => ({
  useDebounce: (fn: (...args: unknown[]) => unknown) => fn,
}));

vi.mock('../../lib/hooks/useDocumentFocusChange', () => ({
  useDocumentFocusChange: vi.fn(),
}));

vi.mock('../../matrix/hooks/useStateEvents', () => {
  const empty: never[] = [];
  return {
    useStateEvents: (_room: unknown, eventType: string) =>
      stateEventsByTypeMock.get(eventType) ?? empty,
  };
});
vi.mock('../../matrix/hooks/useStateEvent', () => ({
  useStateEvent: (_room: unknown, eventType: string, key?: string | null) => {
    const events = stateEventsByTypeMock.get(eventType);
    if (key === null) return undefined;
    if (key === undefined) return events?.[0];
    return events?.find((event) => (event as MatrixEvent).getStateKey() === key);
  },
}));
vi.mock('../../threads/usePinnedThreadEvents', () => {
  const empty: never[] = [];
  return { usePinnedThreadEvents: () => empty };
});

vi.mock('../../lib/hooks/useKeyDown', () => ({
  useKeyDown: vi.fn(),
}));

vi.mock('react-i18next', async (importOriginal) => {
  const { translateFromEn } = await import('../../../test/utils/i18n');
  return {
    ...(await importOriginal<typeof import('react-i18next')>()),
    useTranslation: () => ({ t: translateFromEn, i18n: { resolvedLanguage: 'en' } }),
    Trans: ({ i18nKey }: { i18nKey: string }) => i18nKey,
  };
});

vi.mock('../../messages/html/react-custom-html-parser', () => ({
  LINKIFY_OPTS: {},
  factoryRenderLinkifyWithMention: (renderMention: (href: string) => unknown) => renderMention,
  getReactCustomHtmlParser: (
    _client: unknown,
    roomId: string,
    params: Record<string, unknown>
  ) => ({ roomId, ...params }),
  makeMentionCustomProps: (onClick: unknown) => ({ onClick }),
  renderMatrixMention: (_client: unknown, roomId: string, href: string, customProps: unknown) => ({
    roomId,
    href,
    customProps,
  }),
}));

vi.mock('../../rich-text/CustomHtml.css', () => ({
  Code: 'Code',
}));

vi.mock('../RoomTimeline.css', () => ({
  ExpandAllToggle: 'ExpandAllToggle',
  ForkDraftPrefixRow: 'ForkDraftPrefixRow',
  FloatingAction: 'FloatingAction',
  JumpToLatestButton: 'JumpToLatestButton',
  JumpToLatestFloat: 'JumpToLatestFloat',
  JumpToLatestLabel: 'JumpToLatestLabel',
  TimelineFloat: () => 'TimelineFloat',
}));

vi.mock('../TimelineMinimap.css', () => ({
  MinimapContainer: 'MinimapContainer',
  MinimapBody: 'MinimapBody',
  MinimapRail: 'MinimapRail',
  MinimapStrip: {
    Rest: 'MinimapStripRest',
    Near: 'MinimapStripNear',
    Close: 'MinimapStripClose',
    Active: 'MinimapStripActive',
  },
  MinimapPreviewCard: 'MinimapPreviewCard',
  MinimapPreviewMeta: 'MinimapPreviewMeta',
  MinimapPreviewTitle: 'MinimapPreviewTitle',
  MinimapPreviewBody: 'MinimapPreviewBody',
}));

vi.mock('../../matrix/matrix', () => ({
  getMxIdLocalPart: (userId: string) => userId.match(/^@([^:]+):/)?.[1] ?? userId,
  // Agent checks compare the server part of a sender's ID with the reader's.
  getMxIdServer: (userId: string) => userId.match(/^@[^:]+:(.+)$/)?.[1],
}));

vi.mock('../../matrix/room', async (importOriginal) => ({
  findPlacedEvent: (await importOriginal<typeof import('../../matrix/room')>()).findPlacedEvent,
  splitUserIdSuffix: (await importOriginal<typeof import('../../matrix/room')>()).splitUserIdSuffix,
  getStateEvent: () => undefined,
  canEditEvent: () => false,
  decryptAllTimelineEvent: vi.fn(),
  getEditedEvent: (_eventId: string, event: { __editedEvent?: unknown }) => event.__editedEvent,
  getEditStreamFinishTs: (edit: { getTs: () => number }) => edit.getTs(),
  getEventReactions: (
    timelineSet?: {
      relations?: {
        getChildEventsForEvent?: (eventId: string, relType: string, eventType: string) => unknown;
      };
    },
    eventId?: string
  ) =>
    eventId
      ? timelineSet?.relations?.getChildEventsForEvent?.(eventId, 'm.annotation', 'm.reaction')
      : undefined,
  getLatestMessageContent: (
    event?: { getContent?: () => Record<string, unknown> | undefined },
    editedEvent?: { getContent?: () => Record<string, unknown> | undefined }
  ) => editedEvent?.getContent?.() ?? event?.getContent?.(),
  getLatestEdit: (_target: unknown, edits: Array<{ getTs: () => number }>) =>
    edits.reduce((latest, edit) => (edit.getTs() >= latest!.getTs() ? edit : latest), edits[0]),
  getMemberDisplayName: () => 'Alice',
  hasUndecryptedNewerEdit: () => false,
  getPendingEdits: (_eventId: string, event: { __pendingEdits?: unknown[] }) =>
    event.__pendingEdits ?? [],
  isHiddenReferenceEvent: () => false,
  isMembershipChanged: isMembershipChangedMock,
  reactionOrEditEvent: reactionOrEditEventMock,
  trimReplyFromBody: (body: string) => body,
}));

vi.mock('../../messages/content/MsgTypeRenderers', () => ({
  MSticker: passthrough,
  hasTextFilePreview: (content: { info?: { mimetype?: string } }) =>
    content.info?.mimetype === 'text/plain',
}));
vi.mock('../../messages/reply/Reply', () => ({
  Reply: passthrough,
}));
vi.mock('../../messages/Time', () => ({
  Time: passthrough,
}));
vi.mock('../../messages/layout/layout', () => ({
  MessageBase: passthrough,
}));
vi.mock('../../messages/content/FallbackContent', () => ({
  MessageUnsupportedContent: passthrough,
  MessageNotDecryptedContent: passthrough,
  MessageBrokenContent: passthrough,
}));
vi.mock('../../messages/content/ImageContent', () => ({
  ImageContent: passthrough,
}));

vi.mock('../../messages/ThreadIndicator', () => ({
  ThreadIndicator: passthrough,
}));

vi.mock('../../messages/thread-summary/ThreadSummaryCard', () => ({
  ThreadSummaryCard: passthrough,
}));

vi.mock('../../messages/thread-summary/ThreadSummaryMarker.css', () => ({
  Marker: 'Marker',
  MarkerTrigger: 'MarkerTrigger',
  MarkerDetails: 'MarkerDetails',
  MarkerSettingsLink: 'MarkerSettingsLink',
}));

vi.mock('../../messages/reactions/Reactions', () => ({
  Reactions: passthrough,
}));

vi.mock('../../messages/Message', () => ({
  Message: ({ children, ...props }: { children?: React.ReactNode; [key: string]: unknown }) =>
    React.createElement(
      passthrough,
      {
        ...props,
        eventId:
          typeof props['data-message-id'] === 'string' ? props['data-message-id'] : props.eventId,
      },
      children
    ),
  Event: passthrough,
}));

vi.mock('../RoomIntro', () => ({
  RoomIntro: roomIntroType,
}));

// Which rows the plugins hide (MessageRenderer.hidden) is `pluginRowHiddenMock`'s, none unless a
// test sets one; the real module would load the plugins' translations, and the app's i18n setup.
vi.mock('../../plugins/messageRenderers', () => ({
  useMessageRowHidden: () => pluginRowHiddenMock.test,
  pickRenderer: () => undefined,
  useMessageRenderer: () => undefined,
}));

vi.mock('../../messages/content/RenderMessageContent', () => ({
  RenderMessageContent: (props: React.ComponentProps<typeof RenderMessageContent>) =>
    React.createElement(
      passthrough,
      props,
      messageContentMock.render?.(props.eventId ?? '', props)
    ),
}));

vi.mock('../CollapsibleMessage', async () => {
  const ReactImport = await import('react');

  return {
    CollapsibleMessageStateProvider: passthrough,
    CollapsibleMessage: ({
      children,
      collapseMode = 'default',
    }: {
      children:
        | React.ReactNode
        | ((state: { expanded: boolean; loadFullContent: boolean }) => React.ReactNode);
      collapseMode?: string;
    }) =>
      ReactImport.createElement(
        passthrough,
        undefined,
        typeof children === 'function'
          ? children({ expanded: collapseMode !== 'default', loadFullContent: true })
          : children
      ),
  };
});

vi.mock('../../ui/media/Media', () => ({
  Image: passthrough,
}));

vi.mock('../../messages/viewers/ImageViewer', () => ({
  ImageViewer: passthrough,
}));

vi.mock('../../notifications/readReceipts', () => ({
  markMainTimelineAsRead: vi.fn(),
  markRoomAndThreadsAsRead: vi.fn(),
  markThreadAsRead: vi.fn(),
}));

vi.mock('../../lib/dom', () => ({
  editableActiveElement: () => null,
  scrollToBottom: vi.fn(),
}));

vi.mock('../../lib/time', () => ({
  inSameDay: inSameDayMock,
  minuteDifference: () => 0,
  timeDayMonthYear: timeDayMonthYearMock,
  today: () => false,
  yesterday: () => false,
}));

vi.mock('../../editor/utils', () => ({
  createMentionElement: () => ({}),
  isEmptyEditor: () => true,
  moveCursor: vi.fn(),
}));

vi.mock('../../composer/roomInputDrafts', () => ({
  composerReplyDraftAtom: () => ({}),
}));

vi.mock('../../matrix/state/roomToParents', () => ({
  roomToParentsAtom: {},
}));

vi.mock('../../matrix/state/roomToUnread', () => ({
  roomToUnreadAtom: {},
}));

vi.mock('../../event-store/threads/threadUtils', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../event-store/threads/threadUtils')>()),
  findThreadRootEvent: (room: { findEventById?: (id: string) => unknown }, id: string) =>
    room.findEventById?.(id),
  buildThreadReplyCountMap: (
    events: Array<{ getId(): string | undefined; threadRootId?: string }>
  ) => {
    const counts = new Map<string, number>();
    events.forEach((event) => {
      const eventId = event.getId();
      const { threadRootId } = event;
      if (!eventId || !threadRootId || eventId === threadRootId) return;
      counts.set(threadRootId, (counts.get(threadRootId) ?? 0) + 1);
    });
    return counts;
  },
  buildVisibleThreadParticipantMap: (
    events: Array<{
      getId(): string | undefined;
      getSender?(): string | undefined;
      getType?(): string | undefined;
      threadRootId?: string;
    }>,
    maxParticipants = 3
  ) => {
    const participants = new Map<string, string[]>();
    [...events].reverse().forEach((event) => {
      const eventId = event.getId();
      const senderId = event.getSender?.();
      const { threadRootId } = event;
      if (
        !eventId ||
        !threadRootId ||
        eventId === threadRootId ||
        !senderId ||
        event.getType?.() === 'com.mindroom.thread.tag'
      ) {
        return;
      }
      const current = participants.get(threadRootId) ?? [];
      if (current.includes(senderId) || current.length >= maxParticipants) return;
      participants.set(threadRootId, [...current, senderId]);
    });
    return participants;
  },
  buildVisibleThreadReplyCountMap: (
    events: Array<{
      getId(): string | undefined;
      getType?(): string | undefined;
      threadRootId?: string;
    }>
  ) => {
    const counts = new Map<string, number>();
    events.forEach((event) => {
      const eventId = event.getId();
      const { threadRootId } = event;
      if (
        !eventId ||
        !threadRootId ||
        eventId === threadRootId ||
        event.getType?.() === 'com.mindroom.thread.tag'
      ) {
        return;
      }
      counts.set(threadRootId, (counts.get(threadRootId) ?? 0) + 1);
    });
    return counts;
  },
  eventBelongsToThread: (
    event: { getId(): string | undefined; threadRootId?: string },
    threadId: string
  ) => event.getId() === threadId || event.threadRootId === threadId,
  isVisibleThreadTextMessageEventType: (eventType?: string) =>
    eventType === 'm.room.message' || eventType === 'm.room.encrypted',
  isVisibleThreadReplyEvent: (event: {
    getId(): string | undefined;
    getType?(): string | undefined;
    threadRootId?: string;
  }) => {
    const eventId = event.getId();
    return (
      !!eventId &&
      !!event.threadRootId &&
      eventId !== event.threadRootId &&
      event.getType?.() !== 'com.mindroom.thread.tag'
    );
  },
  getPreferredVisibleThreadReplyEvents: (
    thread:
      | {
          events?: Array<{
            getId(): string | undefined;
            getType?(): string | undefined;
            threadRootId?: string;
          }>;
          timeline?: Array<{
            getId(): string | undefined;
            getType?(): string | undefined;
            threadRootId?: string;
          }>;
        }
      | null
      | undefined
  ) => {
    const replyEvents = thread?.events?.length
      ? thread.events
      : thread?.timeline?.length
        ? thread.timeline
        : (thread?.events ?? thread?.timeline ?? []);
    return replyEvents.filter(
      (event) =>
        !!event.getId() &&
        !!event.threadRootId &&
        event.getId() !== event.threadRootId &&
        event.getType?.() !== 'com.mindroom.thread.tag'
    );
  },
  getLatestRenderableVisibleThreadReplyEvent: (
    replyEvents: Array<{
      getContent?: () => Record<string, unknown> | undefined;
      getType?(): string | undefined;
    }>
  ) => {
    for (let i = replyEvents.length - 1; i >= 0; i -= 1) {
      const body = replyEvents[i]!.getContent?.()?.body;
      if (typeof body === 'string' && body.trim().length > 0) {
        return replyEvents[i];
      }
    }
    return undefined;
  },
  hasLoadedThreadReplyEvents: (
    thread:
      | {
          events?: unknown[];
          timeline?: unknown[];
        }
      | null
      | undefined
  ) => {
    if (thread?.events && thread.events.length > 0) return true;
    return !!thread?.timeline && thread.timeline.length > 0;
  },
  getVisibleThreadMessageCount: (
    thread:
      | {
          length?: number;
          events?: Array<{
            getId(): string | undefined;
            getType?(): string | undefined;
            threadRootId?: string;
          }>;
          timeline?: Array<{
            getId(): string | undefined;
            getType?(): string | undefined;
            threadRootId?: string;
          }>;
        }
      | null
      | undefined,
    fallbackMessageCount?: number
  ) => {
    const replyEvents = thread?.events?.length
      ? thread.events
      : thread?.timeline?.length
        ? thread.timeline
        : (thread?.events ?? thread?.timeline ?? []);
    const visibleReplies = replyEvents.filter(
      (event) =>
        !!event.getId() &&
        !!event.threadRootId &&
        event.getId() !== event.threadRootId &&
        event.getType?.() !== 'com.mindroom.thread.tag'
    );
    if (visibleReplies.length > 0) return visibleReplies.length;
    if ((thread?.events?.length ?? 0) > 0 || (thread?.timeline?.length ?? 0) > 0) return 0;
    if (typeof thread?.length === 'number' && thread.length > 0) return thread.length;
    if (typeof fallbackMessageCount === 'number' && fallbackMessageCount > 0) {
      return fallbackMessageCount;
    }
    return 0;
  },
  getEventPreviewContent: (
    event:
      | {
          getContent?: () => Record<string, unknown> | undefined;
        }
      | undefined
  ) => event?.getContent?.(),
  getVisibleThreadEventBodyPreviewText: (
    event:
      | {
          getContent?: () => Record<string, unknown> | undefined;
        }
      | undefined
  ) => {
    const body = event?.getContent?.()?.body;
    return typeof body === 'string' && body.trim().length > 0 ? body.trim() : undefined;
  },
  getVisibleThreadParticipantIds: (
    thread:
      | {
          events?: Array<{
            getId(): string | undefined;
            getSender?(): string | undefined;
            getType?(): string | undefined;
            threadRootId?: string;
          }>;
          timeline?: Array<{
            getId(): string | undefined;
            getSender?(): string | undefined;
            getType?(): string | undefined;
            threadRootId?: string;
          }>;
        }
      | null
      | undefined,
    threadRootEvent?: { getSender?(): string | undefined },
    maxParticipants = 3
  ) => {
    const participantIds: string[] = [];
    const seenParticipantIds = new Set<string>();
    const replyEvents = thread?.events?.length
      ? thread.events
      : thread?.timeline?.length
        ? thread.timeline
        : (thread?.events ?? thread?.timeline ?? []);

    for (
      let i = replyEvents.length - 1;
      i >= 0 && participantIds.length < maxParticipants;
      i -= 1
    ) {
      const event = replyEvents[i]!;
      const senderId = event.getSender?.();
      if (
        !event.getId() ||
        !event.threadRootId ||
        event.getId() === event.threadRootId ||
        event.getType?.() === 'com.mindroom.thread.tag' ||
        !senderId ||
        seenParticipantIds.has(senderId)
      ) {
        continue;
      }
      seenParticipantIds.add(senderId);
      participantIds.push(senderId);
    }

    const rootSenderId = threadRootEvent?.getSender?.();
    if (
      participantIds.length < maxParticipants &&
      rootSenderId &&
      !seenParticipantIds.has(rootSenderId)
    ) {
      participantIds.push(rootSenderId);
    }

    return participantIds;
  },
  isThreadReplyEvent: (eventId: string, threadRootId?: string) =>
    !!threadRootId && threadRootId !== eventId,
}));

vi.mock('../../matrix/protocol/threadSummary', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../matrix/protocol/threadSummary')>();
  return {
    ...actual,
    buildThreadSummaryMap: () => new Map(),
    getThreadSummaryEventInfo: () => undefined,
  };
});

vi.mock('../useThreadRenderState', () => ({
  useThreadRenderState: () => ({
    ...threadRenderStateMock,
    ownThreadEvents: threadRenderStateMock.ownThreadEvents ?? threadRenderStateMock.threadEvents,
    ownThreadEventIndexMapRef: threadRenderStateMock.ownThreadEvents
      ? {
          current: new Map(
            threadRenderStateMock.ownThreadEvents.map((event, index) => [event.getId(), index])
          ),
        }
      : threadRenderStateMock.threadEventIndexMapRef,
    threadEventIndexMap: threadRenderStateMock.threadEventIndexMapRef.current,
  }),
}));

// ISSUE-207 P2.3: eventRepository imports thread APIs directly from
// `./cacheStore` (the shim modules are gone), so the mock target is
// the cacheStore barrel. `loadLatestCachedThreadSummaryInfo` was dead
// code and is no longer exported.
vi.mock('../../event-store/cache/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../event-store/cache/db')>();
  const saveThreadEventsToCache = vi.fn(
    async (..._args: Parameters<typeof actual.saveThreadEventsToCache>) => undefined
  );
  return {
    ...actual,
    getThreadCursorAnchor: vi.fn((rawEvent?: { event_id?: string; origin_server_ts?: number }) =>
      rawEvent?.event_id
        ? {
            eventId: rawEvent.event_id,
            ts: rawEvent.origin_server_ts ?? 0,
          }
        : undefined
    ),
    loadCachedThreadEventsBefore: vi.fn(async () => ({ events: [], hasMoreBefore: false })),
    loadLatestCachedThreadEvents: vi.fn(async () => ({ events: [], hasMoreBefore: false })),
    loadLatestCachedThreadEventsBatch: vi.fn(
      async (_sessionId, _roomId, threadIds: string[]) =>
        new Map(threadIds.map((threadId) => [threadId, { events: [], hasMoreBefore: false }]))
    ),
    normalizeCachedThreadEvents: (events: unknown[]) => events,
    saveThreadEventsToCache,
    saveThreadEventsToCacheCommitted: vi.fn(
      async (...args: Parameters<typeof actual.saveThreadEventsToCacheCommitted>) => {
        await saveThreadEventsToCache(...args);
        return true;
      }
    ),
    loadCachedThreadSummaries: loadCachedThreadSummariesMock,
    saveCachedThreadSummaries: vi.fn(async () => undefined),
    saveCachedThreadSummary: saveCachedThreadSummaryMock,
    loadCachedRoomEventsBefore: loadCachedRoomEventsBeforeMock,
    loadCachedRoomPaginationToken: loadCachedRoomPaginationTokenMock,
    loadLatestCachedRoomEvents: loadLatestCachedRoomEventsMock,
    saveRoomEventsToCache: saveRoomEventsToCacheMock,
  };
});

vi.mock('../../event-store/timeline/threadPaginationUtils', () => ({
  findEarliestLoadedThreadReplyByCacheOrder: () => undefined,
  reconcileThreadBackwardPagination: vi.fn(),
}));

vi.mock('../../event-store/cache/eventCacheEditUtils', async (importOriginal) => ({
  applyCachedRedactions: (
    await importOriginal<typeof import('../../event-store/cache/eventCacheEditUtils')>()
  ).applyCachedRedactions,
  aggregateCachedRelationEvents: vi.fn(),
  collectRedactedRelationTargetsFromLookup: vi.fn(() => []),
  hydrateCachedEvents: vi.fn(() => []),
  // Like the serializer below, which keeps every edit.
  isStandaloneSameSenderReplace: () => false,
  reconcileRelationEventsWithAggregation: vi.fn(),
  serializeEventsForCache: (
    _room: unknown,
    events: Array<{
      event?: Record<string, unknown>;
      getId?(): string | undefined;
      getTs?(): number;
      getContent?(): Record<string, unknown>;
    }>
  ) =>
    events.map(
      (event) =>
        event.event ?? {
          content: event.getContent?.() ?? {},
          event_id: event.getId?.(),
          origin_server_ts: event.getTs?.() ?? 0,
        }
    ),
}));

vi.mock('../../event-store/timeline/timelineScrollUtils', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../event-store/timeline/timelineScrollUtils')>();
  return {
    ...actual,
    isScrollNearBottom: isScrollNearBottomMock,
    isTimelineAtLiveEnd: isTimelineAtLiveEndMock,
    shouldAutoScrollThreadOnLiveEvent: () => false,
  };
});

vi.mock('../../event-store/threads/threadEditBackfill', () => ({
  hasLikelyIncompleteStreamingBody: (value: unknown) =>
    typeof value === 'string' && /^thinking(?:\.{3}|…)(?:\s*⋯)?$/i.test(value.trim()),
  markThreadEditBackfillAttempted: vi.fn(),
  shouldFetchThreadEditBackfill: () => false,
}));

vi.mock('../../threads/overview/RoomThreadOverview', () => ({
  RoomThreadOverview: roomThreadOverviewType,
}));

vi.mock('../../threads/overview/CompactRoomView', () => ({
  CompactRoomView: compactPlaceholderType,
}));

// These timeline fixtures use SDK stand-ins. The standalone reader's cache and network
// lifecycle is tested with real SDK Rooms in useRoomStandaloneRoots.test.tsx.
vi.mock('../../threads/overview/useRoomStandaloneRoots', () => {
  const settled = {
    standaloneRoots: [],
    loading: false,
    settled: true,
    hasMore: false,
    loadMore: vi.fn(),
  };
  return { useRoomStandaloneRoots: () => settled };
});

vi.mock('../../threads/overview/useRoomThreadList', () => {
  const empty: never[] = [];
  return {
    useRoomThreadList: (
      room: { getThreads?: () => Array<{ id?: string; rootEvent?: unknown }> } | undefined,
      enabled = true
    ) => ({
      threads: enabled
        ? roomThreadListThreadsMock.length > 0
          ? roomThreadListThreadsMock
          : (room?.getThreads?.() ?? empty)
        : empty,
    }),
  };
});

vi.mock('../../event-store/threads/useThreadLastActivityTs', () => ({
  getThreadLastActivityTs: (_room: unknown, threadRootId: string) =>
    threadLastActivityTsMapMock.get(threadRootId) ?? 0,
}));

vi.mock('../../event-store/threads/useThreadStreamingState', () => ({
  getThreadStreamingState: (_room: unknown, threadRootId: string) =>
    threadStreamingStateMock.get(threadRootId) ?? false,
  useThreadStreamingState: () => false,
  isEventStreaming: () => false,
}));

vi.mock('../../threads/tags/useRoomThreadTags', () => ({
  useCanToggleThreadTags: () => false,
  useRoomThreadResolutionMap: () => threadResolutionMapMock,
}));

// Node-only timeline tests need browser stand-ins. Leave jsdom intact for real message bodies.
if (typeof document === 'undefined') {
  vi.stubGlobal('window', {
    addEventListener: vi.fn(),
    dispatchEvent: vi.fn(),
    removeEventListener: vi.fn(),
    setTimeout: (...args: Parameters<typeof setTimeout>) => globalThis.setTimeout(...args),
    clearTimeout: (...args: Parameters<typeof clearTimeout>) => globalThis.clearTimeout(...args),
    matchMedia: vi.fn(() => ({
      matches: false,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })),
    history: {
      state: {},
      replaceState: vi.fn(),
    },
    location: {
      pathname: '/',
      search: '',
      hash: '',
    },
    navigator: {
      platform: 'MacIntel',
    },
  });

  vi.stubGlobal('document', {
    hasFocus: () => true,
  });

  vi.stubGlobal('navigator', {
    platform: 'MacIntel',
  });

  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    callback(0);
    return 0;
  });

  vi.stubGlobal('cancelAnimationFrame', vi.fn());

  vi.stubGlobal('getComputedStyle', () => ({ scrollPaddingTop: '0px' }));
}

const makeEvent = (
  eventId: string,
  opts: {
    roomId?: string;
    sender?: string;
    ts?: number;
    type?: string;
    content?: Record<string, unknown>;
    isThreadRoot?: boolean;
    threadRootId?: string;
    relation?: { rel_type?: string; event_id?: string };
    /** The event it genuinely replies to (`m.in_reply_to`). */
    replyTo?: string;
    /** Decrypted: its type is the clear one, but it came encrypted. */
    encrypted?: boolean;
    associatedId?: string;
    stateKey?: string;
    unsigned?: Record<string, unknown>;
    isRedacted?: boolean;
    isRedaction?: boolean;
    isSending?: boolean;
    txnId?: string;
  } = {}
) => {
  let unsigned: Record<string, unknown> = opts.unsigned ?? {};
  const localTimestamp =
    typeof unsigned.age === 'number' ? Date.now() - unsigned.age : (opts.ts ?? 0);
  return {
    event: { event_id: eventId, origin_server_ts: opts.ts ?? 0 },
    isThreadRoot: opts.isThreadRoot ?? false,
    threadRootId: opts.threadRootId,
    getAssociatedId: () => opts.associatedId,
    getContent: () => opts.content ?? { body: eventId },
    getPrevContent: () => ({}),
    getOriginalContent: () => opts.content ?? { body: eventId },
    getWireContent: () => opts.content ?? { body: eventId },
    getId: () => eventId,
    getRelation: () => opts.relation,
    replyEventId: opts.replyTo,
    getRedactionEvent: () => undefined,
    getRoomId: () => opts.roomId ?? '!room:example.org',
    getSender: () => opts.sender ?? '@alice:example.org',
    getServerAggregatedRelation: () => undefined,
    getStateKey: () => opts.stateKey,
    getTs: () => opts.ts ?? 0,
    localTimestamp,
    getLocalAge: () => Date.now() - localTimestamp,
    getTxnId: () => opts.txnId,
    getType: () => opts.type ?? 'm.room.message',
    isEncrypted: () => opts.encrypted ?? opts.type === 'm.room.encrypted',
    getUnsigned: () => unsigned,
    setUnsigned: (next: Record<string, unknown>) => {
      unsigned = next;
    },
    isSending: () => opts.isSending ?? false,
    isRedacted: () => opts.isRedacted ?? false,
    isRedaction: () => opts.isRedaction ?? false,
    makeRedacted: vi.fn(),
    makeReplaced: vi.fn(),
    replacingEvent: () => undefined,
  };
};

const makeCachedRoomEvent = (eventId: string, ts = 0) => ({
  event_id: eventId,
  origin_server_ts: ts,
});

const makeTimeline = (
  events: ReturnType<typeof makeEvent>[] = [],
  opts: {
    backwardToken?: string | null;
    forwardToken?: string | null;
  } = {}
) => {
  const paginationTokens = {
    backward: opts.backwardToken ?? null,
    forward: opts.forwardToken ?? null,
  };

  return {
    __paginationTokens: paginationTokens,
    getEvents: () => events,
    getNeighbouringTimeline: () => null,
    getPaginationToken: (direction: Direction) =>
      direction === Direction.Backward ? paginationTokens.backward : paginationTokens.forward,
    getRoomId: () => '!room:example.org',
    setPaginationToken: vi.fn((token: string | null, direction: Direction) => {
      if (direction === Direction.Backward) {
        paginationTokens.backward = token;
        return;
      }
      paginationTokens.forward = token;
    }),
  };
};

const makeRoom = ({
  roomId = '!room:example.org',
  joinedMembers = [],
  liveEvents = [],
  liveTimeline,
  timelinesByEventId = new Map<string, ReturnType<typeof makeTimeline>>(),
  findEventById,
  threads = [],
}: {
  roomId?: string;
  liveEvents?: ReturnType<typeof makeEvent>[];
  liveTimeline?: ReturnType<typeof makeTimeline>;
  timelinesByEventId?: Map<string, ReturnType<typeof makeTimeline>>;
  findEventById?: (eventId: string) => ReturnType<typeof makeEvent> | undefined;
  joinedMembers?: string[];
  threads?: Array<{ id?: string; rootEvent?: ReturnType<typeof makeEvent> | undefined }>;
} = {}) => {
  const roomLiveTimeline = liveTimeline ?? makeTimeline(liveEvents);
  const currentLiveEvents = roomLiveTimeline.getEvents();
  const getEventFromTimelines = (eventId: string) =>
    currentLiveEvents.find((event) => event.getId() === eventId) ??
    Array.from(timelinesByEventId.values())
      .flatMap((timeline) => timeline.getEvents())
      .find((event) => event.getId() === eventId);
  const timelineSet = {
    findEventById: getEventFromTimelines,
    getLiveTimeline: () => roomLiveTimeline,
    getTimelineForEvent: (eventId: string) =>
      currentLiveEvents.some((event) => event.getId() === eventId)
        ? roomLiveTimeline
        : timelinesByEventId.get(eventId),
  };
  (
    roomLiveTimeline as ReturnType<typeof makeTimeline> & {
      getTimelineSet?: () => typeof timelineSet;
    }
  ).getTimelineSet = () => timelineSet;
  timelinesByEventId.forEach((timeline) => {
    (
      timeline as ReturnType<typeof makeTimeline> & {
        getTimelineSet?: () => typeof timelineSet;
      }
    ).getTimelineSet = () => timelineSet;
  });
  const listeners = new Map<string | symbol, Set<(...args: unknown[]) => void>>();
  const createThread = vi.fn(
    (
      threadId: string,
      rootEvent: ReturnType<typeof makeEvent> | undefined,
      events: ReturnType<typeof makeEvent>[] = []
    ) => {
      const existingThread = threads.find((thread) => thread.id === threadId);
      if (existingThread) return existingThread;

      const threadEvents = [...events];
      const threadLiveTimeline = makeTimeline(threadEvents);
      const threadTimelineSet = {
        addEventsToTimeline: (
          incoming: ReturnType<typeof makeEvent>[],
          _backwards: boolean,
          _state: boolean,
          timeline: ReturnType<typeof makeTimeline>,
          token: string | null
        ) => {
          incoming.forEach((event) => {
            if (!threadEvents.some((existing) => existing.getId() === event.getId()))
              threadEvents.unshift(event);
          });
          timeline.setPaginationToken(token, Direction.Backward);
        },
        getLiveTimeline: () => threadLiveTimeline,
        getTimelines: () => [threadLiveTimeline],
        getTimelineForEvent: (eventId: string) =>
          threadEvents.some((event) => event.getId() === eventId) ? threadLiveTimeline : undefined,
      };
      Object.assign(threadLiveTimeline, { getTimelineSet: () => threadTimelineSet });
      const thread = {
        id: threadId,
        rootEvent,
        events: threadEvents,
        initialEventsFetched: false,
        initialize: vi.fn(() => undefined),
        replayEvents: [] as ReturnType<typeof makeEvent>[] | null,
        timeline: threadEvents,
        get length() {
          return threadEvents.length;
        },
        setEventMetadata: vi.fn(),
        flushPendingTimelineReset: vi.fn(),
        addEvents: vi.fn((newEvents: ReturnType<typeof makeEvent>[], toStart: boolean) => {
          if (toStart) {
            threadEvents.unshift(...newEvents);
            return;
          }
          threadEvents.push(...newEvents);
        }),
        getUnfilteredTimelineSet: () => threadTimelineSet,
        lastReply: () => threadEvents.at(-1) ?? null,
        on: vi.fn(),
        removeListener: vi.fn(),
      };
      threads.push(thread);
      return thread;
    }
  );

  return {
    __listeners: {
      get: (event: string | symbol) => {
        const handlers = listeners.get(event);
        return (
          handlers && ((...args: unknown[]) => handlers.forEach((handler) => handler(...args)))
        );
      },
    },
    addEventsToTimeline: vi.fn(),
    addLiveEvents: vi.fn(async (events: ReturnType<typeof makeEvent>[]) => {
      currentLiveEvents.push(...events);
    }),
    createThread,
    roomId,
    client: {
      getUserId: () => '@alice:example.org',
    },
    findEventById: findEventById ?? ((eventId: string) => getEventFromTimelines(eventId)),
    getEventReadUpTo: (): string | null | undefined => undefined,
    getLiveTimeline: () => roomLiveTimeline,
    getJoinedMembers: () => joinedMembers.map((userId) => ({ userId })),
    getMember: (userId: string) => ({ name: userId }),
    membersLoaded: () => true,
    getThread: (threadId: string) => threads.find((thread) => thread.id === threadId) ?? null,
    getThreads: () => threads,
    getUnfilteredTimelineSet: () => timelineSet,
    hasEncryptionStateEvent: () => false,
    eventShouldLiveIn: () => ({ shouldLiveInRoom: true, shouldLiveInThread: false }),
    partitionThreadedEvents: (events: ReturnType<typeof makeEvent>[]) => [events, [], []],
    processThreadRoots: vi.fn(),
    relations: {
      aggregateChildEvent: vi.fn(),
    },
    on: vi.fn((event, handler) => {
      const handlers = listeners.get(event) ?? new Set();
      handlers.add(handler);
      listeners.set(event, handlers);
    }),
    removeListener: vi.fn((event, handler) => {
      const handlers = listeners.get(event);
      handlers?.delete(handler);
      if (!handlers?.size) listeners.delete(event);
    }),
  };
};

const flushAsyncWork = async (cycles = 5) => {
  for (let index = 0; index < cycles; index += 1) {
    await Promise.resolve();
  }
};

const waitForCondition = async (condition: () => boolean, cycles = 500) => {
  for (let index = 0; index < cycles; index += 1) {
    if (condition()) return;
    await flushAsyncWork(1);
  }

  throw new Error('Condition not reached in time');
};

const emitClientSync = (current = 'SYNCING', previous = 'SYNCING', data?: SyncStateData) => {
  const syncHandler = matrixClientMock.on.mock.calls.find(([event]) => event === 'sync')?.[1] as
    ((currentState: string, previousState: string, data?: SyncStateData) => void) | undefined;
  syncHandler?.(current, previous, data);
};

beforeEach(() => {
  vi.clearAllMocks();
  clearThreadOpenSeedSnapshotsForTests();
  threadRenderStateMock.threadEventIndexMapRef.current = new Map();
  threadRenderStateMock.threadEvents = [];
  threadRenderStateMock.ownThreadEvents = undefined;
  threadRenderStateMock.forkPointIndex = undefined;
  threadRenderStateMock.threadInitialRenderMode = 'live';
  pluginRowHiddenMock.test = undefined;
  messageContentMock.render = undefined;
  settingsState.showHiddenEvents = false;
  settingsState.urlPreview = false;
  settingsState.encUrlPreview = false;
  threadLastActivityTsMapMock.clear();
  threadStreamingStateMock.clear();
  threadResolutionMapMock.clear();
  stateEventsByTypeMock.clear();
  roomThreadListThreadsMock.length = 0;
  directRoomState.value = false;
  ignoredUsersMock.length = 0;
  roomUnreadState.value = false;
  scrollToItemMock.mockReturnValue(false);
  scrollToElementMock.mockReturnValue(false);
  retryPaginationMock.mockReset();
  matrixClientMock.getEventMapper.mockImplementation(() => (rawEvent: unknown) => {
    const event = rawEvent as {
      content?: Record<string, unknown>;
      event_id?: string;
      origin_server_ts?: number;
    };

    return typeof event?.event_id === 'string'
      ? makeEvent(event.event_id, {
          content: event.content,
          ts: event.origin_server_ts ?? 0,
        })
      : rawEvent;
  });
  loadCachedRoomEventsBeforeMock.mockResolvedValue({ events: [], hasMoreBefore: false });
  loadCachedRoomPaginationTokenMock.mockResolvedValue(undefined);
  loadLatestCachedRoomEventsMock.mockResolvedValue({ events: [], hasMoreBefore: false });
  loadCachedThreadSummariesMock.mockResolvedValue(new Map());
  saveRoomEventsToCacheMock.mockResolvedValue(undefined);
  saveCachedThreadSummaryMock.mockResolvedValue(undefined);
  settingsState.prefetchDepth = 300;
  virtualPaginatorState.lastOptions = undefined;
  virtualPaginatorState.callCount = 0;
  virtualPaginatorState.renderItems = true;
  roomTimelineVirtualizerState.lastOptions = undefined;
  roomTimelineVirtualizerState.virtualIndexes = undefined;
  roomTimelineVirtualizerState.onResizeItem = undefined;
  roomTimelineVirtualizerState.totalSize = undefined;
  roomTimelineVirtualizerState.firstVisibleKey = undefined;
  roomTimelineVirtualizerState.cancelScrollMock.mockClear();
  roomTimelineVirtualizerState.measureElementMock.mockClear();
  roomTimelineVirtualizerState.scrollToEndMock.mockClear();
  roomTimelineVirtualizerState.scrollToIndexMock.mockClear();
  roomTimelineVirtualizerState.scrollToOffsetMock.mockClear();
  isScrollNearBottomMock.mockReset();
  isScrollNearBottomMock.mockReturnValue(true);
  isTimelineAtLiveEndMock.mockReturnValue(true);
  reactionOrEditEventMock.mockImplementation(() => false);
  isMembershipChangedMock.mockImplementation(() => false);
  matrixClientMock.decryptEventIfNeeded.mockReset();
  matrixClientMock.getCrypto.mockReset();
  matrixClientMock.fetchRelations.mockResolvedValue({
    chunk: [],
    next_batch: null,
  });
  mentionClickMock.mockReset();
  navigatePathMock.mockReset();
  navigateRoomMock.mockReset();
  navigateRoomThreadMock.mockReset();
  openUserRoomProfileMock.mockReset();
  matrixClientMock.getEventTimeline.mockResolvedValue(undefined);
  matrixClientMock.fetchRoomEvent.mockReset();
  matrixClientMock.fetchRoomEvent.mockResolvedValue({});
  matrixClientMock.getSyncState.mockReturnValue('SYNCING');
  matrixClientMock.getSyncStateData.mockReturnValue(null);
  matrixClientMock.getThreadTimeline.mockResolvedValue(undefined);
  matrixClientMock.on.mockReset();
  matrixClientMock.paginateEventTimeline.mockResolvedValue(false);
  matrixClientMock.removeListener.mockReset();
});

afterEach(() => {
  mountedRenderers.forEach((renderer) => renderer.unmount());
  mountedRenderers.clear();
});
let useThreadAwareTimelineRefreshHook: typeof useThreadAwareTimelineRefresh | undefined;

type TimelineRefreshHarnessProps = {
  room: ReturnType<typeof makeRoom>;
  threadId?: string;
  liveTimelineLinked: boolean;
  refreshLatestThreadSlice: (threadId: string) => Promise<boolean>;
  onRoomRefresh: () => void;
};

const TimelineRefreshHarness = ({
  room,
  threadId,
  liveTimelineLinked,
  refreshLatestThreadSlice,
  onRoomRefresh,
}: TimelineRefreshHarnessProps) => {
  useThreadAwareTimelineRefreshHook?.({
    room: room as never,
    threadId,
    liveTimelineLinked,
    refreshLatestThreadSlice,
    onRoomRefresh,
  });

  return null;
};

const getClickableByText = (renderer: ReturnType<typeof create>, text: string) => {
  const hasTextDescendant = (node: { children: unknown[] }): boolean =>
    node.children.some((child) => {
      if (child === text) return true;
      if (typeof child === 'string') return false;
      return hasTextDescendant(child as { children: unknown[] });
    });

  const clickable = renderer.root.find((node) => {
    if (typeof node.props.onClick !== 'function') return false;

    // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-assertion -- the types do not check without it
    return hasTextDescendant(node as unknown as { children: unknown[] });
  });

  return clickable;
};

const getRenderedEventIds = (renderer: ReturnType<typeof create>): string[] =>
  Array.from(
    new Set(
      renderer.root
        .findAll(
          (node) =>
            node.type === ('mock-event' as never) ||
            typeof node.props['data-message-id'] === 'string'
        )
        .map((node) =>
          typeof node.props['data-message-id'] === 'string'
            ? node.props['data-message-id']
            : node.props.eventId
        )
    )
  );

const DEFAULT_THREAD_FILTER_STATE = createDefaultThreadFilterState();
const TEST_DEFAULT_THREAD_FILTER_STATE = {
  // Most room-surface assertions in this file are about the normal timeline, not overview sorting.
  ...DEFAULT_THREAD_FILTER_STATE,
  sortBy: 'natural' as const,
  sortDirection: 'desc' as const,
  tags: new Map(),
};

const threadFilterStateFromLegacy = (
  filter?: 'all' | 'resolved' | 'unresolved' | 'unread'
): import('../../event-store/threads/roomThreadOverviewModel').ThreadFilterState => {
  switch (filter) {
    case 'resolved':
      return {
        ...TEST_DEFAULT_THREAD_FILTER_STATE,
        resolved: 'include' as const,
        tags: new Map(),
      };
    case 'unresolved':
      return {
        ...TEST_DEFAULT_THREAD_FILTER_STATE,
        resolved: 'exclude' as const,
        tags: new Map(),
      };
    case 'unread':
      return {
        ...TEST_DEFAULT_THREAD_FILTER_STATE,
        unread: 'include' as const,
        tags: new Map(),
      };
    default:
      return {
        ...TEST_DEFAULT_THREAD_FILTER_STATE,
        tags: new Map(),
      };
  }
};

// ISSUE-207 P3.3: shared stub sync engine wired to the real persist
// facade. `useSyncEngine` inside RoomTimeline consumers
// resolves to this object, so persist calls flow through the real
// `persist*Snapshot` seams and hit the already-mocked
// `save…ToCache` fns. Only `persist` is exercised by these tests
// (the real client-level engine and its listeners live under
// ClientRoot, out of scope here).
const HARNESS_TEST_SESSION_ID = 'test-session';
const harnessSyncEngine: SyncEngine = {
  offline: {} as SyncEngine['offline'],
  clearRoomFocus: () => undefined,
  backgroundPageAllowance: () => 200,
  mx: matrixClientMock as unknown as SyncEngine['mx'],
  sessionId: HARNESS_TEST_SESSION_ID,
  start: () => undefined,
  stop: () => undefined,
  isLiveMode: () => true,
  persist: createEnginePersistFacade({ sessionId: HARNESS_TEST_SESSION_ID }),
  // ISSUE-207 P4.1: harness gets a real (empty) scheduler so consumers
  // that reach for `engine.scheduler.enqueue(...)` in future phases don't
  // trip a type error here. No mx handoff is required — the scheduler
  // is only exercised end-to-end in dedicated tests.
  scheduler: createBackfillScheduler(),
  // ISSUE-207 P4.2: harness needs a callable no-op so consumers wired
  // to `engine.noteRoomFocused(...)` don't blow up. The mock cacheStore
  // in the harness would ignore the writes anyway.
  noteRoomFocused: () => undefined,
  setActiveSpace: () => undefined,
  subscribeRoomRecovery: () => () => undefined,
};

// Pass children as a prop rather than positionally: this file is .ts, not
// .tsx, so avoiding JSX keeps its import shape unchanged.
const wrapWithSyncEngine = (element: React.ReactElement): React.ReactElement => {
  const props = { engine: harnessSyncEngine, children: element };
  return React.createElement(SyncEngineProvider, props);
};

/** Receives the harness's view mode setter, which stands in for the header's view switch. */
export type ViewModeControl = {
  setViewMode?: (viewMode: 'threaded' | 'compact' | 'classic') => void;
};

const createControlledRoomTimelineHarness = (
  RoomTimelineComponent: (props: Record<string, unknown>) => React.ReactElement | null
) => {
  const compactRoomScrollStateRef: { current: ScrollAnchorMemory } = { current: new Map() };
  const editor = {} as Editor;
  const defaultSummaryMap = new Map();
  const defaultOnStoreThreadSummary = vi.fn();

  return function ControlledRoomTimelineHarness({
    room,
    eventId,
    focusEventInRoom,
    threadId,
    summaryMap = defaultSummaryMap,
    onStoreThreadSummary = defaultOnStoreThreadSummary,
    initialThreadFilter,
    initialThreadFilterState,
    initialViewMode = 'threaded',
    initialThreadSortFrozen = false,
    viewModeControl,
    forkAt,
    extraProps,
  }: {
    room: ReturnType<typeof makeRoom>;
    eventId?: string;
    focusEventInRoom?: boolean;
    threadId?: string;
    summaryMap?: Map<string, unknown>;
    onStoreThreadSummary?: (threadRootId: string, info?: unknown) => void;
    initialThreadFilter?: 'all' | 'resolved' | 'unresolved' | 'unread';
    initialThreadFilterState?: import('../../event-store/threads/roomThreadOverviewModel').ThreadFilterState;
    initialViewMode?: 'threaded' | 'compact' | 'classic';
    initialThreadSortFrozen?: boolean;
    viewModeControl?: ViewModeControl;
    forkAt?: string;
    /** More props for the room timeline, such as the Sections flag and its switch. */
    extraProps?: Record<string, unknown>;
  }) {
    const [threadFilterState, setThreadFilterState] = React.useState<
      import('../../event-store/threads/roomThreadOverviewModel').ThreadFilterState
    >(initialThreadFilterState ?? threadFilterStateFromLegacy(initialThreadFilter));
    const [viewMode, setViewMode] = React.useState<'threaded' | 'compact' | 'classic'>(
      initialViewMode
    );
    if (viewModeControl) viewModeControl.setViewMode = setViewMode;
    const [threadSortFreezeState, setThreadSortFreezeState] = React.useState<
      import('../../event-store/threads/roomThreadOverviewModel').ThreadSortFreezeState | null
    >(
      initialThreadSortFrozen
        ? {
            controlSignature: null,
            orderedRootIds: [],
          }
        : null
    );

    const onSearchQueryChange = React.useCallback((query: string) => {
      setThreadFilterState((prev) =>
        applyParsedThreadFilterQuery(prev, parseThreadFilterQuery(query))
      );
    }, []);

    const onSortDirectionChange = React.useCallback(() => {
      setThreadFilterState((prev) => {
        return { ...prev, ...cycleSortMode(prev) };
      });
    }, []);

    const onReset = React.useCallback(() => {
      setThreadFilterState(createDefaultThreadFilterState());
    }, []);

    const onToggleThreadSortFreeze = React.useCallback(() => {
      setThreadSortFreezeState((currentState) =>
        currentState
          ? null
          : {
              controlSignature: null,
              orderedRootIds: [],
            }
      );
    }, []);

    // ISSUE-207 P3.3: the room timeline consumes the persist facade
    // off `useSyncEngine`. Wrap the harness with a stub engine
    // provider so tests exercise the real persist snapshot seams
    // (which delegate to the already-mocked `save…ToCache` fns) without
    // requiring a full ClientRoot mount.
    // eslint-disable-next-line react/no-children-prop
    return React.createElement(SyncEngineProvider, {
      engine: harnessSyncEngine,
      children: React.createElement(RoomTimelineComponent, {
        room,
        eventId,
        focusEventInRoom,
        threadId,
        summaryMap,
        onStoreThreadSummary,
        threadFilterState,
        threadSortFreezeState,
        onSearchQueryChange,
        onSortDirectionChange,
        onToggleThreadSortFreeze,
        setThreadSortFreezeState,
        onAddTag: vi.fn(),
        onRemoveTag: vi.fn(),
        onReset,
        viewMode,
        compactRoomScrollStateRef,
        editor,
        forkAt,
        ...extraProps,
      }),
    });
  };
};

const setThreadAwareTimelineRefreshHook = (
  hook: typeof useThreadAwareTimelineRefresh | undefined
) => {
  useThreadAwareTimelineRefreshHook = hook;
};

export {
  React,
  Direction,
  RoomEvent,
  ThreadEvent,
  act,
  create,
  compactPlaceholderType,
  createControlledRoomTimelineHarness,
  DEFAULT_THREAD_FILTER_STATE,
  directRoomState,
  emitClientSync,
  flushAsyncWork,
  getClickableByText,
  getRenderedEventIds,
  getThreadOpenSeedSnapshot,
  harnessSyncEngine,
  isMembershipChangedMock,
  loadCachedRoomEventsBeforeMock,
  loadCachedRoomPaginationTokenMock,
  loadLatestCachedRoomEventsMock,
  makeCachedRoomEvent,
  makeEvent,
  makeRoom,
  makeTimeline,
  matrixClientMock,
  mentionClickMock,
  navigatePathMock,
  navigateRoomMock,
  navigateRoomThreadMock,
  openUserRoomProfileMock,
  reactionOrEditEventMock,
  inSameDayMock,
  timeDayMonthYearMock,
  roomIntroType,
  roomThreadListThreadsMock,
  roomThreadOverviewType,
  roomUnreadState,
  saveRoomEventsToCacheMock,
  saveThreadOpenSeedSnapshot,
  scrollToItemMock,
  scrollType,
  setThreadAwareTimelineRefreshHook,
  settingsState,
  pluginRowHiddenMock,
  messageContentMock,
  stateEventsByTypeMock,
  powerLevelsContextMock,
  TEST_DEFAULT_THREAD_FILTER_STATE,
  threadLastActivityTsMapMock,
  threadStreamingStateMock,
  threadRenderStateMock,
  threadResolutionMapMock,
  TimelineRefreshHarness,
  roomTimelineVirtualizerState,
  virtualPaginatorState,
  waitForCondition,
  wrapWithSyncEngine,
  isScrollNearBottomMock,
  isTimelineAtLiveEndMock,
};

// Background-job and active-run subscriptions are exercised by their own hook and real-room e2e tests.
vi.mock('../../matrix/hooks/useRoomBackgroundJobs', () => {
  const snapshot = { jobs: [], total: 0 };
  return { useRoomBackgroundJobs: () => snapshot };
});
vi.mock('../../matrix/hooks/useRoomActiveRuns', () => {
  let cachedKey = '';
  let cachedSnapshot = { runs: [], threads: new Set<string>() };
  return {
    useRoomActiveRuns: () => {
      const activeIds: string[] = [];
      for (const [id, active] of threadStreamingStateMock) {
        if (active) activeIds.push(id);
      }
      const key = activeIds.join('\0');
      if (key !== cachedKey) {
        cachedKey = key;
        cachedSnapshot = { runs: [], threads: new Set(activeIds) };
      }
      return cachedSnapshot;
    },
  };
});
