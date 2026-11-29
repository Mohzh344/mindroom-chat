import { ReactNode, useContext, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Box } from 'folds';
import { useAtomValue, useSetAtom } from 'jotai';
import { UNSAFE_DataRouterContext, useLocation, useNavigate } from 'react-router-dom';
import { useMatrixClient } from '../matrix/hooks/useMatrixClient';
import { rememberDirectoryViaServers } from '../matrix/directoryViaServers';
import { useActiveSession } from '../matrix/session/useSessionStore';
import { getActiveSession, updateSessionLastPath } from '../matrix/session/sessions';
import { resolveSessionRestorePath } from '../routes/sessionRouteRestore';
import {
  canonicalizeSessionPathname,
  pathnameContainsAliasRoute,
  resolveCanonicalizedRoute,
} from '../navigation/clientRouteRestore';
import { RUNTIME_NAVIGATION_PATHS } from '../../boot/serviceWorkerNavigation';
import { ScreenSize, useScreenSizeContext } from '../lib/hooks/useScreenSize';
import { useInert } from '../lib/hooks/useInert';
import { clientStartupMarks } from '../lib/startupTimeline';
import { phoneLayerOpenAtom, phonePageElementAtom } from '../navigation/phoneNavDrawer';
import { PHONE_PAGE, PHONE_STAGE } from '../navigation/phonePageSlide';
import { NoticeSlot } from '../ui/noticeSlots';
import * as css from './ClientLayout.css';

type ClientLayoutProps = {
  nav: ReactNode;
  /** On phones, in place of `nav`: the bar above the page and the drawer the navigation is in. */
  phoneTopBar?: ReactNode;
  phoneNavDrawer?: ReactNode;
  /** Classes for the row of the rail and the page (the floating cards' shell). */
  className?: string;
  // Optional so `createElement(ClientLayout, { nav }, page)` can pass the page positionally.
  children?: ReactNode;
  /** The wrapper stays mounted while an unresolved alias holds back the routed page. */
  renderPage?: (page: ReactNode, state: { waitingForAlias: boolean }) => ReactNode;
};

/**
 * The account that was active when the current history entry was opened, by the entry's key.
 * When the active account changes without a navigation (the active one logged out or was removed,
 * another tab switched accounts), the next one shows a route it never opened; that route is not
 * its last one, and the tab opens the next account's last route instead, as a switch in this tab
 * does.
 */
let routeOpener: { key: string; sessionId: string } | undefined;

/** Pages the MindRoom runtime serves at this origin; the tab only passes through them. */
const isRuntimeHandOffPath = (pathname: string): boolean =>
  RUNTIME_NAVIGATION_PATHS.some((path) => pathname === path || pathname.startsWith(`${path}/`));

/**
 * The signed-in layout: the sidebar navigation beside the routed page, or on phones a top bar
 * above it and a drawer that slides the navigation in over it. It remembers the route each session
 * last showed, and replaces room alias routes with room ID routes, holding the page back only until
 * an alias the client does not know is resolved.
 */
export function ClientLayout({
  nav,
  phoneTopBar,
  phoneNavDrawer,
  className,
  children,
  renderPage,
}: ClientLayoutProps) {
  const mx = useMatrixClient();
  const activeSession = useActiveSession();
  const { hash, key, pathname, search, state } = useLocation();
  const navigate = useNavigate();
  // The router's own location, which leads the one rendered while an update waits.
  const router = useContext(UNSAFE_DataRouterContext)?.router;
  const sessionId = activeSession?.sessionId;
  const phone = useScreenSizeContext() === ScreenSize.Mobile;
  const layerOpen = useAtomValue(phoneLayerOpenAtom);
  const pageRef = useRef<HTMLDivElement>(null);
  const setPhonePageElement = useSetAtom(phonePageElementAtom);
  useLayoutEffect(() => {
    setPhonePageElement(phone ? pageRef.current : null);
    return () => setPhonePageElement(null);
  }, [phone, setPhonePageElement]);
  useInert(pageRef, phone && layerOpen);
  useLayoutEffect(() => {
    const mark = clientStartupMarks.get(mx);
    if (mark?.('shell.committed')) requestAnimationFrame(() => mark('shell.frame'));
  }, [mx]);

  const hasAlias = pathnameContainsAliasRoute(pathname);
  const [resolvedAliasPath, setResolvedAliasPath] = useState<string>();
  // The app's own links name rooms by their aliases, which the client knows: the page renders at
  // once and stays mounted while the room ID route replaces the address, so a thread a send opens
  // keeps the composer and its focus. Only an alias the homeserver must resolve holds the page.
  const waitingForAlias =
    hasAlias &&
    resolvedAliasPath !== pathname &&
    pathnameContainsAliasRoute(canonicalizeSessionPathname(mx, pathname));

  useEffect(() => {
    if (!sessionId || isRuntimeHandOffPath(pathname)) return;
    if (routeOpener && routeOpener.key === key && routeOpener.sessionId !== sessionId) {
      void navigate(resolveSessionRestorePath(getActiveSession()?.lastKnownPath), {
        replace: true,
      });
      return;
    }
    routeOpener = { key, sessionId };
    const storedPathname = canonicalizeSessionPathname(mx, pathname);
    updateSessionLastPath(sessionId, `${storedPathname}${search}${hash}`);
  }, [mx, sessionId, pathname, search, hash, key, navigate]);

  useEffect(() => {
    if (!sessionId || !hasAlias) return undefined;
    let cancelled = false;
    resolveCanonicalizedRoute(mx, pathname)
      .then(({ pathname: resolved, directoryVia }) => {
        if (cancelled) return;
        setResolvedAliasPath(pathname);
        // A navigation since, which the page may not show yet, keeps its own address: a link's
        // redirect into its thread, or a step back to the entry the page load started on.
        if (router && router.state.location.key !== key) return;
        // Commit directory hints only once this visit is confirmed current, so an abandoned
        // alias lookup resolving late cannot overwrite the active room's routing servers.
        directoryVia.forEach(({ roomId, servers }) =>
          rememberDirectoryViaServers(mx, roomId, servers)
        );
        // The same visit under the room's own address: what the entry says of it stays.
        if (resolved !== pathname) {
          void navigate(`${resolved}${search}${hash}`, { replace: true, state });
        }
      })
      .catch(() => {
        if (!cancelled) setResolvedAliasPath(pathname);
      });
    return () => {
      cancelled = true;
    };
  }, [mx, sessionId, hasAlias, pathname, search, hash, key, state, navigate, router]);

  const page = waitingForAlias && sessionId ? null : children;

  // One tree on every screen size, so a phone turned sideways keeps the page mounted: the page's
  // wrapper draws no box beside the rail, and on phones holds the page below the top bar.
  return (
    <Box
      grow="Yes"
      direction={phone ? 'Column' : 'Row'}
      className={className}
      style={{ height: '100%', minHeight: 0, position: 'relative' }}
      {...(phone ? { [PHONE_STAGE]: '' } : {})}
    >
      {/* Where a notice floats without a room list beside the page: wider than a phone, over the
          top of the layout, first in reading order; on a phone, under the top bar. */}
      {!phone && <NoticeSlot place="page" />}
      {phone ? phoneTopBar : nav}
      {phone && <NoticeSlot place="page" phone covered={layerOpen} />}
      <div
        ref={pageRef}
        className={phone ? css.PhonePage : css.PassThrough}
        {...(phone ? { [PHONE_PAGE]: '' } : {})}
      >
        {renderPage ? renderPage(page, { waitingForAlias }) : page}
      </div>
      {phone && phoneNavDrawer}
    </Box>
  );
}
