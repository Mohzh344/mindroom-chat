import { Activity, useMemo, useState } from 'react';
import type { MatrixClient, Room } from 'matrix-js-sdk';
import { Outlet, useLocation, useMatch, type Location } from 'react-router-dom';
import { PassivePeekContext } from '../lib/hooks/usePaneCollapsed';
import { ScreenSize, useScreenSizeContext } from '../lib/hooks/useScreenSize';
import { useMatrixClient } from '../matrix/hooks/useMatrixClient';
import { useSpace } from '../matrix/hooks/useSpace';
import { getCanonicalAliasOrRoomId } from '../matrix/matrix';
import { canPlayLiveSlide } from '../navigation/phonePageSlide';
import { useLiveUnderLayerStage } from '../navigation/useLiveUnderLayerStage';
import * as css from '../navigation/liveUnderLayerStage.css';
import { historyPageOf, isSpaceThreadsPage } from '../routes/historyStack';
import { SPACE_ROOM_PATH, SPACE_THREADS_PATH } from '../routes/paths';
import { decodeRouteParam } from '../routes/pathUtils';
import { getRoomThreadExitTargetFromHistoryState } from '../routes/roomNavigateState';
import { SpacePageRoot } from '../sidebar/Navigation';
import { CollapsiblePageNav } from '../sidebar/ResizablePageNav';
import { Space } from '../sidebar/space/Space';
import { SpaceUnderLayerContext } from '../spaces/spaceUnderLayerContext';
import { SpaceThreadsPage } from '../spaces/threads/SpaceThreadsPage';
import { AllThreadsPassiveContext } from '../threads/all/allThreadsPassiveContext';

const isThisSpaceThreadsPath = (
  path: string | undefined,
  spaceAddresses: readonly string[]
): boolean => {
  if (!path) return false;
  const page = historyPageOf(path);
  if (!isSpaceThreadsPage(page)) return false;
  const [spaceSegment = ''] = page.pathname.split('/').filter(Boolean).map(decodeRouteParam);
  return spaceSegment.length > 0 && spaceAddresses.includes(spaceSegment);
};

const isThreadReturningToSpaceThreads = (
  location: Location,
  space: Room,
  mx: MatrixClient
): boolean => {
  if (!new URLSearchParams(location.search).get('threadId')) return false;
  const [routeSpaceSegment = ''] = location.pathname
    .split('/')
    .filter(Boolean)
    .map(decodeRouteParam);
  const spaceAddresses = [
    space.roomId,
    getCanonicalAliasOrRoomId(mx, space.roomId),
    ...(routeSpaceSegment ? [routeSpaceSegment] : []),
    ...(space.getAltAliases?.() ?? []),
  ];
  const browserHistoryState: unknown =
    typeof window !== 'undefined' ? (window as Partial<Window>).history?.state : undefined;
  const matchingBrowserState =
    browserHistoryState &&
    typeof browserHistoryState === 'object' &&
    (browserHistoryState as { key?: unknown }).key === location.key
      ? browserHistoryState
      : undefined;
  const exitTarget =
    getRoomThreadExitTargetFromHistoryState({ key: location.key, usr: location.state }) ??
    getRoomThreadExitTargetFromHistoryState(matchingBrowserState);
  return (
    exitTarget?.returnToOrigin === true &&
    isThisSpaceThreadsPath(exitTarget.exitPath, spaceAddresses)
  );
};

/**
 * A space with its navigation; it remembers the page open in that space.
 * On phones, parks `<SpaceThreadsPage />` in Layer 0 (`<Activity>`) only while viewing a thread
 * returning to this Space (`returnsToSpaceThreads`) to drive live 2-layer slides and edge swipes.
 * Keeps a single stable `<Outlet />` tree across phone/desktop rotation so staged thread drafts
 * are never unmounted on orientation change.
 */
export function SpaceSectionPage() {
  const phone = useScreenSizeContext() === ScreenSize.Mobile;
  const space = useSpace();
  const mx = useMatrixClient();
  const location = useLocation();
  const isOnSpaceThreads = useMatch(SPACE_THREADS_PATH) !== null;
  const isOnSpaceRoom = useMatch(SPACE_ROOM_PATH) !== null;
  const isThreadReturningToThisSpace = useMemo(
    () => isOnSpaceRoom && isThreadReturningToSpaceThreads(location, space, mx),
    [isOnSpaceRoom, location, mx, space]
  );

  // Never eagerly mount SpaceThreadsPage on a cold reload directly inside a thread.
  const [mountedSpaceId, setMountedSpaceId] = useState<string | null>(() =>
    isOnSpaceThreads ? space.roomId : null
  );
  const [prevRoute, setPrevRoute] = useState({ spaceId: space.roomId, isOnSpaceThreads, phone });
  const [slidingForward, setSlidingForward] = useState(false);

  const routeChanged =
    prevRoute.spaceId !== space.roomId ||
    prevRoute.isOnSpaceThreads !== isOnSpaceThreads ||
    prevRoute.phone !== phone;
  if (routeChanged) {
    const wasOnThisSpaceThreads =
      prevRoute.phone && prevRoute.spaceId === space.roomId && prevRoute.isOnSpaceThreads;
    setPrevRoute({ spaceId: space.roomId, isOnSpaceThreads, phone });
    if (isOnSpaceThreads) {
      setMountedSpaceId(space.roomId);
      setSlidingForward(false);
    } else if (phone && mountedSpaceId === space.roomId && isThreadReturningToThisSpace) {
      if (wasOnThisSpaceThreads && canPlayLiveSlide()) setSlidingForward(true);
    } else {
      setMountedSpaceId(null);
      setSlidingForward(false);
    }
  } else if (
    !isOnSpaceThreads &&
    mountedSpaceId !== null &&
    (!phone || mountedSpaceId !== space.roomId || !isThreadReturningToThisSpace)
  ) {
    setMountedSpaceId(null);
    setSlidingForward(false);
  }

  const stage = useLiveUnderLayerStage({
    phone,
    active: isOnSpaceThreads,
    warm: mountedSpaceId === space.roomId,
    slidingForward,
    setSlidingForward,
  });
  const { hasWarmUnder, enterLivePeek, isSlideOwningThread } = stage;
  const contextValue = useMemo(
    () => ({
      hasWarmSpaceThreads: hasWarmUnder,
      enterLiveSpaceThreadsPeek: enterLivePeek,
      isSpaceSlideOwningThread: isSlideOwningThread,
    }),
    [hasWarmUnder, enterLivePeek, isSlideOwningThread]
  );
  const outlet = useMemo(() => <Outlet />, []);

  return (
    <SpacePageRoot
      nav={
        <CollapsiblePageNav>
          <Space />
        </CollapsiblePageNav>
      }
    >
      <SpaceUnderLayerContext.Provider value={phone ? contextValue : null}>
        <div
          ref={stage.stageRef}
          className={phone ? css.Stage : css.PassThrough}
          data-space-section-stage={phone ? space.roomId : undefined}
        >
          {stage.mountUnder && (
            <div
              ref={stage.underRef}
              className={
                !phone ? css.PassThrough : isOnSpaceThreads ? css.ActiveLayer : css.ParkedUnderLayer
              }
              aria-hidden={!isOnSpaceThreads || undefined}
              data-space-threads-layer={phone ? '' : undefined}
            >
              <PassivePeekContext.Provider value={stage.parked}>
                <AllThreadsPassiveContext.Provider value={stage.parked && stage.peeking}>
                  <Activity mode={stage.underVisible ? 'visible' : 'hidden'}>
                    <SpaceThreadsPage />
                  </Activity>
                </AllThreadsPassiveContext.Provider>
              </PassivePeekContext.Provider>
            </div>
          )}
          {!isOnSpaceThreads && (
            <div
              ref={stage.overRef}
              className={phone ? css.ActiveLayer : css.PassThrough}
              data-space-outlet-layer={phone ? '' : undefined}
            >
              {outlet}
            </div>
          )}
        </div>
      </SpaceUnderLayerContext.Provider>
    </SpacePageRoot>
  );
}
