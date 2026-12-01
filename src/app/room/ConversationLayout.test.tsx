// @vitest-environment jsdom
import { createRef, useEffect, useState, type ReactNode, type RefObject } from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { createClient, Room } from 'matrix-js-sdk';
import { afterEach, expect, it, vi } from 'vitest';
import { HeaderInThread } from '../ui/styles/RoomOverlay.css';
import { usePaneCollapsed, usePassivePeek } from '../lib/hooks/usePaneCollapsed';
import { ConversationLayout } from './ConversationLayout';
import { HeaderInShortArea } from './RoomView.css';

const mx = createClient({ baseUrl: 'https://matrix.example.org', userId: '@alice:example.org' });
const room = new Room('!room:example.org', mx, '@alice:example.org');

const seen = vi.hoisted(() => ({
  jobs: [] as (string | null)[],
  approvals: [] as (string | undefined)[],
  jobsThrow: false,
  reported: [] as unknown[],
}));

vi.mock('../timeline/typing/RoomViewTyping', () => ({
  RoomViewTyping: ({
    threadId,
    threadOverview,
    onTypingNamesChange,
  }: Parameters<typeof import('../timeline/typing/RoomViewTyping').RoomViewTyping>[0]) => (
    <button
      type="button"
      data-testid="typing"
      data-overview={threadOverview}
      onClick={() => onTypingNamesChange?.(['Avery'])}
    >
      {threadId ?? 'room'}
    </button>
  ),
}));
vi.mock('../timeline/RoomViewFollowing', () => ({
  RoomViewFollowing: ({ threadId }: { threadId?: string }) => (
    <div data-testid="following">{threadId ?? 'room'}</div>
  ),
}));
vi.mock('../background-jobs/BackgroundJobsBar', () => ({
  BackgroundJobsBar: ({
    threadId,
    canCancel,
    readOnly = false,
    focusConversation,
    typingNames,
  }: {
    threadId: string | null;
    canCancel: boolean;
    readOnly?: boolean;
    focusConversation?: () => void;
    typingNames?: readonly string[];
  }) => {
    seen.jobs.push(threadId);
    if (seen.jobsThrow) throw new Error('jobs bar broke');
    return (
      <div
        data-testid="jobs"
        data-can-cancel={String(canCancel)}
        data-read-only={String(readOnly)}
        data-has-focus={String(typeof focusConversation === 'function')}
        data-typing-names={typingNames?.join(', ')}
      />
    );
  },
}));
vi.mock('../bug-reports/error-reporting/errorReporting', () => ({
  reportBoundaryError: (thrown: unknown) => seen.reported.push(thrown),
}));
// The jobs bar's link to the Sub-agents panel reads the room's runs, which need a client.
vi.mock('../messages/live/subagentRunStore', () => ({
  useRoomSubagentCounts: () => ({ total: 0, active: 0 }),
}));
vi.mock('../approvals/ThreadApprovalProvider', () => ({
  ThreadApprovalProvider: ({ threadId, children }: { threadId?: string; children: ReactNode }) => {
    seen.approvals.push(threadId);
    return <>{children}</>;
  },
}));
vi.mock('../approvals/ThreadApprovalControls', () => ({
  ThreadApprovalQueue: () => <div data-testid="approval-queue" />,
}));

afterEach(() => {
  cleanup();
  seen.jobs = [];
  seen.approvals = [];
  seen.jobsThrow = false;
  seen.reported = [];
  vi.restoreAllMocks();
});

const layout = (props: Partial<Parameters<typeof ConversationLayout>[0]> = {}) => (
  <ConversationLayout
    room={room}
    areaRef={createRef<HTMLDivElement>()}
    timeline={<div data-testid="timeline" />}
    focusConversation={() => undefined}
    canCancelJobs
    notice={<div data-testid="notice" />}
    composer={<div data-testid="composer" />}
    {...props}
  />
);

it('draws the header, timeline, dock and footer of the room', () => {
  let headerRef: RefObject<HTMLDivElement | null> | undefined;
  render(
    layout({
      header: (ref) => {
        headerRef = ref;
        return <div data-testid="header" />;
      },
    })
  );

  expect(headerRef?.current).toBe(screen.getByTestId('header').parentElement);
  expect(headerRef?.current?.getAttribute('data-room-header')).toBe('true');
  expect(screen.getByTestId('timeline')).toBeTruthy();
  expect(seen.jobs).toContain(null);
  expect(screen.queryByTestId('approval-queue')).toBeNull();
  // The typing strip shares the dock's bars with the jobs bar, first, so it can sit beside it;
  // who has read the latest message ends the dock's row.
  const bars = screen.getByTestId('jobs').parentElement;
  expect([...(bars?.children ?? [])].map((child) => child.getAttribute('data-testid'))).toEqual([
    'typing',
    'jobs',
  ]);
  expect(bars?.className).toBe('room-dock-bars');
  expect(
    [...(bars?.parentElement?.children ?? [])].map(
      (child) => child.getAttribute('data-testid') ?? child.className
    )
  ).toEqual(['room-dock-bars', 'following']);
  const footer = document.querySelector('[data-room-footer="true"]');
  const dock = footer?.parentElement?.querySelector(':scope > [data-room-dock="true"]');
  expect(dock).toBe(bars?.parentElement?.parentElement);
  // The footer starts with an empty box, where a selection of the conversation ends before the
  // composer.
  expect(
    [...(footer?.children ?? [])].map(
      (child) =>
        child.getAttribute('data-testid') ??
        (child.childNodes.length === 0 && child.getAttribute('aria-hidden') === 'true'
          ? 'empty box'
          : child.outerHTML)
    )
  ).toEqual(['empty box', 'notice', 'composer']);
});

it('reports typing only to the dock and keeps the bar mounted across conversations', () => {
  const header = vi.fn(() => <div data-testid="header" />);
  const { rerender } = render(layout({ threadOverview: true, header }));
  const jobs = screen.getByTestId('jobs');
  const names = () => jobs.dataset.typingNames;
  const headerRenders = header.mock.calls.length;
  expect(screen.getByTestId('typing').dataset.overview).toBe('true');
  fireEvent.click(screen.getByTestId('typing'));
  expect(names()).toBe('Avery');
  expect(header).toHaveBeenCalledTimes(headerRenders);

  rerender(layout({ threadId: '$thread', header }));
  expect(screen.getByTestId('jobs')).toBe(jobs);
  expect(screen.getByTestId('typing').dataset.overview).toBe('false');
  expect(names()).toBeUndefined();
  fireEvent.click(screen.getByTestId('typing'));
  expect(names()).toBe('Avery');
  rerender(layout({ threadOverview: true, header }));
  expect(names()).toBeUndefined();
});

it('hides only a jobs bar that throws, and tries it again in the next conversation', () => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  seen.jobsThrow = true;
  const { rerender } = render(layout({ threadId: '$root' }));

  expect(screen.queryByTestId('jobs')).toBeNull();
  expect(screen.getByTestId('timeline')).toBeTruthy();
  expect(screen.getByTestId('typing')).toBeTruthy();
  expect(screen.getByTestId('composer')).toBeTruthy();
  expect(seen.reported).toEqual([new Error('jobs bar broke')]);

  seen.jobsThrow = false;
  rerender(layout({ threadId: '$other' }));
  expect(screen.getByTestId('jobs')).toBeTruthy();
});

it("adds the thread's approvals and passes a confirmed thread to its provider", () => {
  const { rerender } = render(layout({ threadId: '$root' }));
  const approvalQueue = screen.getByTestId('approval-queue');
  expect(approvalQueue).toBeTruthy();
  expect(approvalQueue.parentElement?.style.pointerEvents).toBe('none');
  expect(seen.approvals.at(-1)).toBe('$root');
  expect(seen.jobs.at(-1)).toBe('$root');
  expect(screen.getByTestId('typing').textContent).toBe('$root');

  rerender(layout({ threadId: '~!room:example.org:txn' }));
  expect(seen.approvals.at(-1)).toBeUndefined();
});

it("acts on none of a fork draft's thread: no approvals to answer, no jobs to cancel", () => {
  render(layout({ threadId: '$thread:example.org', readOnly: true }));

  expect(screen.queryByTestId('approval-queue')).toBeNull();
  expect(seen.approvals.at(-1)).toBeUndefined();
  expect(screen.getByTestId('jobs').dataset.canCancel).toBe('false');
  expect(screen.getByTestId('jobs').dataset.readOnly).toBe('true');
  expect(screen.getByTestId('jobs').dataset.hasFocus).toBe('true');
});

it.each([false, true])(
  'does not build a cold room timeline while collapsed (keep-alive %s)',
  (keepAliveOnCollapse) => {
    const areaRef = createRef<HTMLDivElement>();
    const conversationRef = createRef<HTMLDivElement>();
    render(
      layout({
        areaRef,
        conversationRef,
        collapsed: true,
        keepAliveOnCollapse,
        header: () => <div data-testid="header" />,
        children: <div data-testid="cover" />,
      })
    );

    expect(screen.getByTestId('cover')).toBeTruthy();
    expect(screen.queryByTestId('header')).toBeNull();
    expect(conversationRef.current?.childElementCount).toBe(0);
    expect(seen.approvals).toEqual([]);
    expect(document.querySelector('[data-room-header="true"]')).toBeNull();
    expect(document.querySelector('[data-room-dock="true"]')).toBeNull();
    expect(document.querySelector('[data-room-footer="true"]')).toBeNull();
    expect(areaRef.current?.style.flex).toBe('0 0 0px');
    expect(areaRef.current?.style.getPropertyValue('content-visibility')).toBe('hidden');
  }
);

it("marks its header for the short screen's place, and for the banner's inside a thread", () => {
  const header = () => screen.getByTestId('header').parentElement as HTMLElement;
  const { rerender } = render(layout({ header: () => <div data-testid="header" /> }));
  expect(header().classList.contains(HeaderInShortArea)).toBe(true);
  expect(header().classList.contains(HeaderInThread)).toBe(false);
  rerender(layout({ threadId: '$root', header: () => <div data-testid="header" /> }));
  expect(header().classList.contains(HeaderInThread)).toBe(true);
});

it("keeps the element a plugin's cover hides across a collapse, so the cover still holds it", () => {
  const conversationRef = createRef<HTMLDivElement>();
  const { rerender } = render(layout({ conversationRef }));
  const element = conversationRef.current;
  expect(element).not.toBeNull();
  rerender(layout({ conversationRef, collapsed: true }));
  rerender(layout({ conversationRef }));
  expect(conversationRef.current).toBe(element);
});

it('keeps observing overlay insets on the same dock when keep-alive changes', () => {
  let notifyResize: (() => void) | undefined;
  const observed = new Set<Element>();
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(callback: () => void) {
        notifyResize = callback;
      }

      observe(element: Element) {
        observed.add(element);
      }

      disconnect() {
        observed.clear();
      }
    }
  );
  try {
    const areaRef = createRef<HTMLDivElement>();
    const props = { areaRef, header: () => <div data-testid="header" /> };
    const { rerender } = render(layout(props));
    const timeline = screen.getByTestId('timeline');
    const getDock = () => screen.getByTestId('following').parentElement!.parentElement!;
    const dock = getDock();
    expect(observed.has(dock)).toBe(true);
    for (const keepAliveOnCollapse of [true, false]) {
      rerender(layout({ ...props, keepAliveOnCollapse }));
      expect(screen.getByTestId('timeline')).toBe(timeline);
      expect(getDock()).toBe(dock);
      expect(observed.has(dock)).toBe(true);
    }

    const header = screen.getByTestId('header').parentElement as HTMLElement;
    let headerHeight = 56;
    Object.defineProperty(header, 'offsetHeight', { configurable: true, get: () => headerHeight });
    notifyResize?.();
    const setProperty = vi.spyOn(areaRef.current!.style, 'setProperty');

    notifyResize?.();
    expect(setProperty).not.toHaveBeenCalled();

    headerHeight = 72;
    notifyResize?.();
    expect(setProperty).toHaveBeenCalledTimes(1);
    expect(setProperty).toHaveBeenCalledWith('--room-header-height', '72px');

    Object.defineProperty(dock, 'offsetHeight', { value: 20 });
    notifyResize?.();
    expect(setProperty).toHaveBeenCalledWith('--room-footer-height', '20px');
  } finally {
    vi.unstubAllGlobals();
  }
});

it('keeps the timeline DOM and state warm, but disconnects effects and removes chrome', () => {
  const mount = vi.fn();
  const connect = vi.fn();
  const disconnect = vi.fn();
  function Probe() {
    useState(mount);
    useEffect(() => {
      connect();
      return disconnect;
    }, []);
    const collapsed = usePaneCollapsed();
    const passive = usePassivePeek();
    return <div data-testid="probe" data-collapsed={collapsed} data-passive={passive} />;
  }
  const props = {
    threadId: '$thread',
    keepAliveOnCollapse: true,
    header: () => <div data-testid="header" />,
    timeline: <Probe />,
  };
  const { rerender } = render(layout({ ...props, passive: true }));
  const probe = screen.getByTestId('probe');
  expect(probe.dataset).toMatchObject({ collapsed: 'false', passive: 'true' });
  const chrome = ['header', 'typing', 'jobs', 'following', 'approval-queue', 'notice', 'composer'];
  chrome.forEach((id) => expect(screen.getByTestId(id)).toBeTruthy());

  rerender(layout({ ...props, collapsed: true }));
  expect(screen.getByTestId('probe')).toBe(probe);
  expect(probe.parentElement?.style.display).toBe('none');
  expect(probe.dataset.collapsed).toBe('true');
  expect(connect).toHaveBeenCalledOnce();
  expect(disconnect).toHaveBeenCalledOnce();
  chrome.forEach((id) => expect(screen.queryByTestId(id)).toBeNull());
  expect(document.querySelector('[data-room-header="true"]')).toBeNull();
  expect(document.querySelector('[data-room-footer="true"]')).toBeNull();

  rerender(layout(props));
  expect(screen.getByTestId('probe')).toBe(probe);
  expect(probe.parentElement?.style.display).not.toBe('none');
  expect(probe.dataset).toMatchObject({ collapsed: 'false', passive: 'false' });
  expect(mount).toHaveBeenCalledOnce();
  expect(connect).toHaveBeenCalledTimes(2);
  expect(disconnect).toHaveBeenCalledOnce();
  chrome.forEach((id) => expect(screen.getByTestId(id)).toBeTruthy());
});

it('drops the warmed timeline when switching rooms while collapsed', () => {
  const conversationRef = createRef<HTMLDivElement>();
  const other = new Room('!other:example.org', mx, '@alice:example.org');
  const props = { conversationRef, keepAliveOnCollapse: true };
  const { rerender } = render(layout(props));
  const previous = screen.getByTestId('timeline');
  rerender(layout({ ...props, collapsed: true }));
  expect(screen.getByTestId('timeline')).toBe(previous);

  rerender(layout({ ...props, collapsed: true, room: other }));
  expect(previous.isConnected).toBe(false);
  expect(conversationRef.current?.childElementCount).toBe(0);
  rerender(layout({ ...props, collapsed: true }));
  expect(conversationRef.current?.childElementCount).toBe(0);

  rerender(layout({ ...props, room: other }));
  expect(screen.getByTestId('timeline')).not.toBe(previous);
});

it('unmounts the default timeline on collapse and drops a warmed timeline when disabled', () => {
  const { rerender } = render(layout());
  const rowTimeline = screen.getByTestId('timeline');
  rerender(layout({ collapsed: true }));
  expect(screen.queryByTestId('timeline')).toBeNull();
  rerender(layout());
  expect(screen.getByTestId('timeline')).not.toBe(rowTimeline);

  rerender(layout({ keepAliveOnCollapse: true }));
  const overview = screen.getByTestId('timeline');
  rerender(layout({ keepAliveOnCollapse: true, collapsed: true }));
  expect(screen.getByTestId('timeline')).toBe(overview);
  rerender(layout({ collapsed: true }));
  expect(overview.isConnected).toBe(false);
  rerender(layout({ keepAliveOnCollapse: true, collapsed: true }));
  expect(screen.queryByTestId('timeline')).toBeNull();
});
