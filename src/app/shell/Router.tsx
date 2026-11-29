import { type ComponentType, lazy, Suspense, useState } from 'react';
import {
  Navigate,
  Outlet,
  Route,
  createBrowserRouter,
  createHashRouter,
  createRoutesFromElements,
  useLocation,
  useRouteError,
} from 'react-router-dom';
import type { ClientConfig } from '../config/useClientConfig';
import { ConnectPage } from '../local-mindroom/ConnectPage';
import { setAfterLoginRedirectPath } from '../routes/afterLoginRedirectPath';
import { useHistoryStackRecorder } from '../routes/historyStack';
import { decodeRouteParam, getSpaceLobbyPath } from '../routes/pathUtils';
import { useActiveSession } from '../matrix/session/useSessionStore';
import {
  resolveProtectedRouteRedirect,
  resolveRootRouteRedirect,
} from '../navigation/routeSessionGuards';
import {
  CANVASES_PATH,
  USAGE_PATH,
  CONNECTIONS_PATH,
  CONNECT_PATH,
  DIRECT_CREATE_PATH,
  DIRECT_PATH,
  DIRECT_ROOM_PATH,
  EXPLORE_FEATURED_PATH,
  EXPLORE_PATH,
  EXPLORE_SERVER_PATH,
  HOME_CREATE_PATH,
  HOME_JOIN_PATH,
  HOME_PATH,
  HOME_ROOM_PATH,
  HOME_SEARCH_PATH,
  INVITE_PATH,
  ACTIVITY_INVITES_PATH,
  ACTIVITY_PATH,
  ACTIVITY_ROOM_PATH,
  LOGIN_PATH,
  PLUGIN_ROOT_PATH,
  QUICK_CAPTURE_PATH,
  SHELL_APPROVAL_PATH,
  REGISTER_PATH,
  RESET_PASSWORD_PATH,
  ROOT_PATH,
  SETTINGS_PATH,
  SPACE_LOBBY_PATH,
  SPACE_PATH,
  SPACE_ROOM_PATH,
  SPACE_SEARCH_PATH,
  SPACE_THREADS_PATH,
  THREADS_PATH,
  THREADS_ROOM_PATH,
} from '../routes/paths';
import { getAppBasePath } from '../lib/basePath';
import { moveWaitingUniversalLinkAfterHash } from '../native/nativeUniversalLinks';
import { markPageStartup } from '../lib/startupTimeline';
import {
  ParticleBackgroundSurface,
  usePersistentParticleBackground,
} from '../ui/particle-background/PersistentParticleBackground';
import { MindRoomSplashScreen } from '../ui/splash/BrandedSplashScreen';
import { AuthLayout } from '../account/auth/AuthLayout';
import { Login } from '../account/auth/login/Login';
import { Register } from '../account/auth/register/Register';
import { ResetPassword } from '../account/auth/reset-password/ResetPassword';
import { ClientRoot } from './ClientRoot';
import { SettingsDeepLink } from '../settings/SettingsDeepLink';

// The signed-in pages load as their own chunks, so the sign-in pages start without them.
// ProtectedRoutes asks for them as soon as a signed-in route renders: they load while ClientRoot
// starts the account, which takes longer, so its splash never waits for them.
type ClientPages = typeof import('./clientPages');
type RoomModule = typeof import('../room/Room');
let clientPages: ClientPages | undefined;
let roomModule: RoomModule | undefined;
const loadClientPages = () =>
  import('./clientPages').then((pages) => {
    if (!clientPages) markPageStartup('pages.loaded');
    clientPages = pages;
    return pages;
  });
const loadRoom = () =>
  import('../room/Room').then((room) => {
    if (!roomModule) markPageStartup('room.loaded');
    roomModule = room;
    return room;
  });

const preloadSignedInPages = (): void => {
  loadClientPages().catch(() => undefined);
  loadRoom().catch(() => undefined);
};

/**
 * A component from a lazily loaded module. Once the module is in, it renders directly: a
 * React.lazy component suspends on its first render even then, and the nested pages would each
 * suspend in turn, leaving the page empty for a few renders.
 */
const fromModule = <M, P extends object>(
  loaded: () => M | undefined,
  load: () => Promise<M>,
  pick: (module: M) => ComponentType<P>
): ComponentType<P> => {
  // React.lazy's exotic component renders like the component it loads.
  const Lazy = lazy(async () => ({ default: pick(await load()) })) as unknown as ComponentType<P>;
  function LazyPage(props: P) {
    const [Component] = useState(() => {
      const module = loaded();
      return module ? pick(module) : Lazy;
    });
    return <Component {...props} />;
  }
  return LazyPage;
};

const fromPages = <P extends object>(pick: (pages: ClientPages) => ComponentType<P>) =>
  fromModule(() => clientPages, loadClientPages, pick);

const SignedInChrome = fromPages((pages) => pages.SignedInChrome);
const SectionPage = fromPages((pages) => pages.SectionPage);
const SpaceSectionPage = fromPages((pages) => pages.SpaceSectionPage);
const SectionIndex = fromPages((pages) => pages.SectionIndex);
const CreateRoomPage = fromPages((pages) => pages.CreateRoomPage);
const JoinAddressPage = fromPages((pages) => pages.JoinAddressPage);
const PageMain = fromPages((pages) => pages.PageMain);
const ConnectionsRoute = fromPages((pages) => pages.ConnectionsRoute);
const HomeSearchPage = fromPages((pages) => pages.HomeSearchPage);
const SpaceSearchPage = fromPages((pages) => pages.SpaceSearchPage);
const WelcomePage = fromPages((pages) => pages.WelcomePage);
const RoomRoute = fromPages((pages) => pages.RoomRoute);
const Home = fromPages((pages) => pages.Home);
const Direct = fromPages((pages) => pages.Direct);
const DirectCreate = fromPages((pages) => pages.DirectCreate);
const SpaceRouteProvider = fromPages((pages) => pages.SpaceRouteProvider);
const Lobby = fromPages((pages) => pages.Lobby);
const SpaceThreadsPage = fromPages((pages) => pages.SpaceThreadsPage);
const HomeAllThreadsPage = fromPages((pages) => pages.HomeAllThreadsPage);
const AllThreadsPage = fromPages((pages) => pages.AllThreadsPage);
const Canvases = fromPages((pages) => pages.Canvases);
const UsagePage = fromPages((pages) => pages.UsagePage);
const FeaturedRooms = fromPages((pages) => pages.FeaturedRooms);
const PublicRooms = fromPages((pages) => pages.PublicRooms);
const Invites = fromPages((pages) => pages.Invites);
const ActivityNav = fromPages((pages) => pages.ActivityNav);
const ActivityEmpty = fromPages((pages) => pages.ActivityEmpty);
const ExploreNav = fromPages((pages) => pages.ExploreNav);
const PluginPageRoute = fromPages((pages) => pages.PluginPageRoute);
const InvitePage = fromPages((pages) => pages.InvitePage);
const Room = fromModule(
  () => roomModule,
  loadRoom,
  (room) => room.Room
);

// The quick capture widget runs no Matrix client, so it loads on its own, outside ClientRoot.
type QuickCaptureModule = typeof import('../quick-capture/QuickCapturePage');
let quickCaptureModule: QuickCaptureModule | undefined;
const QuickCapturePage = fromModule(
  () => quickCaptureModule,
  () =>
    import('../quick-capture/QuickCapturePage').then((page) => {
      quickCaptureModule = page;
      return page;
    }),
  (page) => page.QuickCapturePage
);

// The floating shell-approval window runs no Matrix client, so it loads on its own, outside ClientRoot.
type ShellApprovalModule = typeof import('../desktop-access/ShellApprovalView');
let shellApprovalModule: ShellApprovalModule | undefined;
const ShellApprovalView = fromModule(
  () => shellApprovalModule,
  () =>
    import('../desktop-access/ShellApprovalView').then((page) => {
      shellApprovalModule = page;
      return page;
    }),
  (page) => page.ShellApprovalView
);

const currentHref = (): string => (typeof window !== 'undefined' ? window.location.href : '');

/** A room address: the MindRoom room view once joined, else its summary. */
function RoomPage() {
  return (
    <RoomRoute>
      <Room />
    </RoomRoute>
  );
}

/**
 * A route that failed to render passes its error on to the app's root error boundary
 * (AppErrorBoundary), so every failure gets the same screen, with Reload.
 */
function RethrowRouteError(): never {
  throw useRouteError();
}

/** `/`: the last route of the active account, or login. */
function RootRedirect() {
  const session = useActiveSession();
  const persistentBackground = usePersistentParticleBackground();
  const decision = resolveRootRouteRedirect(currentHref(), session);
  if (decision.afterLoginPath) setAfterLoginRedirectPath(decision.afterLoginPath);
  const navigate = <Navigate to={decision.redirectTo} replace />;
  if (!persistentBackground) return navigate;
  return (
    <>
      {session ? <MindRoomSplashScreen /> : <ParticleBackgroundSurface position="fixed" />}
      {navigate}
    </>
  );
}

/**
 * A space's own address on a desktop: its lobby, at the address the app's links to it use. Not the
 * relative `lobby`, which React Router 7 resolves from the address as typed, encoding the `%` of
 * an escaped `/` in the space's ID again. The ID comes from the address's own segment, decoded
 * once: the route's parameter has its escaped `/` decoded already, so a `%2F` in the ID itself
 * would be lost.
 */
function SpaceLobbyRedirect() {
  const [, segment = ''] = useLocation().pathname.split('/');
  return <Navigate to={getSpaceLobbyPath(decodeRouteParam(segment))} replace />;
}

/** Signed-in routes send signed-out visitors to login and remember where they were going. */
function ProtectedRoutes({ hashRouter }: { hashRouter: ClientConfig['hashRouter'] }) {
  const decision = resolveProtectedRouteRedirect(currentHref(), hashRouter);
  if (decision) {
    if (decision.afterLoginPath) setAfterLoginRedirectPath(decision.afterLoginPath);
    return <Navigate to={decision.redirectTo} replace />;
  }
  preloadSignedInPages();
  return (
    <>
      <HistoryStackRecorder />
      <ClientRoot>
        <SignedInChrome />
      </ClientRoot>
    </>
  );
}

/** Follows the history entries the signed-in pages show, for their back buttons. */
function HistoryStackRecorder() {
  useHistoryStackRecorder(useActiveSession()?.sessionId);
  return null;
}

export const createRouter = (clientConfig: ClientConfig) => {
  // Only these fields: ClientConfigLoader keeps a refreshed configuration that changes them for the
  // next load, and applies any other change to the mounted router's pages at once.
  const { hashRouter, sidebar } = clientConfig;
  // A deployment that turns Local MindRoom off has no pairing page. /connect still needs its own
  // route, which sends it to `/`: without one it would open as a space named "connect".
  const localMindroomOffered = sidebar?.showMindRoom ?? true;
  const routes = createRoutesFromElements(
    <Route errorElement={<RethrowRouteError />}>
      <Route path={ROOT_PATH} element={<RootRedirect />} />
      <Route
        path={CONNECT_PATH}
        element={localMindroomOffered ? <ConnectPage /> : <Navigate to={ROOT_PATH} replace />}
      />
      {/* The widget a signed-in app serves over a BroadcastChannel; signed out, it says so. Its
          own route, or it would open as a space named "quick-capture" behind sign-in. */}
      <Route
        path={QUICK_CAPTURE_PATH}
        element={
          <Suspense fallback={null}>
            <QuickCapturePage />
          </Suspense>
        }
      />
      {/* The floating shell-approval window renders immediately without waiting for Matrix login. */}
      <Route
        path={SHELL_APPROVAL_PATH}
        element={
          <Suspense fallback={null}>
            <ShellApprovalView />
          </Suspense>
        }
      />
      <Route element={<AuthLayout />}>
        <Route path={LOGIN_PATH} Component={Login} />
        <Route path={REGISTER_PATH} Component={Register} />
        <Route path={RESET_PASSWORD_PATH} Component={ResetPassword} />
      </Route>
      <Route element={<ProtectedRoutes hashRouter={hashRouter} />}>
        {/* The portal hand-off asks the signed-in client for an OpenID token. */}
        <Route
          path={CONNECTIONS_PATH}
          element={
            <PageMain>
              <ConnectionsRoute />
            </PageMain>
          }
        />
        {/* A mailed invitation link. Its own route, or it would open as a space named "invite". */}
        <Route path={INVITE_PATH} element={<InvitePage />} />
        <Route path={HOME_PATH} element={<SectionPage navId="home" nav={<Home />} />}>
          <Route index element={<SectionIndex page={<HomeAllThreadsPage />} />} />
          <Route path={HOME_CREATE_PATH} element={<CreateRoomPage />} />
          <Route path={HOME_JOIN_PATH} element={<JoinAddressPage />} />
          <Route path={HOME_SEARCH_PATH} element={<HomeSearchPage />} />
          <Route path={HOME_ROOM_PATH} element={<RoomPage />} />
        </Route>
        <Route path={DIRECT_PATH} element={<SectionPage navId="direct" nav={<Direct />} />}>
          <Route index element={<SectionIndex page={<WelcomePage />} />} />
          <Route path={DIRECT_CREATE_PATH} element={<DirectCreate />} />
          <Route path={DIRECT_ROOM_PATH} element={<RoomPage />} />
        </Route>
        <Route path={SETTINGS_PATH} element={<SettingsDeepLink />} />
        <Route
          path={THREADS_PATH}
          element={
            <PageMain>
              <Outlet />
            </PageMain>
          }
        >
          <Route index element={<AllThreadsPage />} />
          <Route path={THREADS_ROOM_PATH} element={<RoomPage />} />
        </Route>
        <Route
          path={CANVASES_PATH}
          element={
            <PageMain>
              <Canvases />
            </PageMain>
          }
        />
        <Route
          path={USAGE_PATH}
          element={
            <PageMain>
              <UsagePage />
            </PageMain>
          }
        />
        <Route path={EXPLORE_PATH} element={<SectionPage nav={<ExploreNav />} />}>
          <Route index element={<SectionIndex page={<FeaturedRooms />} />} />
          <Route path={EXPLORE_FEATURED_PATH} element={<FeaturedRooms />} />
          <Route path={EXPLORE_SERVER_PATH} element={<PublicRooms />} />
        </Route>
        {/* A plugin's pages, never a space's. Its root is an index route, which outranks a
            space's `search/` and `lobby/` pages for a plugin with that id. */}
        <Route path={PLUGIN_ROOT_PATH}>
          <Route index element={<PluginPageRoute />} />
          <Route path="*" element={<PluginPageRoute />} />
        </Route>
        <Route path={ACTIVITY_PATH} element={<SectionPage nav={<ActivityNav />} />}>
          <Route index element={<SectionIndex page={<ActivityEmpty />} />} />
          <Route path={ACTIVITY_INVITES_PATH} element={<Invites />} />
          <Route path={ACTIVITY_ROOM_PATH} element={<RoomPage />} />
        </Route>
        {/* The Inbox became Activity; its old addresses, kept in bookmarks and notifications. */}
        <Route path="/inbox/*" element={<Navigate to={ACTIVITY_PATH} replace />} />
        <Route
          path={SPACE_PATH}
          element={
            <SpaceRouteProvider>
              <SpaceSectionPage />
            </SpaceRouteProvider>
          }
        >
          {/* A space opens on its lobby; phones stay here, its room list out over the lobby. */}
          <Route
            index
            element={<SectionIndex page={<SpaceLobbyRedirect />} phonePage={<Lobby />} />}
          />
          <Route path={SPACE_LOBBY_PATH} element={<Lobby />} />
          <Route path={SPACE_THREADS_PATH} element={<SpaceThreadsPage />} />
          <Route path={SPACE_SEARCH_PATH} element={<SpaceSearchPage />} />
          <Route path={SPACE_ROOM_PATH} element={<RoomPage />} />
        </Route>
      </Route>
      <Route path="*" element={<Navigate to={ROOT_PATH} replace />} />
    </Route>
  );

  // The hash router keeps routes after `#`, for hosts that cannot send every path to index.html;
  // the browser router lives under the deployment base path.
  const hashMode = hashRouter?.enabled === true;
  // A Universal Link the native app was opened with, before this router: where it starts.
  if (hashMode) moveWaitingUniversalLinkAfterHash(hashRouter?.basename);
  const makeRouter = hashMode ? createHashRouter : createBrowserRouter;
  return makeRouter(routes, { basename: hashMode ? hashRouter?.basename : getAppBasePath() });
};
