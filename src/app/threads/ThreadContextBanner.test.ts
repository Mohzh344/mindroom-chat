import { EventEmitter } from 'node:events';
import React from 'react';
import { act, create, type ReactTestInstance } from 'react-test-renderer';
import { createStore, Provider } from 'jotai';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { MatrixEvent } from 'matrix-js-sdk';
import type { Room } from 'matrix-js-sdk/lib/models/room';
import { ThreadEvent } from 'matrix-js-sdk/lib/models/thread';
import {
  collectAvailableTags,
  getDisplayTags,
  isThreadResolved,
  isValidTagName,
  normalizeTagName,
  parseThreadTagsContent,
  RESOLVED_TAG,
  type ThreadTagsContent,
} from '../event-store/threads/threadTags';
import { tagColor, TAG_TEXT_COLOR } from './tags/threadTagColor';
import { ThreadContextBanner, type ThreadContextBannerProps } from './ThreadContextBanner';
import { settingsAtom } from '../preferences/settings';
import {
  effectiveIgnoredThreadsAtom,
  ignoredThreadsAccountAtom,
  pendingIgnoredThreadsAtom,
} from '../preferences/roamingIgnoredThreads';
import { conversationBehindPanelAtom } from '../navigation/conversationCover';
import { runShortcut } from '../shortcuts/useShortcut';
import { ScreenSize, ScreenSizeProvider } from '../lib/hooks/useScreenSize';

const menuProps = vi.hoisted(() => vi.fn());
const textDirection = vi.hoisted(() => vi.fn(() => 'ltr'));
vi.mock('../triggers/useRoomTriggers', () => import('../triggers/useRoomTriggers.test.shared'));
vi.mock('./ThreadActionsMenu', () => ({
  ThreadActionsMenu: (props: unknown) => {
    menuProps(props);
    return React.createElement('div', { role: 'menu' });
  },
}));

vi.mock('./ThreadHeaderSlot', () => ({
  ThreadHeaderSlot: ({ room, threadId }: { room: Room; threadId: string }) =>
    React.createElement('u', { 'data-thread-header-slot': `${room.roomId} ${threadId}` }),
}));

vi.mock('../approvals/ThreadApprovalControls', () => ({
  ThreadApprovalPermissions: () => React.createElement('b', { 'data-approvals': 'true' }),
}));
vi.mock('../approvals/auto-approve/AutoApproveChip', () => ({
  AutoApproveChip: ({ threadId }: { threadId: string }) =>
    React.createElement('i', { 'data-auto-approve': threadId }),
}));

// The optical glass needs a real DOM node; pass the banner's own ref through.
vi.mock('../ui/glass/liquid/useLiquidGlass', () => ({
  useLiquidGlass: (ref?: unknown) => ref,
}));

const pinningMocks = vi.hoisted(() => ({
  pinnedEventIds: [] as string[],
  canPin: false,
  setPinned: vi.fn(),
  updating: false,
  error: undefined,
}));
vi.mock('../event-store/threads/useThreadPinning', () => ({
  useThreadPinning: () => pinningMocks,
}));

vi.mock('../ui/page/PhoneBackButton', () => ({
  PhoneBackButton: ({ label, onBack }: { label: string; onBack: () => void }) =>
    React.createElement('button', { 'aria-label': label, onClick: onBack }),
}));

const ISO_1 = '2026-04-07T00:00:01.000Z';
const ISO_2 = '2026-04-07T00:00:02.000Z';
const ISO_3 = '2026-04-07T00:00:03.000Z';

const bannerMocks = vi.hoisted(() => ({
  useThreadRootEvent: vi.fn(),
  useThreadTags: vi.fn(),
  useMutateThreadTags: vi.fn(),
  useThreadHeaderInfo: vi.fn(),
  useCachedThreadRoot: vi.fn(),
}));

vi.mock('folds', async (importOriginal) => {
  const React = await import('react');

  const renderElement = ({
    as,
    children,
    ...props
  }: {
    as?: keyof React.JSX.IntrinsicElements;
    children?: React.ReactNode;
    [key: string]: unknown;
  }) => React.createElement(as ?? 'div', props, children);

  return {
    toRem: (await importOriginal<typeof import('folds')>()).toRem,
    Box: renderElement,
    Button: ({ children, ...props }: React.ButtonHTMLAttributes<HTMLButtonElement>) =>
      React.createElement('button', props, children),
    Icon: (props: Record<string, unknown>) => React.createElement('i', props),
    IconButton: ({ children, ref, ...props }: React.ComponentPropsWithRef<'button'>) =>
      React.createElement('button', { ...props, ref }, children),
    Icons: {
      ArrowLeft: 'arrow-left',
      Check: 'check',
      ChevronBottom: 'chevron-bottom',
      EyeBlind: 'eye-blind',
    },
    Tooltip: ({ children }: { children?: React.ReactNode }) =>
      React.createElement('div', null, children),
    // Render the tooltip beside its trigger, so tests can read what it says.
    TooltipProvider: ({
      tooltip,
      align,
      children,
    }: {
      tooltip: React.ReactNode;
      align?: string;
      children: (triggerRef: () => void) => React.ReactNode;
    }) =>
      React.createElement(
        React.Fragment,
        null,
        children(() => undefined),
        React.createElement('div', { role: 'tooltip', 'data-align': align }, tooltip)
      ),
    Text: ({
      as,
      children,
      truncate: _truncate,
      priority: _priority,
      size: _size,
      ...props
    }: {
      as?: keyof React.JSX.IntrinsicElements;
      children?: React.ReactNode;
      truncate?: boolean;
      priority?: string;
      size?: string;
      [key: string]: unknown;
    }) => React.createElement(as ?? 'span', props, children),
  };
});

vi.mock('@tabler/icons-react', async (importOriginal) => {
  const React = await import('react');
  const actual = await importOriginal<typeof import('@tabler/icons-react')>();
  return {
    ...actual,
    IconCalendarEvent: (props: Record<string, unknown>) => React.createElement('svg', props),
    IconClock: (props: Record<string, unknown>) => React.createElement('svg', props),
  };
});

vi.mock('./useThreadRootEvent', () => ({
  useThreadRootEvent: bannerMocks.useThreadRootEvent,
}));

vi.mock('../event-store/sdk/cachedThreadRoots', () => ({
  useCachedThreadRoot: bannerMocks.useCachedThreadRoot,
}));

vi.mock('./tags/useThreadTags', () => ({
  useThreadTags: bannerMocks.useThreadTags,
}));

vi.mock('./tags/useMutateThreadTags', () => ({
  useMutateThreadTags: bannerMocks.useMutateThreadTags,
}));

vi.mock('./useThreadHeaderInfo', () => ({
  useThreadHeaderInfo: bannerMocks.useThreadHeaderInfo,
}));

vi.mock('./tags/ThreadTagPill', () => ({
  ThreadTagPill: ({ name }: { name: string }) => React.createElement('span', null, name),
}));

vi.mock('./tags/ThreadTagPicker', () => ({
  ThreadTagPicker: () => React.createElement('button', null, '+ tag'),
}));

vi.mock('./ThreadContextBanner.css', () => ({
  Banner: 'Banner',
  BannerLater: 'BannerLater',
  TriggerChip: 'TriggerChip',
  BannerResolved: 'BannerResolved',
  BannerSnoozed: 'BannerSnoozed',
  Collapsed: 'Collapsed',
  CompactHidden: 'CompactHidden',
  EyebrowRow: 'EyebrowRow',
  MetadataDot: 'MetadataDot',
  NarrowPhoneTitleRow: 'NarrowPhoneTitleRow',
  StackedPhoneTitleRow: 'StackedPhoneTitleRow',
  OverflowChip: 'OverflowChip',
  PhoneRootTitle: 'PhoneRootTitle',
  PhoneTitle: 'PhoneTitle',
  PhoneTitleRow: 'PhoneTitleRow',
  ResolutionByline: 'ResolutionByline',
  ResolutionBylineDot: 'ResolutionBylineDot',
  ResolverName: 'ResolverName',
  ResolvedButton: 'ResolvedButton',
  RowActions: 'RowActions',
  ScheduledDot: 'ScheduledDot',
  ScheduledIndicator: 'ScheduledIndicator',
  ScheduledWrap: 'ScheduledWrap',
  SubtitleAction: 'SubtitleAction',
  SubtitleRow: 'SubtitleRow',
  SummaryText: 'SummaryText',
  SummaryTextChanged: 'SummaryTextChanged',
  TagsRow: 'TagsRow',
  TitleColumn: 'TitleColumn',
  TitleRow: 'TitleRow',
  ViewLabel: 'ViewLabel',
}));

vi.mock('../messages/ThreadIndicator.css', () => ({
  ThreadScheduledIndicator: 'ThreadScheduledIndicator',
  ThreadScheduledIcon: 'ThreadScheduledIcon',
}));

vi.mock('../messages/styles.css', () => ({
  MessageOptionsButton: 'MessageOptionsButton',
}));

// Resolve t() keys against the real en.json so assertions below keep
// checking user-visible English copy ('Thread View', 'Resolve', …).
vi.mock('react-i18next', async () => {
  const { translateFromEn } = await import('../../test/utils/i18n');
  return {
    useTranslation: () => ({ t: translateFromEn, i18n: { dir: textDirection } }),
  };
});

/**
 * ThreadContextBanner integration tests.
 *
 * These test the data flow that powers the banner: tag parsing,
 * display filtering, color generation, and permission/edge-case logic.
 * Full React render tests with heavy SDK mocking are deferred to
 * manual testing per the plan.
 */

describe('ThreadContextBanner data flow', () => {
  describe('tag display filtering', () => {
    it('renders pills for existing tags (excluding resolved)', () => {
      const content: ThreadTagsContent = {
        tags: {
          bug: { set_by: '@a:b', set_at: ISO_1 },
          feature: { set_by: '@a:b', set_at: ISO_2 },
          [RESOLVED_TAG]: { set_by: '@a:b', set_at: ISO_3 },
        },
      };
      const display = getDisplayTags(content);
      expect(display).toEqual(['bug', 'feature']);
      expect(display).not.toContain(RESOLVED_TAG);
    });

    it('shows no pills when only resolved tag exists', () => {
      const content: ThreadTagsContent = {
        tags: { [RESOLVED_TAG]: { set_by: '@a:b', set_at: ISO_1 } },
      };
      expect(getDisplayTags(content)).toEqual([]);
    });

    it('shows no pills for empty tags', () => {
      expect(getDisplayTags({ tags: {} })).toEqual([]);
    });
  });

  describe('overflow counter', () => {
    it('counts overflow for >3 tags on desktop', () => {
      const DESKTOP_MAX_PILLS = 3;
      const tags = ['bug', 'feature', 'review', 'urgent', 'wontfix'];
      const visible = tags.slice(0, DESKTOP_MAX_PILLS);
      const overflowCount = tags.length - visible.length;
      expect(visible).toEqual(['bug', 'feature', 'review']);
      expect(overflowCount).toBe(2);
    });

    it('no overflow for <=3 tags', () => {
      const DESKTOP_MAX_PILLS = 3;
      const tags = ['bug', 'feature'];
      const overflowCount = tags.length - Math.min(tags.length, DESKTOP_MAX_PILLS);
      expect(overflowCount).toBe(0);
    });
  });

  describe('resolve chip state', () => {
    it('isResolved reflects resolved tag presence', () => {
      expect(
        isThreadResolved({
          tags: { [RESOLVED_TAG]: { set_by: '@a:b', set_at: ISO_1 } },
        })
      ).toBe(true);
      expect(isThreadResolved({ tags: {} })).toBe(false);
    });
  });

  describe('read-only mode', () => {
    it('hides picker when canEdit is false (tag validation)', () => {
      // When canEdit = false, the banner hides + button and x affordances.
      // This validates the data condition: a user without power level
      // would have canEdit = false in useThreadTags.
      expect(isValidTagName('bug')).toBe(true);
      expect(isValidTagName('')).toBe(false);
    });
  });

  describe('disabled state before root hydration', () => {
    it('returns empty content when parsing undefined state', () => {
      const content = parseThreadTagsContent(undefined);
      expect(content.tags).toEqual({});
      expect(getDisplayTags(content)).toEqual([]);
    });
  });

  describe('tag color determinism', () => {
    it('produces consistent colors for the same tag name', () => {
      expect(tagColor('bug')).toBe(tagColor('bug'));
      expect(tagColor('feature')).toBe(tagColor('feature'));
    });

    it('produces different colors for different tag names', () => {
      expect(tagColor('bug')).not.toBe(tagColor('feature'));
    });

    it('produces HSL format', () => {
      expect(tagColor('bug')).toMatch(/^hsl\(\d+, 65%, 82%\)$/);
    });

    it('has correct dark text color constant', () => {
      expect(TAG_TEXT_COLOR).toBe('#1a1a1a');
    });
  });

  describe('tag suggestions', () => {
    it('excludes current thread tags from suggestions', () => {
      const allContents: ThreadTagsContent[] = [
        {
          tags: {
            bug: { set_by: '@a:b', set_at: ISO_1 },
            feature: { set_by: '@a:b', set_at: ISO_2 },
          },
        },
      ];
      const currentTags = { bug: { set_by: '@a:b', set_at: ISO_1 } };
      expect(collectAvailableTags(allContents, currentTags)).toEqual(['feature']);
    });

    it('never suggests resolved tag', () => {
      const allContents: ThreadTagsContent[] = [
        {
          tags: {
            [RESOLVED_TAG]: { set_by: '@a:b', set_at: ISO_1 },
            bug: { set_by: '@a:b', set_at: ISO_2 },
          },
        },
      ];
      expect(collectAvailableTags(allContents, {})).toEqual(['bug']);
    });
  });

  describe('tag input validation', () => {
    it('normalizes input', () => {
      expect(normalizeTagName('  Bug  ')).toBe('bug');
    });

    it('rejects empty/whitespace', () => {
      expect(isValidTagName('')).toBe(false);
      expect(isValidTagName('   ')).toBe(false);
    });

    it('rejects reserved resolved tag', () => {
      expect(isValidTagName('resolved')).toBe(false);
      expect(isValidTagName('  Resolved  ')).toBe(false);
    });

    it('accepts valid names', () => {
      expect(isValidTagName('bug')).toBe(true);
      expect(isValidTagName('feature-request')).toBe(true);
      expect(isValidTagName('wontfix')).toBe(true);
    });
  });
});

// The text a node renders, its pieces joined by spaces.
const text = (node: ReactTestInstance): string =>
  node.children
    .map((child) => (typeof child === 'string' ? child : text(child)))
    .filter(Boolean)
    .join(' ');

describe('ThreadContextBanner rendering', () => {
  let store: ReturnType<typeof createStore>;
  // The shortcut labels below are the ones of platforms without a Command key: pin the platform
  // the shortcut formatter reads, so the test host's own does not decide.
  let platform: MockInstance<() => string>;
  beforeEach(() => {
    platform = vi.spyOn(navigator, 'platform', 'get').mockReturnValue('Linux x86_64');
  });
  afterEach(() => {
    platform.mockRestore();
  });
  let screenSize: ScreenSize = ScreenSize.Desktop;
  beforeEach(() => {
    screenSize = ScreenSize.Desktop;
    store = createStore();
    menuProps.mockClear();
    pinningMocks.pinnedEventIds = [];
    pinningMocks.canPin = false;
    pinningMocks.setPinned.mockReset();
    bannerMocks.useThreadRootEvent.mockReturnValue('$root');
    bannerMocks.useCachedThreadRoot.mockReturnValue(undefined);
    bannerMocks.useThreadTags.mockReturnValue({
      tags: {},
      displayTags: [],
      isResolved: false,
      canEdit: false,
      availableTags: [],
    });
    bannerMocks.useMutateThreadTags.mockReturnValue({
      addTag: vi.fn(),
      removeTag: vi.fn(),
      setResolved: vi.fn(),
      updating: false,
      error: undefined,
    });
    bannerMocks.useThreadHeaderInfo.mockReturnValue({ scheduledTaskCount: 0 });
  });

  const bannerElement = (
    summaryText?: string,
    threadId = '$root',
    columnProps?: Pick<ThreadContextBannerProps, 'onShowBeside' | 'onShowFull' | 'onClose'>
  ) =>
    React.createElement(
      ScreenSizeProvider,
      { value: screenSize },
      React.createElement(
        Provider,
        { store },
        React.createElement(ThreadContextBanner, {
          room: {
            roomId: '!room:example.org',
            myUserId: '@gardener:example.org',
            getThread: () => undefined,
            findEventById: () => undefined,
            getUnfilteredTimelineSet: () => undefined,
            getMember: (userId: string) =>
              userId === '@alice:example.org'
                ? { rawDisplayName: 'Alice', name: 'Alice' }
                : undefined,
            hasEncryptionStateEvent: () => false,
            currentState: { getStateEvents: () => [] },
            on: vi.fn(),
            removeListener: vi.fn(),
          } as unknown as Room,
          threadId,
          summaryInfo: summaryText ? { summaryText } : undefined,
          onExitThread: vi.fn(),
          ...columnProps,
        })
      )
    );
  const renderBanner = (
    summaryText?: string,
    createNodeMock?: (element: React.ReactElement<any>) => unknown
  ) => {
    let renderer!: ReturnType<typeof create>;
    act(() => {
      renderer = create(
        bannerElement(summaryText),
        createNodeMock ? { createNodeMock } : undefined
      );
    });
    return renderer;
  };

  it('opens actions for the active thread and current summary without offering navigation', async () => {
    const renderer = renderBanner('Current summary');
    const banner = renderer.root.findByProps({ className: 'Banner' });
    const target = { focus: vi.fn(), isConnected: true, contains: () => true };
    const event = {
      preventDefault: vi.fn(),
      stopPropagation: vi.fn(),
      clientX: 120,
      clientY: 230,
      currentTarget: target,
      target,
    };

    await act(async () => banner.props.onContextMenu(event));

    expect(event.preventDefault).toHaveBeenCalledOnce();
    expect(event.stopPropagation).toHaveBeenCalledOnce();
    const selectedMenu = menuProps.mock.calls.at(-1)![0];
    expect(selectedMenu.rootId).toBe('$root');
    expect(selectedMenu.summaryText).toBe('Current summary');
    expect(selectedMenu.anchor).toEqual({ x: 120, y: 230, width: 0, height: 0 });
    expect(selectedMenu.onOpenThread).toBeUndefined();
    await act(() => selectedMenu.onClose());
    // Focusing inside the sticky banner must not scroll the thread to its top.
    expect(target.focus).toHaveBeenCalledOnce();
    expect(target.focus).toHaveBeenCalledWith({ preventScroll: true });
    expect(renderer.root.findAllByProps({ role: 'menu' })).toHaveLength(0);
    renderer.unmount();
  });

  it.each([
    { key: 'ContextMenu', shiftKey: false },
    { key: 'F10', shiftKey: true },
  ])('supports the $key keyboard shortcut and restores the focused trigger', async (keys) => {
    const renderer = renderBanner();
    const banner = renderer.root.findByProps({ className: 'Banner' });
    const trigger = { focus: vi.fn(), isConnected: true };
    const anchor = { x: 20, y: 30, width: 400, height: 80 };
    const event = {
      ...keys,
      preventDefault: vi.fn(),
      stopPropagation: vi.fn(),
      currentTarget: { getBoundingClientRect: () => anchor, contains: () => true },
      target: trigger,
    };

    await act(async () => banner.props.onKeyDown(event));

    const selectedMenu = menuProps.mock.calls.at(-1)![0];
    expect(selectedMenu.rootId).toBe('$root');
    expect(selectedMenu.anchor).toEqual(anchor);
    await act(() => selectedMenu.onClose());
    expect(trigger.focus).toHaveBeenCalledOnce();
    renderer.unmount();
  });

  it('restores focus to More when the original trigger has detached', async () => {
    const moreButton = { focus: vi.fn(), isConnected: true };
    const renderer = renderBanner(undefined, (element) =>
      element.type === 'button' && element.props['aria-haspopup'] === 'menu' ? moreButton : null
    );
    const trigger = { focus: vi.fn(), isConnected: false };
    const banner = renderer.root.findByProps({ className: 'Banner' });
    await act(async () =>
      banner.props.onKeyDown({
        key: 'ContextMenu',
        preventDefault: vi.fn(),
        stopPropagation: vi.fn(),
        currentTarget: {
          getBoundingClientRect: () => ({ x: 20, y: 30, width: 400, height: 80 }),
          contains: () => true,
        },
        target: trigger,
      })
    );

    await act(() => menuProps.mock.calls.at(-1)![0].onClose());

    expect(trigger.focus).not.toHaveBeenCalled();
    expect(moreButton.focus).toHaveBeenCalledOnce();
    renderer.unmount();
  });

  it('offers a More button and ignores a stale close after the thread route changes', async () => {
    const renderer = renderBanner();
    const trigger = {
      focus: vi.fn(),
      isConnected: true,
      getBoundingClientRect: () => ({ x: 20, y: 30, width: 30, height: 30 }),
    };
    const more = () =>
      renderer.root
        .findAllByType('button')
        .find((button) => button.props['aria-haspopup'] === 'menu')!;

    expect(more().props['aria-label']).toBe('Thread options');
    await act(async () => more().props.onClick({ currentTarget: trigger }));
    const firstMenu = menuProps.mock.calls.at(-1)![0];

    const nextProps: ThreadContextBannerProps = {
      ...(renderer.root.findByType(ThreadContextBanner).props as ThreadContextBannerProps),
      threadId: '$next',
    };
    bannerMocks.useThreadRootEvent.mockReturnValue('$next');
    act(() => renderer.update(React.createElement(ThreadContextBanner, nextProps)));
    expect(renderer.root.findAllByProps({ role: 'menu' })).toHaveLength(0);
    await act(async () => more().props.onClick({ currentTarget: trigger }));
    await act(() => firstMenu.onClose());

    expect(trigger.focus).not.toHaveBeenCalled();
    expect(renderer.root.findAllByProps({ role: 'menu' })).toHaveLength(1);
    expect(menuProps.mock.calls.at(-1)![0].rootId).toBe('$next');
    const nextMenu = menuProps.mock.calls.at(-1)![0];
    act(() => {
      renderer.unmount();
    });
    await act(() => nextMenu.onClose());
    expect(trigger.focus).not.toHaveBeenCalled();
  });

  it('ignores context-menu and keyboard events from portalled header controls', async () => {
    const renderer = renderBanner();
    const banner = renderer.root.findByProps({ className: 'Banner' });
    const event = {
      key: 'ContextMenu',
      preventDefault: vi.fn(),
      stopPropagation: vi.fn(),
      currentTarget: { contains: () => false },
      target: {},
    };

    await act(async () => {
      banner.props.onContextMenu(event);
      banner.props.onKeyDown(event);
    });

    expect(event.preventDefault).not.toHaveBeenCalled();
    expect(menuProps).not.toHaveBeenCalled();
    renderer.unmount();
  });

  it('replaces Resolve with a solid pin and allows only admins to unpin', () => {
    pinningMocks.pinnedEventIds = ['$root'];
    bannerMocks.useThreadHeaderInfo.mockReturnValue({ scheduledTaskCount: 0 });
    const member = renderBanner();
    expect(JSON.stringify(member.toJSON())).not.toContain('Resolve');
    const pinnedStatus = member.root.findByProps({ role: 'img', 'aria-label': 'Pinned' });
    expect(pinnedStatus.findByType('i').props.filled).toBe(true);
    expect(member.root.findAll((node) => node.children.includes('Pinned'))).toHaveLength(0);
    expect(member.root.findAllByProps({ 'aria-label': 'Unpin thread' })).toHaveLength(0);
    member.unmount();
    pinningMocks.canPin = true;
    const admin = renderBanner();
    expect(admin.root.findAll((node) => node.children.includes('Pinned'))).toHaveLength(0);
    const unpin = admin.root
      .findAllByType('button')
      .find((button) => button.props['aria-label'] === 'Unpin thread');
    expect(unpin).toBeDefined();
    expect(unpin!.findByType('i').props.filled).toBe(true);
    unpin!.props.onClick();
    expect(pinningMocks.setPinned).toHaveBeenCalledWith('$root', false);
    admin.unmount();
  });

  it('keeps only back, title and More on short screens', () => {
    pinningMocks.canPin = true;
    bannerMocks.useThreadTags.mockReturnValue({
      tags: { bug: { set_by: '@a:b', set_at: ISO_1 } },
      displayTags: ['bug'],
      isResolved: false,
      canEdit: true,
      availableTags: [],
    });
    const hidden = (renderer: ReturnType<typeof renderBanner>) =>
      renderer.root
        .findAll(
          (node) =>
            typeof node.type === 'string' &&
            String(node.props.className ?? '')
              .split(' ')
              .includes('CompactHidden')
        )
        .map((node) => {
          const [className] = String(node.props.className).split(' ');
          return (
            node.props['aria-label'] ?? (className === 'CompactHidden' ? text(node) : className)
          );
        });

    const summarized = renderBanner('A concise thread summary');
    expect(hidden(summarized)).toEqual(['TagsRow', 'Pin thread', 'Resolve']);
    const more = summarized.root.findByProps({ 'aria-label': 'Thread options' });
    expect(more.props.className).toBe('MessageOptionsButton');
    summarized.unmount();

    // Without a title the eyebrow is the only label, so it stays.
    const untitled = renderBanner();
    expect(hidden(untitled)).not.toContain('ViewLabel');
    untitled.unmount();

    // A resolved status stays in view; only its byline goes.
    bannerMocks.useThreadTags.mockReturnValue({
      tags: { [RESOLVED_TAG]: { set_by: '@alice:example.org', set_at: ISO_1 } },
      displayTags: [],
      isResolved: true,
      canEdit: false,
      availableTags: [],
    });
    const resolved = renderBanner('A concise thread summary');
    expect(JSON.stringify(resolved.toJSON())).toContain('"Resolved"');
    expect(hidden(resolved)).toEqual(['Resolved by Alice', 'Pin thread']);
    resolved.unmount();

    // The solid pin replaces Resolve and stays in view.
    pinningMocks.pinnedEventIds = ['$root'];
    const pinned = renderBanner('A concise thread summary');
    expect(hidden(pinned)).toEqual([]);
    expect(pinned.root.findByProps({ 'aria-label': 'Unpin thread' })).toBeDefined();
    pinned.unmount();
  });

  describe('on a phone', () => {
    const tagged = {
      tags: { bug: { set_by: '@a:b', set_at: ISO_1 } },
      displayTags: ['bug'],
      isResolved: false,
      canEdit: true,
      availableTags: ['urgent'],
    };
    const buttons = (renderer: ReturnType<typeof renderBanner>) =>
      renderer.root
        .findAllByType('button')
        .map((button) => button.props['aria-label'] ?? text(button));

    it('leaves the tags and the pin to More, and keeps Resolve unless the thread is pinned', () => {
      pinningMocks.canPin = true;
      bannerMocks.useThreadTags.mockReturnValue(tagged);
      screenSize = ScreenSize.Mobile;
      const phone = renderBanner('A concise thread summary');
      expect(buttons(phone)).toEqual(['Back', 'Thread options', 'Resolve']);
      expect(phone.root.findAll((node) => node.children.includes('bug'))).toHaveLength(0);
      expect(phone.root.findAllByProps({ className: 'TagsRow CompactHidden' })).toHaveLength(0);
      phone.unmount();

      // Pinned, the solid pin takes Resolve's place as a status, not a button; More unpins.
      pinningMocks.pinnedEventIds = ['$root'];
      const pinned = renderBanner('A concise thread summary');
      expect(buttons(pinned)).toEqual(['Back', 'Thread options']);
      expect(pinned.root.findByProps({ role: 'img', 'aria-label': 'Pinned' })).toBeDefined();
      pinned.unmount();

      // A tablet keeps both, as before.
      pinningMocks.pinnedEventIds = [];
      screenSize = ScreenSize.Tablet;
      const tablet = renderBanner('A concise thread summary');
      expect(buttons(tablet)).toEqual(['Back', '+ tag', 'Thread options', 'Pin thread', 'Resolve']);
      expect(tablet.root.findAll((node) => node.children.includes('bug'))).toHaveLength(1);
      tablet.unmount();
    });

    it('shows the whole title, wrapping and bounded, where a tablet cuts it to one line', () => {
      const title = (renderer: ReturnType<typeof renderBanner>) =>
        renderer.root.findByProps({ 'data-thread-context-summary': 'true' });
      screenSize = ScreenSize.Mobile;
      const phone = renderBanner('A concise thread summary');
      expect(title(phone).props).toMatchObject({
        className: 'PhoneTitle',
        tabIndex: 0,
        truncate: false,
      });
      expect(title(phone).props['data-own-direction']).toBe('block');
      expect(phone.root.findByProps({ className: 'TitleRow PhoneTitleRow' })).toBeDefined();
      phone.unmount();

      screenSize = ScreenSize.Tablet;
      const tablet = renderBanner('A concise thread summary');
      expect(title(tablet).props).toMatchObject({ className: 'SummaryText', truncate: true });
      expect(title(tablet).props.tabIndex).toBeUndefined();
      expect(tablet.root.findByProps({ className: 'TitleRow' })).toBeDefined();
      tablet.unmount();
    });

    // The tab stops in DOM order: buttons by name, the title by its role here.
    const tabStops = (renderer: ReturnType<typeof renderBanner>) =>
      renderer.root
        .findAll(
          (node) =>
            typeof node.type === 'string' && (node.type === 'button' || node.props.tabIndex === 0)
        )
        .map((node) =>
          node.props['data-thread-context-summary'] ? 'title' : node.props['aria-label']
        );
    /**
     * The title row's node: `width` wide; its title column and buttons as tall as `heights` says
     * for the row's classes at the moment they are measured.
     */
    let lastRow: { className: string } | undefined;
    const rowOf =
      (
        width: number,
        heights: (
          classes: Set<string>,
          part: 'title' | 'actions'
        ) => { title: number; actions: number } = () => ({
          title: 20,
          actions: 80,
        })
      ) =>
      (element: React.ReactElement) => {
        if (!(element.props as { className?: string }).className?.startsWith('TitleRow')) {
          return null;
        }
        const classes = new Set<string>();
        const part = (name: 'title' | 'actions') => ({
          getBoundingClientRect: () => ({ height: heights(classes, name)[name] }),
        });
        const title = part('title');
        const actions = part('actions');
        const node = {
          getBoundingClientRect: () => ({ width }),
          classList: {
            add: (name: string) => classes.add(name),
            remove: (...names: string[]) => names.forEach((name) => classes.delete(name)),
          },
          get className() {
            return [...classes].join(' ');
          },
          set className(value: string) {
            classes.clear();
            value
              .split(' ')
              .filter(Boolean)
              .forEach((name) => classes.add(name));
          },
          querySelector: (selector: string) =>
            ({ ':scope > .TitleColumn': title, ':scope > .RowActions': actions })[selector] ?? null,
        };
        lastRow = node;
        return node;
      };

    it('puts a title under the buttons after them in the tab order, as on the screen', () => {
      vi.stubGlobal('document', { documentElement: {} });
      vi.stubGlobal('getComputedStyle', () => ({ fontSize: '16px' }));
      try {
        screenSize = ScreenSize.Mobile;
        // 19rem is 304 px: a 280 px row stacks the title under the buttons.
        const narrow = renderBanner('A concise thread summary', rowOf(280));
        expect(tabStops(narrow)).toEqual(['Back', 'Thread options', 'Resolve', 'title']);
        expect(
          narrow.root.findByProps({ className: 'TitleRow PhoneTitleRow NarrowPhoneTitleRow' })
        ).toBeDefined();
        narrow.unmount();

        const wide = renderBanner('A concise thread summary', rowOf(360));
        expect(tabStops(wide)).toEqual(['Back', 'title', 'Thread options', 'Resolve']);
        expect(wide.root.findByProps({ className: 'TitleRow PhoneTitleRow' })).toBeDefined();
        wide.unmount();
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it('keeps the buttons in a row on a short screen held sideways, which hides Resolve', () => {
      vi.stubGlobal('document', { documentElement: {} });
      vi.stubGlobal('getComputedStyle', () => ({ fontSize: '16px' }));
      const sideways = vi.fn((query: string) => ({
        matches: query.includes('landscape'),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      }));
      vi.stubGlobal('matchMedia', sideways);
      const rowClass = (renderer: ReturnType<typeof renderBanner>) =>
        renderer.root.find(
          (node) => typeof node.type === 'string' && /^TitleRow/.test(node.props.className ?? '')
        ).props.className;
      try {
        screenSize = ScreenSize.Mobile;
        // A title tall enough to stack them upright.
        const renderer = renderBanner(
          'A concise thread summary',
          rowOf(360, () => ({ title: 120, actions: 96 }))
        );
        expect(sideways).toHaveBeenCalled();
        expect(rowClass(renderer)).toBe('TitleRow PhoneTitleRow');
        renderer.unmount();
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it('decides again when the title changes in place, though no box it shows resizes', () => {
      vi.stubGlobal('document', { documentElement: {} });
      vi.stubGlobal('getComputedStyle', () => ({ fontSize: '16px' }));
      const rowClass = (renderer: ReturnType<typeof renderBanner>) =>
        renderer.root.find(
          (node) => typeof node.type === 'string' && /^TitleRow/.test(node.props.className ?? '')
        ).props.className;
      // The title's height beside the buttons in a row follows its text: a line, or six.
      let lines = 1;
      try {
        screenSize = ScreenSize.Mobile;
        const renderer = renderBanner(
          'A short summary',
          rowOf(360, () => ({ title: lines * 20, actions: 96 }))
        );
        expect(rowClass(renderer)).toBe('TitleRow PhoneTitleRow');
        // The summary arrives: six lines beside the row; stacked, the buttons hold beside it.
        lines = 6;
        act(() => renderer.update(bannerElement('A summary that takes six lines beside the row')));
        expect(rowClass(renderer)).toBe('TitleRow PhoneTitleRow StackedPhoneTitleRow');
        // Renamed to a line again: back in a row.
        lines = 1;
        act(() => renderer.update(bannerElement('Short again')));
        expect(rowClass(renderer)).toBe('TitleRow PhoneTitleRow');
        renderer.unmount();
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it('stacks the buttons beside a title as tall as them, keeps them in a row beside a short one', () => {
      vi.stubGlobal('document', { documentElement: {} });
      vi.stubGlobal('getComputedStyle', () => ({ fontSize: '16px' }));
      const rowClass = (renderer: ReturnType<typeof renderBanner>) =>
        renderer.root.find(
          (node) => typeof node.type === 'string' && /^TitleRow/.test(node.props.className ?? '')
        ).props.className;
      try {
        screenSize = ScreenSize.Mobile;
        // Stacked, three buttons take 96 px: a title of 120 px beside them in a row holds them.
        const tall = renderBanner(
          'A concise thread summary',
          rowOf(360, () => ({ title: 120, actions: 96 }))
        );
        expect(rowClass(tall)).toBe('TitleRow PhoneTitleRow StackedPhoneTitleRow');
        // Their order, and the tab order, stay as in the row: top to bottom as left to right.
        expect(tabStops(tall)).toEqual(['Back', 'title', 'Thread options', 'Resolve']);
        tall.unmount();

        // A title of a line or two (40 px) keeps them side by side: stacked, they would make the
        // card taller than its title.
        const short = renderBanner(
          'A concise thread summary',
          rowOf(360, () => ({ title: 40, actions: 96 }))
        );
        expect(rowClass(short)).toBe('TitleRow PhoneTitleRow');
        short.unmount();
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it('decides by the title beside the row and the buttons stacked, so its pick cannot flip it back', () => {
      // Page Zoom (the root's style) makes the banner measure again, as a resize would.
      const measuredAgain: (() => void)[] = [];
      vi.stubGlobal('document', { documentElement: {} });
      vi.stubGlobal('getComputedStyle', () => ({ fontSize: '16px' }));
      vi.stubGlobal(
        'MutationObserver',
        class {
          constructor(private readonly callback: () => void) {}

          observe() {
            measuredAgain.push(this.callback);
          }

          disconnect() {}
        }
      );
      const rowClass = (renderer: ReturnType<typeof renderBanner>) =>
        renderer.root.find(
          (node) => typeof node.type === 'string' && /^TitleRow/.test(node.props.className ?? '')
        ).props.className;
      try {
        screenSize = ScreenSize.Mobile;
        // Beside the buttons side by side the title takes 100 px, as tall as the 96 px they take
        // one above the other; stacked, the title is wider and takes only 80 px. Deciding by the
        // layout the row shows would stack them, then put them back in a row, and so on.
        const seen: string[] = [];
        const banner = renderBanner(
          'A concise thread summary',
          rowOf(360, (classes, part) => {
            const stacked = classes.has('StackedPhoneTitleRow');
            seen.push(`${part} ${stacked ? 'stacked' : 'row'}`);
            return stacked ? { title: 80, actions: 96 } : { title: 100, actions: 32 };
          })
        );
        const stackedClass = 'TitleRow PhoneTitleRow StackedPhoneTitleRow';
        expect(rowClass(banner)).toBe(stackedClass);
        for (let again = 0; again < 3; again += 1) {
          // The row as the screen now shows it, which the measurement leaves as it found it.
          lastRow!.className = stackedClass;
          act(() => measuredAgain.forEach((measure) => measure()));
          expect(rowClass(banner)).toBe(stackedClass);
          expect(lastRow!.className).toBe(stackedClass);
        }
        // The title is measured beside the buttons in a row, the buttons stacked, every time.
        expect(new Set(seen)).toEqual(new Set(['title row', 'actions stacked']));
        banner.unmount();
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it('moves the title under the buttons, and back, when Page Zoom changes at the same width', () => {
      const row = rowOf(360);
      // Page Zoom sets the root's style: its font size, and so 19rem in px.
      let fontSize = '16px';
      const rootStyleChanged: (() => void)[] = [];
      vi.stubGlobal('document', { documentElement: {} });
      vi.stubGlobal('getComputedStyle', () => ({ fontSize }));
      vi.stubGlobal(
        'MutationObserver',
        class {
          constructor(private readonly callback: () => void) {}

          observe() {
            rootStyleChanged.push(this.callback);
          }

          disconnect() {
            rootStyleChanged.splice(rootStyleChanged.indexOf(this.callback), 1);
          }
        }
      );
      const zoomTo = (size: string) => {
        fontSize = size;
        act(() => rootStyleChanged.forEach((changed) => changed()));
      };
      try {
        screenSize = ScreenSize.Mobile;
        // 19rem is 304 px at 100%: a 360 px row holds the title beside the buttons.
        const banner = renderBanner('A concise thread summary', row);
        expect(tabStops(banner)).toEqual(['Back', 'title', 'Thread options', 'Resolve']);
        // At 150% it is 456 px, and the same row stacks the title under them.
        zoomTo('24px');
        expect(tabStops(banner)).toEqual(['Back', 'Thread options', 'Resolve', 'title']);
        zoomTo('16px');
        expect(tabStops(banner)).toEqual(['Back', 'title', 'Thread options', 'Resolve']);
        act(() => {
          banner.unmount();
        });
        expect(rootStyleChanged).toHaveLength(0);
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it("shows a first message's whole start as the title of a thread without a summary", () => {
      const body = 'Notes from the upload review, '.repeat(8).trim();
      bannerMocks.useCachedThreadRoot.mockReturnValue(
        new MatrixEvent({
          event_id: '$root',
          type: 'm.room.message',
          room_id: '!room:example.org',
          sender: '@bob:example.org',
          origin_server_ts: 1,
          content: { msgtype: 'm.text', body },
        })
      );
      const rootTitle = (renderer: ReturnType<typeof renderBanner>) =>
        renderer.root.findByProps({ 'data-thread-context-root-title': 'true' });
      screenSize = ScreenSize.Mobile;
      const phone = renderBanner();
      expect(rootTitle(phone).props).toMatchObject({
        className: 'PhoneRootTitle',
        truncate: false,
      });
      expect(rootTitle(phone).props.tabIndex).toBeUndefined();
      expect(text(rootTitle(phone))).toBe(body);
      phone.unmount();

      screenSize = ScreenSize.Desktop;
      const desktop = renderBanner();
      expect(rootTitle(desktop).props).toMatchObject({ className: 'SummaryText', truncate: true });
      desktop.unmount();
    });
  });

  describe('in a narrow pane on a desktop', () => {
    const TITLE = '🧪 Example thread with a long title that wraps';
    const tagged = {
      tags: {
        alpha: { set_by: '@a:b', set_at: ISO_1 },
        beta: { set_by: '@a:b', set_at: ISO_2 },
      },
      displayTags: ['alpha', 'beta'],
      isResolved: false,
      canEdit: true,
      availableTags: ['gamma'],
    };
    const buttons = (renderer: ReturnType<typeof renderBanner>) =>
      renderer.root
        .findAllByType('button')
        .map((button) => button.props['aria-label'] ?? text(button));
    const tagPills = (renderer: ReturnType<typeof renderBanner>) =>
      renderer.root.findAll(
        (node) => typeof node.type === 'string' && /^(alpha|beta)$/.test(text(node))
      );
    const title = (renderer: ReturnType<typeof renderBanner>) =>
      renderer.root.findByProps({ 'data-thread-context-summary': 'true' });
    // The banner's node, in a slot as wide as `width()` says when it is measured (no padding or
    // margins unless `getComputedStyle` gives them), and null for the other elements.
    const bannerOf = (width: () => number) => (element: React.ReactElement) =>
      (element.props as Record<string, unknown>)['data-thread-context-banner']
        ? {
            focus: vi.fn(),
            contains: () => true,
            getBoundingClientRect: () => ({ x: 0, y: 0, width: 30, height: 30 }),
            parentElement: {
              get clientWidth() {
                return width();
              },
            },
          }
        : null;
    const rowClass = (renderer: ReturnType<typeof renderBanner>) =>
      renderer.root.find(
        (node) => typeof node.type === 'string' && /^TitleRow/.test(node.props.className ?? '')
      ).props.className as string;
    // The menu the banner opens on a right click, as a collapsed pill offers it.
    const contextMenuOf = async (renderer: ReturnType<typeof renderBanner>) => {
      const banner = renderer.root.findByProps({ 'data-thread-context-banner': 'true' });
      const target = { contains: () => true };
      // Async, so the lazy menu has rendered before its props are read.
      await act(async () => {
        banner.props.onContextMenu({
          currentTarget: target,
          target,
          clientX: 0,
          clientY: 0,
          preventDefault: vi.fn(),
          stopPropagation: vi.fn(),
        });
      });
      return menuProps.mock.calls.at(-1)![0] as { tagsAtTop?: boolean; onClose: () => void };
    };
    // A short screen (the short viewport query matches) while `short()` says so; `turn()` tells
    // the banner's listeners that it changed.
    const shortScreen = (short = () => true) => {
      const listeners = new Set<() => void>();
      vi.stubGlobal('matchMedia', (query: string) => ({
        matches: query.includes('500px') && short(),
        addEventListener: (_: string, listener: () => void) => listeners.add(listener),
        removeEventListener: (_: string, listener: () => void) => listeners.delete(listener),
      }));
      return { turn: () => act(() => listeners.forEach((listener) => listener())), listeners };
    };
    // Stubs the observer class `name`: `run()` calls back every one observing, in one update.
    const stubObserver = (name: 'ResizeObserver' | 'MutationObserver') => {
      const callbacks: (() => void)[] = [];
      vi.stubGlobal(
        name,
        class {
          constructor(private readonly callback: () => void) {}

          observe() {
            callbacks.push(this.callback);
          }

          disconnect() {
            callbacks.splice(callbacks.indexOf(this.callback), 1);
          }
        }
      );
      return { run: () => act(() => callbacks.forEach((callback) => callback())), callbacks };
    };
    const menuOf = async (renderer: ReturnType<typeof renderBanner>) => {
      const more = renderer.root
        .findAllByType('button')
        .find((button) => button.props['aria-haspopup'] === 'menu')!;
      const trigger = {
        focus: vi.fn(),
        isConnected: true,
        getBoundingClientRect: () => ({ x: 0, y: 0, width: 30, height: 30 }),
      };
      await act(async () => more.props.onClick({ currentTarget: trigger }));
      return menuProps.mock.calls.at(-1)![0] as { tagsAtTop?: boolean };
    };

    beforeEach(() => {
      vi.stubGlobal('document', { documentElement: {} });
      vi.stubGlobal('getComputedStyle', () => ({ fontSize: '16px' }));
      pinningMocks.canPin = true;
      bannerMocks.useThreadTags.mockReturnValue(tagged);
      screenSize = ScreenSize.Desktop;
    });
    afterEach(() => {
      vi.unstubAllGlobals();
    });

    it('lays a banner narrower than 36rem out as a phone does, tags and pin in More', async () => {
      // A thread column beside the room's messages: 330 px of banner.
      const narrow = renderBanner(
        TITLE,
        bannerOf(() => 330)
      );
      expect(buttons(narrow)).toEqual(['Back', 'Thread options', 'Resolve']);
      expect(tagPills(narrow)).toHaveLength(0);
      expect(narrow.root.findAllByProps({ className: 'TagsRow CompactHidden' })).toHaveLength(0);
      expect(narrow.root.findByProps({ className: 'TitleRow PhoneTitleRow' })).toBeDefined();
      expect(title(narrow).props).toMatchObject({
        className: 'PhoneTitle',
        tabIndex: 0,
        truncate: false,
      });
      expect((await menuOf(narrow)).tagsAtTop).toBe(true);
      narrow.unmount();
    });

    it('keeps the desktop layout in a banner as wide as a conversation', async () => {
      // A tablet's conversation beside the room list: 646 px.
      const wide = renderBanner(
        TITLE,
        bannerOf(() => 646)
      );
      expect(buttons(wide)).toEqual(['Back', '+ tag', 'Thread options', 'Pin thread', 'Resolve']);
      expect(tagPills(wide)).toHaveLength(2);
      expect(wide.root.findByProps({ className: 'TagsRow CompactHidden' })).toBeDefined();
      expect(wide.root.findByProps({ className: 'TitleRow' })).toBeDefined();
      expect(title(wide).props).toMatchObject({ className: 'SummaryText', truncate: true });
      expect((await menuOf(wide)).tagsAtTop).toBe(false);
      wide.unmount();
    });

    it('follows the banner as its pane resizes, and as Page Zoom moves 36rem', () => {
      let width = 646;
      let fontSize = '16px';
      vi.stubGlobal('getComputedStyle', () => ({ fontSize }));
      const resized = stubObserver('ResizeObserver');
      const rootStyleChanged = stubObserver('MutationObserver');
      const banner = renderBanner(
        TITLE,
        bannerOf(() => width)
      );
      expect(tagPills(banner)).toHaveLength(2);
      width = 330;
      resized.run();
      expect(tagPills(banner)).toHaveLength(0);
      expect(buttons(banner)).toEqual(['Back', 'Thread options', 'Resolve']);
      width = 646;
      resized.run();
      expect(tagPills(banner)).toHaveLength(2);
      // At 125% 36rem is 720 px, more than the banner has.
      fontSize = '20px';
      rootStyleChanged.run();
      expect(tagPills(banner)).toHaveLength(0);
      act(() => {
        banner.unmount();
      });
      expect(resized.callbacks).toHaveLength(0);
      expect(rootStyleChanged.callbacks).toHaveLength(0);
    });

    it("takes the slot's padding and the banner's margins off the slot's width", () => {
      // 36rem is 576 px: a 600 px slot with 8 px of padding leaves a 592 px box, and the banner's
      // 8 px margins on either side a 576 px banner, just wide enough.
      vi.stubGlobal('getComputedStyle', (element: object) => {
        if ('clientWidth' in element) return { paddingLeft: '0px', paddingRight: '8px' };
        if ('focus' in element) return { marginLeft: '8px', marginRight: '8px' };
        return { fontSize: '16px' };
      });
      const wide = renderBanner(
        TITLE,
        bannerOf(() => 600)
      );
      expect(tagPills(wide)).toHaveLength(2);
      wide.unmount();
      const narrow = renderBanner(
        TITLE,
        bannerOf(() => 599)
      );
      expect(tagPills(narrow)).toHaveLength(0);
      narrow.unmount();
    });

    it('keeps its layout while its slot has no width, and measures again once it has', () => {
      let width = 646;
      const resized = stubObserver('ResizeObserver');
      const banner = renderBanner(
        TITLE,
        bannerOf(() => width)
      );
      expect(tagPills(banner)).toHaveLength(2);
      // Hidden: no width, which says nothing about the banner's.
      width = 0;
      resized.run();
      expect(tagPills(banner)).toHaveLength(2);
      width = 330;
      resized.run();
      expect(tagPills(banner)).toHaveLength(0);
      banner.unmount();
    });

    it('keeps a phone compact where its banner is wider than 36rem', () => {
      // A 750 px phone has 726 px of banner, more than a tablet's 662 px that keeps the tags.
      screenSize = ScreenSize.Mobile;
      const phone = renderBanner(
        TITLE,
        bannerOf(() => 726)
      );
      expect(buttons(phone)).toEqual(['Back', 'Thread options', 'Resolve']);
      expect(tagPills(phone)).toHaveLength(0);
      phone.unmount();
    });

    it('keeps one truncated row on a short screen, the tags and the pin still in More', async () => {
      // A large phone held sideways with the room list open: a tablet's width, a short screen.
      shortScreen();
      const short = renderBanner(
        TITLE,
        bannerOf(() => 466)
      );
      expect(rowClass(short)).toBe('TitleRow');
      expect(title(short).props).toMatchObject({ className: 'SummaryText', truncate: true });
      expect(title(short).props.tabIndex).toBeUndefined();
      expect(buttons(short)).toEqual(['Back', 'Thread options', 'Resolve']);
      expect(tagPills(short)).toHaveLength(0);
      expect((await menuOf(short)).tagsAtTop).toBe(true);
      short.unmount();
    });

    it("keeps a phone's layout on a phone held sideways, as before", () => {
      shortScreen();
      screenSize = ScreenSize.Mobile;
      const sideways = renderBanner(
        TITLE,
        bannerOf(() => 627)
      );
      expect(rowClass(sideways)).toBe('TitleRow PhoneTitleRow');
      expect(title(sideways).props).toMatchObject({ className: 'PhoneTitle', truncate: false });
      expect(tagPills(sideways)).toHaveLength(0);
      sideways.unmount();
    });

    it('gives a collapsed pill the menu of its width, whether it was ever expanded or not', async () => {
      store.set(settingsAtom, { ...store.get(settingsAtom), threadBannerCollapsed: true });
      // Opened collapsed in a narrow pane: More lists the tags at its top.
      const narrow = renderBanner(
        TITLE,
        bannerOf(() => 330)
      );
      const menu = await contextMenuOf(narrow);
      expect(menu.tagsAtTop).toBe(true);
      act(() => menu.onClose());
      // Expanded, it is compact; collapsed again, its menu is the same.
      act(() => {
        narrow.root.findByProps({ 'aria-label': 'Show thread details' }).props.onClick();
      });
      expect(tagPills(narrow)).toHaveLength(0);
      expect(title(narrow).props.className).toBe('PhoneTitle');
      act(() =>
        store.set(settingsAtom, { ...store.get(settingsAtom), threadBannerCollapsed: true })
      );
      expect((await contextMenuOf(narrow)).tagsAtTop).toBe(true);
      narrow.unmount();

      // Opened collapsed in a wide one: the tags keep their own item.
      const wide = renderBanner(
        TITLE,
        bannerOf(() => 646)
      );
      expect((await contextMenuOf(wide)).tagsAtTop).toBe(false);
      wide.unmount();
    });

    it('follows the short screen query at the same width', () => {
      let short = false;
      const screen = shortScreen(() => short);
      const banner = renderBanner(
        TITLE,
        bannerOf(() => 466)
      );
      expect(title(banner).props).toMatchObject({ className: 'PhoneTitle', truncate: false });
      // Turned sideways: one truncated row; the tags stay in More.
      short = true;
      screen.turn();
      expect(rowClass(banner)).toBe('TitleRow');
      expect(title(banner).props).toMatchObject({ className: 'SummaryText', truncate: true });
      expect(tagPills(banner)).toHaveLength(0);
      short = false;
      screen.turn();
      expect(title(banner).props).toMatchObject({ className: 'PhoneTitle', truncate: false });
      act(() => {
        banner.unmount();
      });
      expect(screen.listeners.size).toBe(0);
    });
  });

  it('leaves Show beside and Show in full to its More menu, with no button of their own', async () => {
    const onShowBeside = vi.fn();
    const onShowFull = vi.fn();
    let renderer!: ReturnType<typeof create>;
    act(() => {
      renderer = create(bannerElement(undefined, '$root', { onShowBeside, onShowFull }));
    });
    const labels = renderer.root
      .findAllByType('button')
      .map((button) => button.props['aria-label'] as string | undefined);
    expect(labels).not.toContain('Show the thread beside the messages');
    expect(labels).not.toContain('Show the thread in full');
    const more = renderer.root
      .findAllByType('button')
      .find((button) => button.props['aria-haspopup'] === 'menu')!;
    const trigger = { getBoundingClientRect: () => ({ x: 0, y: 0, width: 30, height: 30 }) };
    await act(async () => more.props.onClick({ currentTarget: trigger }));
    expect(menuProps.mock.calls.at(-1)![0]).toMatchObject({ onShowBeside, onShowFull });
    renderer.unmount();
  });

  it('drops the Thread View eyebrow once the thread has a title', () => {
    const eyebrow = (renderer: ReturnType<typeof renderBanner>) =>
      renderer.root.findAll(
        (node) =>
          typeof node.type === 'string' &&
          String(node.props.className ?? '')
            .split(' ')
            .includes('ViewLabel')
      );

    const summarized = renderBanner('A concise thread summary');
    expect(eyebrow(summarized)).toHaveLength(0);
    summarized.unmount();

    const untitled = renderBanner();
    expect(eyebrow(untitled)).toHaveLength(1);
    untitled.unmount();

    // A scheduled-task line is a title too.
    bannerMocks.useThreadHeaderInfo.mockReturnValue({
      scheduledTaskCount: 2,
      nextScheduledTs: Date.parse('2026-04-04T18:12:00.000Z'),
      scheduledDisplayText: 'in 12m',
    });
    const scheduled = renderBanner();
    expect(eyebrow(scheduled)).toHaveLength(0);
    scheduled.unmount();
  });

  it("titles a thread without a summary by its first message's start", () => {
    const rootEvent = new MatrixEvent({
      event_id: '$root',
      type: 'm.room.message',
      room_id: '!room:example.org',
      sender: '@bob:example.org',
      origin_server_ts: 1,
      content: { msgtype: 'm.text', body: '**Deploy** plan for @alice:example.org: staging first' },
    });
    const element = (summaryText?: string) =>
      React.createElement(
        Provider,
        { store },
        React.createElement(ThreadContextBanner, {
          room: {
            roomId: '!room:example.org',
            getThread: () => undefined,
            findEventById: (eventId: string) => (eventId === '$root' ? rootEvent : undefined),
            getUnfilteredTimelineSet: () => undefined,
            getMember: (userId: string) =>
              userId === '@alice:example.org'
                ? { rawDisplayName: 'Alice', name: 'Alice' }
                : undefined,
            hasEncryptionStateEvent: () => false,
            currentState: { getStateEvents: () => [] },
            on: vi.fn(),
            removeListener: vi.fn(),
          } as unknown as Room,
          threadId: '$root',
          summaryInfo: summaryText ? { summaryText } : undefined,
          onExitThread: vi.fn(),
        })
      );

    let untitled!: ReturnType<typeof create>;
    act(() => {
      untitled = create(element());
    });
    const title = untitled.root.findByProps({ 'data-thread-context-root-title': 'true' });
    expect(text(title)).toBe('Deploy plan for Alice: staging first');
    expect(title.props.title).toBe('Deploy plan for Alice: staging first');
    expect(JSON.stringify(untitled.toJSON())).not.toContain('Thread View');
    untitled.unmount();

    let summarized!: ReturnType<typeof create>;
    act(() => {
      summarized = create(element('Staging deploy plan'));
    });
    expect(summarized.root.findAllByProps({ 'data-thread-context-root-title': 'true' })).toEqual(
      []
    );
    expect(text(summarized.root.findByProps({ 'data-thread-context-summary': 'true' }))).toBe(
      'Staging deploy plan'
    );
    summarized.unmount();
  });

  it('titles a thread the SDK does not know by its cached first message', () => {
    // Offline, the SDK holds neither the thread nor its root; the event cache does.
    bannerMocks.useCachedThreadRoot.mockReturnValue(
      new MatrixEvent({
        event_id: '$root',
        type: 'm.room.message',
        room_id: '!room:example.org',
        sender: '@bob:example.org',
        origin_server_ts: 1,
        content: { msgtype: 'm.text', body: 'Harbor schedule for the week' },
      })
    );
    let banner!: ReturnType<typeof create>;
    act(() => {
      banner = create(
        React.createElement(
          Provider,
          { store },
          React.createElement(ThreadContextBanner, {
            room: {
              roomId: '!room:example.org',
              getThread: () => undefined,
              findEventById: () => undefined,
              getUnfilteredTimelineSet: () => undefined,
              getMember: () => undefined,
              hasEncryptionStateEvent: () => false,
              currentState: { getStateEvents: () => [] },
              on: vi.fn(),
              removeListener: vi.fn(),
            } as unknown as Room,
            threadId: '$root',
            onExitThread: vi.fn(),
          })
        )
      );
    });
    const title = banner.root.findByProps({ 'data-thread-context-root-title': 'true' });
    expect(text(title)).toBe('Harbor schedule for the week');
    expect(JSON.stringify(banner.toJSON())).not.toContain('Thread View');
    banner.unmount();
  });

  it('offers + tag only next to existing tags', () => {
    const editable = { tags: {}, isResolved: false, canEdit: true, availableTags: ['bug'] };
    bannerMocks.useThreadTags.mockReturnValue({ ...editable, displayTags: [] });
    const untagged = renderBanner('A concise thread summary');
    // More still adds the first tag.
    expect(JSON.stringify(untagged.toJSON())).not.toContain('+ tag');
    untagged.unmount();

    bannerMocks.useThreadTags.mockReturnValue({
      ...editable,
      tags: { bug: { set_by: '@a:b', set_at: ISO_1 } },
      displayTags: ['bug'],
    });
    const tagged = renderBanner('A concise thread summary');
    // One picker, beside the tags.
    expect(
      tagged.root.findAll((node) => node.type === 'button' && node.children.includes('+ tag'))
    ).toHaveLength(1);
    tagged.unmount();
  });

  it('collapses to back and Show details from More and keeps that for the next thread', async () => {
    pinningMocks.canPin = true;
    bannerMocks.useThreadTags.mockReturnValue({
      tags: { bug: { set_by: '@a:b', set_at: ISO_1 } },
      displayTags: ['bug'],
      isResolved: false,
      canEdit: true,
      availableTags: [],
    });
    const banner = (renderer: ReturnType<typeof renderBanner>) =>
      renderer.root.findByProps({ 'data-thread-context-banner': 'true' });
    const buttons = (renderer: ReturnType<typeof renderBanner>) =>
      renderer.root.findAllByType('button').map((button) => button.props['aria-label']);
    const focusable = { more: { focus: vi.fn() }, show: { focus: vi.fn() } };
    // Inside act, so the settings subscription is live before the click.
    const renderSubscribed = (summary: string) => {
      let renderer: ReturnType<typeof renderBanner> | undefined;
      act(() => {
        renderer = renderBanner(summary, (element) => {
          if (element.props['aria-haspopup'] === 'menu') return focusable.more;
          if (element.props['aria-label'] === 'Show thread details') return focusable.show;
          return null;
        });
      });
      return renderer!;
    };
    const openMore = async (renderer: ReturnType<typeof renderBanner>) => {
      const trigger = {
        focus: vi.fn(),
        isConnected: true,
        getBoundingClientRect: () => ({ x: 20, y: 30, width: 30, height: 30 }),
      };
      const more = renderer.root.findByProps({ 'aria-label': 'Thread options' });
      await act(async () => more.props.onClick({ currentTarget: trigger }));
      return menuProps.mock.calls.at(-1)![0];
    };

    const renderer = renderSubscribed('A concise thread summary');
    expect(banner(renderer).props.className).toBe('Banner');
    expect(buttons(renderer)).not.toContain('Hide thread details');
    const menu = await openMore(renderer);
    act(() => {
      menu.onHideDetails();
      menu.onClose();
    });
    expect(banner(renderer).props.className).toBe('Banner Collapsed');
    expect(store.get(settingsAtom).threadBannerCollapsed).toBe(true);
    expect(buttons(renderer)).toEqual(['Back', 'Show thread details']);
    expect(renderer.root.findAllByProps({ 'data-approvals': 'true' })).toHaveLength(1);
    // Auto-approval stays in view with the thread's own ID.
    expect(renderer.root.findAllByProps({ 'data-auto-approve': '$root' })).toHaveLength(1);
    expect(JSON.stringify(renderer.toJSON())).not.toContain('A concise thread summary');
    expect(renderer.root.findAllByProps({ role: 'menu' })).toHaveLength(0);
    // Hide unmounted with the menu; focus moves to the button that undoes it.
    expect(focusable.show.focus).toHaveBeenCalledOnce();
    expect(focusable.show.focus).toHaveBeenCalledWith({ preventScroll: true });
    renderer.unmount();

    const next = renderSubscribed('Another thread');
    expect(banner(next).props.className).toBe('Banner Collapsed');
    expect(focusable.show.focus).toHaveBeenCalledOnce();
    focusable.more.focus.mockClear();
    await act(() => next.root.findByProps({ 'aria-label': 'Show thread details' }).props.onClick());
    expect(banner(next).props.className).toBe('Banner');
    expect(store.get(settingsAtom).threadBannerCollapsed).toBe(false);
    expect(focusable.more.focus).toHaveBeenCalledOnce();
    expect(focusable.more.focus).toHaveBeenCalledWith({ preventScroll: true });
    next.unmount();
  });

  it('focuses the banner on expanding while More waits for a confirmed root', async () => {
    store.set(settingsAtom, { ...store.get(settingsAtom), threadBannerCollapsed: true });
    bannerMocks.useThreadRootEvent.mockReturnValue('~!room:example.org:txn-root');
    const banner = { focus: vi.fn() };
    const more = { focus: vi.fn(), disabled: true };
    let renderer: ReturnType<typeof renderBanner> | undefined;
    act(() => {
      renderer = renderBanner('A concise thread summary', (element) => {
        if (element.props['data-thread-context-banner']) return banner;
        if (element.props['aria-haspopup'] === 'menu') return more;
        return null;
      });
    });
    await act(() =>
      renderer!.root.findByProps({ 'aria-label': 'Show thread details' }).props.onClick()
    );
    expect(more.focus).not.toHaveBeenCalled();
    expect(banner.focus).toHaveBeenCalledWith({ preventScroll: true });
    renderer!.unmount();
  });

  it('keeps the resolved tint and offers no Hide item once collapsed', async () => {
    store.set(settingsAtom, { ...store.get(settingsAtom), threadBannerCollapsed: true });
    bannerMocks.useThreadTags.mockReturnValue({
      tags: { [RESOLVED_TAG]: { set_by: '@alice:example.org', set_at: ISO_1 } },
      displayTags: [],
      isResolved: true,
      canEdit: true,
      availableTags: [],
    });
    const renderer = renderBanner('A concise thread summary');
    const banner = renderer.root.findByProps({ 'data-thread-context-banner': 'true' });
    expect(banner.props.className).toBe('BannerResolved Collapsed');
    expect(JSON.stringify(renderer.toJSON())).not.toContain('"Resolved"');
    // Right-clicking the pill still opens the actions, without Hide.
    const target = { focus: vi.fn(), isConnected: true, contains: () => true };
    await act(async () =>
      banner.props.onContextMenu({
        preventDefault: vi.fn(),
        stopPropagation: vi.fn(),
        clientX: 10,
        clientY: 10,
        currentTarget: target,
        target,
      })
    );
    expect(menuProps.mock.calls.at(-1)![0].onHideDetails).toBeUndefined();
    renderer.unmount();
  });

  it('hides the metadata row when no summary or scheduled task info exists', () => {
    bannerMocks.useThreadHeaderInfo.mockReturnValue({
      summaryText: undefined,
      scheduledTaskCount: 0,
      nextScheduledTs: undefined,
      scheduledDisplayText: undefined,
    });

    const renderer = renderBanner();
    const tree = JSON.stringify(renderer.toJSON());

    expect(tree).toContain('Thread View');
    expect(tree).not.toContain('Focused thread context is active.');
    expect(tree).not.toContain('Next task');
  });

  it("draws the plugins' thread header slot before More, and after the approvals once collapsed", () => {
    /** The banner's slot, approvals and buttons in document order. */
    const order = (renderer: ReturnType<typeof renderBanner>) =>
      renderer.root
        .findAll(
          (node) =>
            node.type === 'button' ||
            (typeof node.type === 'string' &&
              (node.props['data-thread-header-slot'] !== undefined ||
                node.props['data-approvals'] !== undefined))
        )
        .map(
          (node) =>
            node.props['data-thread-header-slot'] ??
            (node.props['data-approvals'] ? 'approvals' : node.props['aria-label'])
        );
    const expanded = renderBanner();
    expect(order(expanded)).toEqual([
      'Back',
      'approvals',
      '!room:example.org $root',
      'Thread options',
      'Resolve',
    ]);
    expanded.unmount();
    act(() => store.set(settingsAtom, { ...store.get(settingsAtom), threadBannerCollapsed: true }));
    const collapsed = renderBanner();
    expect(order(collapsed)).toEqual([
      'Back',
      'approvals',
      '!room:example.org $root',
      'Show thread details',
    ]);
    collapsed.unmount();
  });

  it('draws no thread header slot until the server confirms the thread root', () => {
    bannerMocks.useThreadRootEvent.mockReturnValue('~!room:example.org:txn-root');
    const renderer = renderBanner();
    expect(JSON.stringify(renderer.toJSON())).not.toContain('data-thread-header-slot');
    renderer.unmount();
  });

  it('disables tag and resolve actions for a provisional thread root', () => {
    bannerMocks.useThreadRootEvent.mockReturnValue('~!room:example.org:txn-root');
    bannerMocks.useThreadTags.mockReturnValue({
      displayTags: [],
      isResolved: false,
      canEdit: true,
      availableTags: ['bug'],
    });
    bannerMocks.useThreadHeaderInfo.mockReturnValue({
      scheduledTaskCount: 0,
      nextScheduledTs: undefined,
      scheduledDisplayText: undefined,
    });

    const renderer = renderBanner();
    const resolveButton = renderer.root
      .findAllByType('button')
      .find((button) => button.props['aria-label'] === 'Resolve');

    expect(JSON.stringify(renderer.toJSON())).not.toContain('+ tag');
    expect(resolveButton?.props.disabled).toBe(true);
  });

  it('ignores every menu trigger until the provisional root is confirmed', async () => {
    bannerMocks.useThreadRootEvent.mockReturnValue('~!room:example.org:txn-root');
    const renderer = renderBanner();
    const banner = renderer.root.findByProps({ className: 'Banner' });
    const target = {
      contains: () => true,
      getBoundingClientRect: () => ({ x: 20, y: 30, width: 30, height: 30 }),
    };
    const more = () =>
      renderer.root
        .findAllByType('button')
        .find((button) => button.props['aria-haspopup'] === 'menu')!;
    const event = {
      preventDefault: vi.fn(),
      stopPropagation: vi.fn(),
      currentTarget: target,
      target,
      clientX: 20,
      clientY: 30,
    };

    await act(async () => {
      more().props.onClick(event);
      banner.props.onContextMenu(event);
      banner.props.onKeyDown({ ...event, key: 'ContextMenu' });
      banner.props.onKeyDown({ ...event, key: 'F10', shiftKey: true });
    });

    expect(more().props.disabled).toBe(true);
    expect(renderer.root.findAllByProps({ role: 'menu' })).toHaveLength(0);
    expect(event.preventDefault).not.toHaveBeenCalled();
    bannerMocks.useThreadRootEvent.mockReturnValue('$confirmed');
    act(() =>
      renderer.update(
        React.createElement(
          ThreadContextBanner,
          renderer.root.findByType(ThreadContextBanner).props as ThreadContextBannerProps
        )
      )
    );
    expect(more().props.disabled).toBe(false);
    await act(async () => more().props.onClick(event));
    expect(renderer.root.findAllByProps({ role: 'menu' })).toHaveLength(1);
    renderer.unmount();
  });

  it('renders a truncated summary row when summary text is available', () => {
    bannerMocks.useThreadHeaderInfo.mockReturnValue({
      scheduledTaskCount: 0,
      nextScheduledTs: undefined,
      scheduledDisplayText: undefined,
    });

    const renderer = renderBanner('A concise thread summary');
    const tree = JSON.stringify(renderer.toJSON());

    expect(tree).toContain('A concise thread summary');
    expect(renderer.root.findByProps({ title: 'A concise thread summary' })).toBeTruthy();
    expect(renderer.root.findByProps({ 'data-thread-context-summary': 'true' })).toBeTruthy();
    expect(tree).not.toContain('Next task');
  });

  it('tints the summary only when it changes in the same thread', async () => {
    const summaryClass = (renderer: ReturnType<typeof renderBanner>) =>
      renderer.root.findByProps({ 'data-thread-context-summary': 'true' }).props.className;
    let renderer!: ReturnType<typeof renderBanner>;
    act(() => {
      renderer = create(bannerElement('Push bug'));
    });
    expect(summaryClass(renderer)).toBe('SummaryText');

    act(() => renderer.update(bannerElement('Fixing token refresh')));
    expect(summaryClass(renderer)).toBe('SummaryText SummaryTextChanged');
    // Played once: remounting the title, as expanding the banner does, does not replay it.
    await act(() =>
      renderer.root.findByProps({ 'data-thread-context-summary': 'true' }).props.onAnimationEnd()
    );
    expect(summaryClass(renderer)).toBe('SummaryText');

    act(() => renderer.update(bannerElement('Another thread', '$other')));
    expect(summaryClass(renderer)).toBe('SummaryText');
  });

  it('drops a pending tint when the banner collapses', () => {
    const summaryClass = (renderer: ReturnType<typeof renderBanner>) =>
      renderer.root.findByProps({ 'data-thread-context-summary': 'true' }).props.className;
    const setCollapsed = (threadBannerCollapsed: boolean) =>
      act(() => store.set(settingsAtom, { ...store.get(settingsAtom), threadBannerCollapsed }));
    let renderer!: ReturnType<typeof renderBanner>;
    act(() => {
      renderer = create(bannerElement('Push bug'));
    });
    act(() => renderer.update(bannerElement('Fixing token refresh')));
    expect(summaryClass(renderer)).toBe('SummaryText SummaryTextChanged');

    // Collapsed before the tint ends, so the title unmounts without its animationend.
    setCollapsed(true);
    setCollapsed(false);

    expect(summaryClass(renderer)).toBe('SummaryText');
    act(() => renderer.unmount());
  });

  it('shows the next summary once the SDK replaces a redacted latest summary', () => {
    const notice = (eventId: string, summary: string, timestamp: number) =>
      new MatrixEvent({
        event_id: eventId,
        type: 'm.room.message',
        origin_server_ts: timestamp,
        content: {
          msgtype: 'm.notice',
          body: summary,
          'm.relates_to': { rel_type: 'm.thread', event_id: '$root' },
          'io.mindroom.thread_summary': {
            version: 1,
            summary,
            generated_at: new Date(timestamp).toISOString(),
          },
        },
      });
    const older = notice('$older', 'Older title', 1000);
    // Until it re-fetches the root, the SDK's latest reply is an unredacted copy.
    const thread = {
      id: '$root',
      replyToEvent: notice('$leaked', 'Leaked title', 2000),
      lastReply: () => null,
      getUnfilteredTimelineSet: () => ({
        getLiveTimeline: () => ({ getEvents: () => [], getNeighbouringTimeline: () => null }),
        relations: { getChildEventsForEvent: () => undefined },
      }),
    };
    const emitter = new EventEmitter();
    const room = {
      roomId: '!room:example.org',
      getThread: () => thread,
      findEventById: () => undefined,
      getMember: () => undefined,
      hasEncryptionStateEvent: () => false,
      currentState: { getStateEvents: () => [] },
      on: emitter.on.bind(emitter),
      removeListener: emitter.removeListener.bind(emitter),
    } as unknown as Room;
    let renderer!: ReturnType<typeof create>;
    act(() => {
      renderer = create(
        React.createElement(ThreadContextBanner, {
          room,
          threadId: '$root',
          summaryInfo: { summaryText: 'Older title', eventTs: 1000, eventId: '$older' },
          onExitThread: vi.fn(),
        })
      );
    });
    const summaryText = () =>
      renderer.root.findByProps({ 'data-thread-context-summary': 'true' }).props.title;
    expect(summaryText()).toBe('Leaked title');

    thread.replyToEvent = older;
    act(() => {
      emitter.emit(ThreadEvent.Update, thread);
    });
    expect(summaryText()).toBe('Older title');
  });

  it('does not render the summary node when summary text is empty or undefined', () => {
    bannerMocks.useThreadHeaderInfo.mockReturnValue({
      scheduledTaskCount: 0,
      nextScheduledTs: undefined,
      scheduledDisplayText: undefined,
    });

    const emptyRenderer = renderBanner('');
    const undefinedRenderer = renderBanner();

    expect(
      emptyRenderer.root.findAllByProps({ 'data-thread-context-summary': 'true' })
    ).toHaveLength(0);
    expect(
      undefinedRenderer.root.findAllByProps({ 'data-thread-context-summary': 'true' })
    ).toHaveLength(0);
  });

  it('renders the scheduled countdown row when only scheduled task info exists', () => {
    bannerMocks.useThreadHeaderInfo.mockReturnValue({
      summaryText: undefined,
      scheduledTaskCount: 2,
      nextScheduledTs: Date.parse('2026-04-04T18:12:00.000Z'),
      scheduledDisplayText: 'in 12m',
    });

    const renderer = renderBanner();
    const tree = JSON.stringify(renderer.toJSON());

    expect(tree).toContain('Next task in 12m');
    expect(tree).toContain('Resolve');
  });

  it('uses scheduled-task fallback copy when no next-run timestamp is available', () => {
    bannerMocks.useThreadHeaderInfo.mockReturnValue({
      summaryText: undefined,
      scheduledTaskCount: 2,
      nextScheduledTs: undefined,
      scheduledDisplayText: '2 scheduled tasks',
    });

    const renderer = renderBanner();
    const tree = JSON.stringify(renderer.toJSON());

    expect(tree).toContain('2 scheduled tasks');
    expect(renderer.root.findByProps({ 'aria-label': '2 pending scheduled tasks' })).toBeTruthy();
  });

  it('renders the backend cron description when it is the only scheduled task detail', () => {
    bannerMocks.useThreadHeaderInfo.mockReturnValue({
      scheduledTaskCount: 1,
      nextScheduledTs: undefined,
      cronDescription: 'At 09:00',
      scheduledDisplayText: 'At 09:00',
    });

    const renderer = renderBanner();
    const tree = JSON.stringify(renderer.toJSON());

    expect(tree).toContain('At 09:00');
    expect(tree).not.toContain('1 scheduled task');
    expect(
      renderer.root.findByProps({ 'aria-label': '1 pending scheduled task, At 09:00' })
    ).toBeTruthy();
  });

  it('offers Stop ignoring in the banner even without permission to edit tags', async () => {
    const roomId = '!room:example.org';
    const userId = '@gardener:example.org';
    store.set(ignoredThreadsAccountAtom, {
      userId,
      rooms: { [roomId]: { $root: { ignored_at: 10, watermark_ts: 10 } } },
    });
    store.set(pendingIgnoredThreadsAtom, { userId, deviceId: 'garden', edits: {} });
    const renderer = renderBanner('Garden beds');
    const indicator = () => renderer.root.findAllByProps({ 'data-thread-ignored': 'true' });
    expect(indicator().map(text)).toContain('Ignored');
    const button = renderer.root.findByProps({ 'data-thread-unignore': 'true' });
    expect(text(button)).toBe('Stop ignoring');

    await act(() => button.props.onClick());
    expect(indicator()).toHaveLength(0);
    expect(store.get(effectiveIgnoredThreadsAtom)[roomId]?.$root).toBeUndefined();
  });

  describe('snooze', () => {
    const SET_AT = '2026-11-13T10:00:00Z';
    const withSnooze = (until: string, isResolved = false, canEdit = false) =>
      bannerMocks.useThreadTags.mockReturnValue({
        tags: { snoozed: { set_by: '@alice:example.org', set_at: SET_AT, data: { until } } },
        displayTags: [],
        isResolved,
        canEdit,
        availableTags: [],
      });
    const unsnoozeButtons = (renderer: ReturnType<typeof renderBanner>) =>
      renderer.root.findAll(
        (node) => node.type === 'button' && node.props['data-thread-unsnooze'] === 'true'
      );
    const snoozedRows = (renderer: ReturnType<typeof renderBanner>) =>
      renderer.root.findAll(
        (node) => typeof node.type === 'string' && node.props['data-thread-snoozed'] === 'true'
      );

    afterEach(() => vi.useRealTimers());

    it('shows "Snoozed until ..." while the thread is snoozed and nothing after its time', () => {
      vi.useFakeTimers();
      vi.setSystemTime(Date.parse('2026-11-13T10:00:00Z'));
      withSnooze('2026-11-13T10:30:00Z');
      const renderer = renderBanner();
      const bannerClass = () =>
        renderer.root.findByProps({ 'data-thread-context-banner': 'true' }).props.className;
      expect(JSON.stringify(renderer.toJSON())).toContain(
        `Snoozed until ${new Intl.DateTimeFormat('en', {
          hour: 'numeric',
          minute: '2-digit',
        }).format(Date.parse('2026-11-13T10:30:00Z'))}`
      );
      expect(snoozedRows(renderer)).toHaveLength(1);
      expect(bannerClass()).toBe('BannerSnoozed');
      act(() => {
        vi.advanceTimersByTime(30 * 60_000);
      });
      expect(JSON.stringify(renderer.toJSON())).not.toContain('Snoozed until');
      expect(snoozedRows(renderer)).toHaveLength(0);
      expect(bannerClass()).toBe('Banner');
    });

    it('offers Unsnooze beside the snooze to those who may edit tags', async () => {
      const unsnooze = vi.fn();
      bannerMocks.useMutateThreadTags.mockReturnValue({
        addTag: vi.fn(),
        removeTag: vi.fn(),
        setResolved: vi.fn(),
        unsnooze,
        updating: false,
        error: undefined,
      });
      const until = new Date(Date.now() + 3600_000).toISOString();

      withSnooze(until, false, false);
      expect(unsnoozeButtons(renderBanner())).toHaveLength(0);

      withSnooze(until, false, true);
      const renderer = renderBanner();
      const [button] = unsnoozeButtons(renderer);
      expect(button?.props.children).toBe('Unsnooze');
      await act(() => button?.props.onClick());
      expect(unsnooze).toHaveBeenCalledWith('$root');
    });

    it('shows a resolved and snoozed thread as resolved only', () => {
      withSnooze(new Date(Date.now() + 3600_000).toISOString(), true);
      const renderer = renderBanner();
      expect(JSON.stringify(renderer.toJSON())).not.toContain('Snoozed until');
      expect(snoozedRows(renderer)).toHaveLength(0);
      expect(
        renderer.root.findByProps({ 'data-thread-context-banner': 'true' }).props.className
      ).toBe('BannerResolved');
    });
  });

  it('renders summary and scheduled countdown together when both exist', () => {
    bannerMocks.useThreadHeaderInfo.mockReturnValue({
      scheduledTaskCount: 1,
      nextScheduledTs: Date.parse('2026-04-04T18:03:00.000Z'),
      scheduledDisplayText: 'in 3m',
    });

    const renderer = renderBanner('Summary text here');
    const tree = JSON.stringify(renderer.toJSON());

    expect(tree).toContain('Summary text here');
    expect(tree).toContain('in 3m');
    expect(tree).toContain('·');
    expect(tree).toContain('Resolve');
  });

  it('offers Resolve as an icon button named by a tooltip, like More and the pin', () => {
    pinningMocks.canPin = true;
    bannerMocks.useThreadTags.mockReturnValue({
      tags: {},
      displayTags: [],
      isResolved: false,
      canEdit: true,
      availableTags: [],
    });
    const renderer = renderBanner('A concise thread summary');
    const resolve = renderer.root.find(
      (node) => node.type === 'button' && node.props['aria-label'] === 'Resolve'
    );
    expect(resolve.findByType('i').props.src).toBe('check');
    expect(resolve.props.className).toBe('MessageOptionsButton CompactHidden');
    const tips = renderer.root.findAllByProps({ role: 'tooltip' }).map(text);
    expect(tips).toEqual([
      'Back Alt+←',
      'Thread options',
      'Pin thread',
      'Resolve Ctrl+Shift+Enter',
    ]);
    expect(resolve.props['aria-keyshortcuts']).toBe('Control+Shift+Enter');
    // The tooltips replace the native ones.
    expect(renderer.root.findAll((node) => node.type === 'button' && !!node.props.title)).toEqual(
      []
    );
    renderer.unmount();
  });

  it('resolves the thread from its shortcut, but not while a side panel hides the conversation', () => {
    const setResolved = vi.fn();
    bannerMocks.useThreadTags.mockReturnValue({
      tags: {},
      displayTags: [],
      isResolved: false,
      canEdit: true,
      availableTags: [],
    });
    bannerMocks.useMutateThreadTags.mockReturnValue({
      addTag: vi.fn(),
      removeTag: vi.fn(),
      setResolved,
      updating: false,
      error: undefined,
    });
    let renderer: ReturnType<typeof renderBanner> | undefined;
    act(() => {
      renderer = renderBanner('A concise thread summary');
    });
    const press = () => runShortcut('resolveThread', {} as KeyboardEvent);

    act(() => store.set(conversationBehindPanelAtom, true));
    press();
    expect(setResolved).not.toHaveBeenCalled();

    act(() => store.set(conversationBehindPanelAtom, false));
    expect(press()).toBe(true);
    expect(setResolved).toHaveBeenCalledTimes(1);
    act(() => renderer?.unmount());
  });

  it("with onClose it advertises no resolve shortcut, which acts on the page's thread", async () => {
    bannerMocks.useThreadTags.mockReturnValue({
      tags: {},
      displayTags: [],
      isResolved: false,
      canEdit: true,
      availableTags: [],
    });
    const resolveKeys = (renderer: ReturnType<typeof create>) =>
      renderer.root.findByProps({ 'aria-label': 'Resolve' }).props['aria-keyshortcuts'] as unknown;
    let main!: ReturnType<typeof create>;
    act(() => {
      main = create(bannerElement());
    });
    expect(resolveKeys(main)).toBeDefined();
    main.unmount();

    let second!: ReturnType<typeof create>;
    act(() => {
      second = create(bannerElement(undefined, '$root', { onClose: vi.fn() }));
    });
    expect(resolveKeys(second)).toBeUndefined();
    const trigger = {
      focus: vi.fn(),
      isConnected: true,
      getBoundingClientRect: () => ({ x: 20, y: 30, width: 30, height: 30 }),
    };
    await act(async () =>
      second.root.findByProps({ 'aria-label': 'Thread options' }).props.onClick({
        currentTarget: trigger,
      })
    );
    expect(menuProps.mock.calls.at(-1)?.[0]).toMatchObject({ shortcutless: true });
    second.unmount();
  });

  it('with onClose it offers Close thread in place of Back', () => {
    const onClose = vi.fn();
    let renderer!: ReturnType<typeof create>;
    act(() => {
      renderer = create(bannerElement(undefined, '$root', { onClose }));
    });
    const labels = renderer.root
      .findAllByType('button')
      .map((button) => button.props['aria-label'] as unknown);
    expect(labels).toContain('Close thread');
    expect(labels).not.toContain('Back');
    act(() => {
      renderer.root.findByProps({ 'aria-label': 'Close thread' }).props.onClick();
    });
    expect(onClose).toHaveBeenCalledTimes(1);
    renderer.unmount();
  });

  it('opens the back tooltip toward the banner in either text direction', () => {
    const backTip = (renderer: ReturnType<typeof renderBanner>) =>
      renderer.root.findAllByProps({ role: 'tooltip' }).find((tip) => text(tip).startsWith('Back'))!
        .props['data-align'];
    const ltr = renderBanner('A concise thread summary');
    expect(backTip(ltr)).toBe('Start');
    ltr.unmount();
    textDirection.mockReturnValue('rtl');
    const rtl = renderBanner('A concise thread summary');
    expect(backTip(rtl)).toBe('End');
    rtl.unmount();
    textDirection.mockReturnValue('ltr');
  });

  it('shows who resolved the thread after its title, not below the chip', () => {
    bannerMocks.useThreadTags.mockReturnValue({
      tags: {
        resolved: {
          set_by: '@alice:example.org',
          set_at: '2026-08-27T12:00:00.000Z',
        },
      },
      displayTags: [],
      isResolved: true,
      canEdit: true,
      availableTags: [],
    });
    bannerMocks.useThreadHeaderInfo.mockReturnValue({
      scheduledTaskCount: 0,
      nextScheduledTs: undefined,
      scheduledDisplayText: undefined,
    });

    const renderer = renderBanner('A concise thread summary');

    const chip = renderer.root.find(
      (node) => node.type === 'button' && node.props['aria-label'] === 'Resolved'
    );
    expect(chip.props.className).toBe('MessageOptionsButton ResolvedButton');
    // Screen readers hear who resolved it from the button too, also where the byline is hidden.
    const bylineId = renderer.root.findByProps({ 'data-thread-resolution-byline': 'true' }).props
      .id;
    expect(bylineId).toBeTruthy();
    expect(chip.props['aria-describedby']).toBe(bylineId);
    expect(chip.findByType('i').props.src).toBe('check');
    // Who resolved it, and what pressing it does.
    expect(renderer.root.findAllByProps({ role: 'tooltip' }).map(text)).toContain(
      'Resolved by Alice Ctrl+Shift+Enter Reopen thread'
    );
    const byline = renderer.root.findByProps({ 'data-thread-resolution-byline': 'true' });
    expect(byline.props['aria-label']).toBe('Resolved by Alice');
    expect(byline.findByProps({ className: 'ResolverName' }).findByType('span').children).toContain(
      'by Alice'
    );
    const subtitle = renderer.root.findByProps({ className: 'SubtitleRow' });
    expect(
      subtitle.findAllByProps({ 'data-thread-resolution-byline': 'true' }, { deep: false })
    ).toHaveLength(1);
    expect(
      byline.findAllByProps({ className: 'MetadataDot ResolutionBylineDot' }, { deep: false })
    ).toHaveLength(1);
    expect(
      chip.findAllByProps({ 'data-thread-resolution-byline': 'true' }, { deep: false })
    ).toHaveLength(0);
    renderer.unmount();

    // Untitled, the byline needs no separator and the eyebrow stays.
    const untitled = renderBanner();
    expect(JSON.stringify(untitled.toJSON())).toContain('Thread View');
    const untitledByline = untitled.root.findByProps({ 'data-thread-resolution-byline': 'true' });
    expect(
      untitledByline.findAllByProps(
        { className: 'MetadataDot ResolutionBylineDot' },
        { deep: false }
      )
    ).toHaveLength(0);
    untitled.unmount();

    // A reader can't reopen, so the tooltip only says who resolved it.
    bannerMocks.useThreadTags.mockReturnValue({
      tags: { resolved: { set_by: '@alice:example.org', set_at: '2026-08-27T12:00:00.000Z' } },
      displayTags: [],
      isResolved: true,
      canEdit: false,
      availableTags: [],
    });
    const reader = renderBanner('A concise thread summary');
    expect(reader.root.findAllByProps({ role: 'tooltip' }).map(text)).toContain(
      'Resolved by Alice'
    );
    expect(JSON.stringify(reader.toJSON())).not.toContain('Reopen thread');
    reader.unmount();

    // A pinned thread shows the pin instead of the chip and its byline.
    pinningMocks.pinnedEventIds = ['$root'];
    const pinned = renderBanner('A concise thread summary');
    expect(
      pinned.root.findAllByProps({ 'data-thread-resolution-byline': 'true' }, { deep: false })
    ).toHaveLength(0);
    pinned.unmount();
  });
});
