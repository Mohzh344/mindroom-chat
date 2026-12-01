import {
  Activity,
  type CSSProperties,
  type ReactNode,
  type RefObject,
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import classNames from 'classnames';
import { useTranslation } from 'react-i18next';
import { ErrorBoundary } from 'react-error-boundary';
import type { MatrixEvent, Room } from 'matrix-js-sdk';
import { Box, Text, color, config } from 'folds';
import { ThreadApprovalQueue } from '../approvals/ThreadApprovalControls';
import { ThreadApprovalProvider } from '../approvals/ThreadApprovalProvider';
import { BackgroundJobsBar } from '../background-jobs/BackgroundJobsBar';
import { reportBoundaryError } from '../bug-reports/error-reporting/errorReporting';
import { isConfirmedMatrixEventId } from '../event-store/threads/threadRouteUtils';
import {
  PaneCollapsedContext,
  PassivePeekContext,
  usePaneCollapsed,
  usePassivePeek,
} from '../lib/hooks/usePaneCollapsed';
import { ScreenSize, useScreenSizeContext } from '../lib/hooks/useScreenSize';
import { FailedSendActions } from '../messages/FailedSendActions';
import { RoomViewFollowing } from '../timeline/RoomViewFollowing';
import { RoomViewTyping } from '../timeline/typing/RoomViewTyping';
import { SurfaceProvider } from '../ui/glass/SurfaceContext';
import { NoticeSlot } from '../ui/noticeSlots';
import * as overlay from '../ui/styles/RoomOverlay.css';
import { RoomTombstone } from './RoomTombstone';
import * as css from './RoomView.css';

// The box is the positioning box of the floating header, dock and footer.
const AREA_STYLE: CSSProperties = {
  position: 'relative',
  display: 'flex',
  flexDirection: 'column',
  flex: '1 1 auto',
  minHeight: 0,
  minWidth: 0,
  overflow: 'hidden',
};
// Collapsed (the room under its thread filling the page), it takes no room in its row.
const COLLAPSED_STYLE: CSSProperties = {
  ...AREA_STYLE,
  flex: '0 0 0',
  contentVisibility: 'hidden',
};
const TIMELINE_STYLE: CSSProperties = { minHeight: 0, minWidth: 0 };
// Groups what a plugin's cover hides, without a box of its own in the layout.
const CONVERSATION_STYLE: CSSProperties = { display: 'contents' };
// The typing strip, background jobs, who has read the latest message and approvals float just
// above the composer, under what rises from it (the footer, at the same z-index, comes later).
const DOCK_STYLE: CSSProperties = {
  position: 'absolute',
  insetInline: 0,
  bottom: 'var(--room-composer-height, 0px)',
  zIndex: 5,
  pointerEvents: 'none',
};
// The footer starts with an empty box where a selection can end. A triple click selects up to the
// start of the next paragraph; on the conversation's last text, with nothing in between, that
// start was in the composer, and Chrome moved the selection and the focus there as the held drag
// went back up. Without text, the box copies nothing.
const SELECTION_STOP_STYLE: CSSProperties = {
  position: 'absolute',
  width: 1,
  height: 1,
  pointerEvents: 'none',
};
// Where the composer would be: why it is not there; or above it, what to do about the unsent root.
const NOTICE_GAP = config.space.S400;
const NOTICE_STYLE: CSSProperties = {
  background: color.SurfaceVariant.Container,
  margin: `0 ${NOTICE_GAP} ${NOTICE_GAP}`,
  color: color.SurfaceVariant.OnContainer,
  padding: `${config.space.S300} ${NOTICE_GAP}`,
  borderRadius: config.radii.R400,
};

/**
 * Keeps the heights of the floating header, composer and footer on the box, where the scroll
 * areas and overlays read them (`--room-header-height`, `--room-composer-height`,
 * `--room-footer-height`) to pad their content clear of them. The parts mount anew with each
 * `parts` key (another thread, a header that comes or goes), so they are measured again whenever
 * it changes.
 */
const useOverlayInsets = (
  areaRef: RefObject<HTMLElement | null>,
  headerRef: RefObject<HTMLElement | null>,
  footerRef: RefObject<HTMLElement | null>,
  dockRef: RefObject<HTMLElement | null>,
  parts: string
) => {
  useLayoutEffect(() => {
    const area = areaRef.current;
    if (!area || typeof ResizeObserver === 'undefined') return undefined;
    let lastHeader: number | undefined;
    let lastComposer: number | undefined;
    let lastFooter: number | undefined;
    const measure = () => {
      const header = headerRef.current?.offsetHeight ?? 0;
      const composer = footerRef.current?.offsetHeight ?? 0;
      const footer = composer + (dockRef.current?.offsetHeight ?? 0);
      if (header !== lastHeader) area.style.setProperty('--room-header-height', `${header}px`);
      if (composer !== lastComposer)
        area.style.setProperty('--room-composer-height', `${composer}px`);
      if (footer !== lastFooter) area.style.setProperty('--room-footer-height', `${footer}px`);
      lastHeader = header;
      lastComposer = composer;
      lastFooter = footer;
    };
    measure();
    const observer = new ResizeObserver(measure);
    [headerRef, footerRef, dockRef].forEach((ref) => {
      if (ref.current) observer.observe(ref.current);
    });
    return () => observer.disconnect();
  }, [areaRef, dockRef, footerRef, headerRef, parts]);
};

/**
 * Where the composer would be, why it is not there: an upgraded room or no permission to post;
 * or above it, the Retry and Delete of a thread's root that did not send.
 */
export function ComposerNotice({
  room,
  failedRoot,
  tombstone,
  canMessage,
}: {
  room: Room;
  failedRoot?: MatrixEvent;
  tombstone?: MatrixEvent;
  canMessage: boolean;
}) {
  const { t } = useTranslation();
  if (failedRoot) return <FailedSendActions room={room} event={failedRoot} style={NOTICE_STYLE} />;
  if (tombstone) return <RoomTombstone tombstone={tombstone} style={NOTICE_STYLE} />;
  if (canMessage) return null;
  return (
    <Box justifyContent="Center" style={NOTICE_STYLE}>
      <Text size="T300" priority="300">
        {t('mindroomUi.threads.mindroomRoomView.youDoNotHavePermissionToPostInThisRoom')}
      </Text>
    </Box>
  );
}

export type ConversationLayoutProps = {
  room: Room;
  /** The thread it shows; none for the room's own messages. */
  threadId?: string;
  threadOverview?: boolean;
  /** The box: positions the header, dock and footer, measures their insets, takes `useInert`. */
  areaRef: RefObject<HTMLDivElement | null>;
  /** The floating header's contents, given the header's element (for the plugins' slot). */
  header?: (headerRef: RefObject<HTMLDivElement | null>) => ReactNode;
  timeline: ReactNode;
  focusConversation: () => void;
  canCancelJobs: boolean;
  /** A fork draft: the thread's approvals and jobs show without acting on the thread. */
  readOnly?: boolean;
  /** True while mounted passively during an uncommitted swipe preview. */
  passive?: boolean;
  /** Only the primary conversation hosts bottom notices. */
  bottomNotice?: boolean;
  notice?: ReactNode;
  composer?: ReactNode;
  /** Takes no room in its row and hides the conversation (the room under a filling thread). */
  collapsed?: boolean;
  /** Keep an already shown Compact overview mounted behind a filling thread. */
  keepAliveOnCollapse?: boolean;
  /** The element a plugin's cover hides: timeline, dock and footer. */
  conversationRef?: RefObject<HTMLDivElement | null>;
  /** Layers over the conversation, under the header: the plugin cover. */
  children?: ReactNode;
};

// Typing reports only rerender the dock bars, not the rest of the conversation.
function ConversationDockBars({
  room,
  threadId,
  threadOverview,
  areaRef,
  canCancelJobs,
  readOnly,
  focusConversation,
}: Pick<
  ConversationLayoutProps,
  | 'room'
  | 'threadId'
  | 'threadOverview'
  | 'areaRef'
  | 'canCancelJobs'
  | 'readOnly'
  | 'focusConversation'
>) {
  const collapsed = usePaneCollapsed();
  const typingScope = `${room.roomId}\0${threadId ?? ''}\0${threadOverview}\0${collapsed}`;
  const [typing, setTyping] = useState<{ scope: string; names?: readonly string[] }>({
    scope: typingScope,
  });
  // Do not give the next conversation the last one's names while its typing effect catches up.
  if (typing.scope !== typingScope) setTyping({ scope: typingScope });
  const onTypingNamesChange = useCallback(
    (names: readonly string[]) =>
      setTyping((current) => (current.scope === typingScope ? { ...current, names } : current)),
    [typingScope]
  );
  return (
    <div className={overlay.DockBars}>
      <RoomViewTyping
        room={room}
        threadId={threadId}
        threadOverview={threadOverview}
        containerRef={areaRef}
        onTypingNamesChange={onTypingNamesChange}
      />
      {/* A bar that throws hides itself, not the room; it tries again in the next conversation. */}
      <ErrorBoundary
        fallback={null}
        resetKeys={[room.roomId, threadId]}
        onError={(thrown: unknown, info) => {
          // eslint-disable-next-line no-console
          console.error('[background-jobs] the jobs bar failed', thrown);
          reportBoundaryError(thrown, info.componentStack);
        }}
      >
        <BackgroundJobsBar
          room={room}
          threadId={threadId ?? null}
          canCancel={canCancelJobs}
          readOnly={readOnly}
          focusConversation={focusConversation}
          typingNames={typing.names}
        />
      </ErrorBoundary>
    </div>
  );
}

/**
 * One conversation, the room's own messages or a thread, as the room page shows it: the timeline
 * under a floating header (when it has one) and a floating footer with the composer (or why
 * there is none), with the typing notice, background jobs, read receipts and the thread's
 * approvals above the composer. The room area and the thread view (`ThreadView`) both draw
 * through it, so a thread looks the same wherever it shows.
 */
export function ConversationLayout({
  room,
  threadId,
  threadOverview = false,
  areaRef,
  header,
  timeline,
  focusConversation,
  canCancelJobs,
  readOnly = false,
  passive = false,
  bottomNotice = false,
  notice,
  composer,
  collapsed = false,
  keepAliveOnCollapse = false,
  conversationRef,
  children,
}: ConversationLayoutProps) {
  const headerRef = useRef<HTMLDivElement>(null);
  const footerRef = useRef<HTMLDivElement>(null);
  const dockRef = useRef<HTMLDivElement>(null);
  const phone = useScreenSizeContext() === ScreenSize.Mobile;
  const parentCollapsed = usePaneCollapsed();
  const parentPassive = usePassivePeek();
  const paneCollapsed = collapsed || parentCollapsed;
  const panePassive = passive || parentPassive;
  const shownHeader = !collapsed && header;
  // Keep a room the reader has seen warm, but do not build one behind a direct thread link.
  const [warmRoom, setWarmRoom] = useState<Room | null>(
    keepAliveOnCollapse && !collapsed ? room : null
  );
  if (keepAliveOnCollapse && !collapsed) {
    if (warmRoom !== room) setWarmRoom(room);
  } else if (warmRoom !== null && (!keepAliveOnCollapse || warmRoom !== room)) {
    setWarmRoom(null);
  }
  const keepTimelineMounted = !collapsed || (keepAliveOnCollapse && warmRoom === room);
  useOverlayInsets(
    areaRef,
    headerRef,
    footerRef,
    dockRef,
    `${threadId ?? ''}|${collapsed}|${!!shownHeader}`
  );

  const timelineWithDock = (
    <ThreadApprovalProvider
      room={room}
      // A message not yet on the server has no approvals, and no relations to ask for.
      threadId={!readOnly && isConfirmedMatrixEventId(threadId) ? threadId : undefined}
      focusConversation={focusConversation}
      passive={passive}
    >
      <Box grow="Yes" direction="Column" style={TIMELINE_STYLE}>
        {timeline}
      </Box>
      {!collapsed && (
        <div ref={dockRef} style={DOCK_STYLE} data-room-dock="true">
          <div className={overlay.DockRow}>
            <ConversationDockBars
              room={room}
              threadId={threadId}
              threadOverview={threadOverview}
              areaRef={areaRef}
              canCancelJobs={canCancelJobs && !readOnly}
              readOnly={readOnly}
              focusConversation={focusConversation}
            />
            <RoomViewFollowing room={room} threadId={threadId} />
          </div>
          {threadId && !readOnly && <ThreadApprovalQueue />}
        </div>
      )}
    </ThreadApprovalProvider>
  );

  return (
    <PaneCollapsedContext.Provider value={paneCollapsed}>
      <PassivePeekContext.Provider value={panePassive}>
        <div
          ref={areaRef}
          className={css.RoomArea}
          style={collapsed ? COLLAPSED_STYLE : AREA_STYLE}
        >
          {shownHeader && (
            // The element draws the header's surface; the row inside shows it and paints none.
            <div
              ref={headerRef}
              data-room-header="true"
              data-glass-flat="true"
              className={classNames(
                overlay.Header,
                css.HeaderInShortArea,
                threadId && overlay.HeaderInThread
              )}
            >
              <SurfaceProvider value>{shownHeader(headerRef)}</SurfaceProvider>
            </div>
          )}
          {/* The element stays as the conversation goes: a plugin's cover keeps holding it. */}
          <div ref={conversationRef} style={CONVERSATION_STYLE}>
            <Activity mode={collapsed && keepAliveOnCollapse ? 'hidden' : 'visible'}>
              {keepTimelineMounted ? timelineWithDock : null}
            </Activity>
            {!collapsed && (
              <>
                {bottomNotice && !paneCollapsed && !panePassive && (
                  <NoticeSlot
                    place="composer"
                    insetBlockEnd={`calc(${overlay.footerInset} + ${config.space.S300})`}
                  />
                )}
                {/* Outside the approval provider: opening a thread must not remount the composer. */}
                <div
                  ref={footerRef}
                  className={classNames(overlay.Footer, phone && overlay.FooterOnPhone)}
                  data-room-footer="true"
                  data-footer-of={threadId ? 'thread' : 'room'}
                >
                  <div aria-hidden style={SELECTION_STOP_STYLE} />
                  {notice}
                  {composer}
                </div>
              </>
            )}
          </div>
          {children}
        </div>
      </PassivePeekContext.Provider>
    </PaneCollapsedContext.Provider>
  );
}
