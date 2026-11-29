import { Activity, Suspense, createContext, useContext, useState, type ReactNode } from 'react';
import classNames from 'classnames';
import { NavigationType, useLocation, useNavigationType, type Location } from 'react-router-dom';
import { PassivePeekContext } from '../lib/hooks/usePaneCollapsed';
import { ScreenSize, useScreenSizeContext } from '../lib/hooks/useScreenSize';
import { useActiveSession } from '../matrix/session/useSessionStore';
import * as css from '../navigation/liveUnderLayerStage.css';
import { canPlayLiveSlide } from '../navigation/phonePageSlide';
import { useLiveUnderLayerStage } from '../navigation/useLiveUnderLayerStage';
import { historyPageOf } from '../routes/historyStack';
import { HOME_PATH, THREADS_PATH } from '../routes/paths';
import { decodeRouteParam, isRoomIdOrAliasSegment, matchesIndexPath } from '../routes/pathUtils';
import { getRoomThreadExitTargetFromHistoryState } from '../routes/roomNavigateState';
import { AllThreadsPassiveContext } from '../threads/all/allThreadsPassiveContext';
import { AllThreadsUnderLayerContext } from '../threads/all/allThreadsUnderLayerContext';
import { PAGE_MAIN_ID, PAGE_MAIN_STYLE } from '../ui/page/Page';
import { ContainerColor } from '../ui/styles/ContainerColor.css';

type Overview = 'threads' | 'home';

// Null means no stage. Inside the stage the value says whether it hosts the Home index body.
const HomeIndexHostedContext = createContext<boolean | null>(null);
export const useHomeIndexHost = () => useContext(HomeIndexHostedContext);

const overviewOf = (pathname: string): Overview | null => {
  if (matchesIndexPath(pathname, THREADS_PATH)) return 'threads';
  if (matchesIndexPath(pathname, HOME_PATH)) return 'home';
  return null;
};

const getThreadReturnOverview = (location: Location, sessionId?: string): Overview | null => {
  if (!new URLSearchParams(location.search).get('threadId')) return null;
  const segments = location.pathname.split('/').filter(Boolean).map(decodeRouteParam);
  const [section = '', room = ''] = segments;
  if (
    (segments.length !== 2 && segments.length !== 3) ||
    !isRoomIdOrAliasSegment(room) ||
    (!['home', 'direct', 'activity', 'threads'].includes(section) &&
      !isRoomIdOrAliasSegment(section))
  ) {
    return null;
  }

  const historyState = window.history.state as { key?: unknown } | null;
  const target =
    getRoomThreadExitTargetFromHistoryState({ key: location.key, usr: location.state }) ??
    (historyState?.key === location.key
      ? getRoomThreadExitTargetFromHistoryState(historyState)
      : undefined);
  return target?.returnToOrigin === true &&
    target.exitPath &&
    (target.sessionId === undefined || target.sessionId === sessionId)
    ? overviewOf(historyPageOf(target.exitPath).pathname)
    : null;
};

/** Keeps the overview live across top-level routes, without moving the routed page tree. */
export function AllThreadsStage({
  page,
  threads,
  home,
  waitingForAlias,
}: {
  page: ReactNode;
  threads: ReactNode;
  home: ReactNode;
  waitingForAlias: boolean;
}) {
  const location = useLocation();
  const navigationType = useNavigationType();
  const phone = useScreenSizeContext() === ScreenSize.Mobile;
  const sessionId = useActiveSession()?.sessionId;
  const active = overviewOf(location.pathname);
  const [mountedOverview, setMountedOverview] = useState(active);
  const [previous, setPrevious] = useState({ active, phone, sessionId });
  const [slidingForward, setSlidingForward] = useState(false);

  const keepParked =
    phone &&
    mountedOverview !== null &&
    previous.sessionId === sessionId &&
    mountedOverview === getThreadReturnOverview(location, sessionId);
  if (active !== previous.active || phone !== previous.phone || sessionId !== previous.sessionId) {
    setPrevious({ active, phone, sessionId });
    if (active || !keepParked) {
      setMountedOverview(active);
      setSlidingForward(false);
    } else if (
      previous.phone &&
      previous.active === mountedOverview &&
      navigationType !== NavigationType.Pop &&
      canPlayLiveSlide()
    ) {
      setSlidingForward(true);
    }
  } else if (!active && mountedOverview !== null && !keepParked) {
    setMountedOverview(null);
    setSlidingForward(false);
  }

  const stage = useLiveUnderLayerStage({
    phone,
    active: active !== null,
    warm: mountedOverview !== null,
    slidingForward,
    setSlidingForward,
    deferForwardSlide: waitingForAlias,
    allowPeek: !waitingForAlias,
  });
  const underLayer = {
    enterLiveAllThreadsPeek: stage.enterLivePeek,
    isAllThreadsSlideOwningThread: stage.isSlideOwningThread,
  };
  const overview = active ?? mountedOverview;
  const homeHosted = active === 'home';
  return (
    <AllThreadsUnderLayerContext value={phone ? underLayer : null}>
      <HomeIndexHostedContext value={homeHosted}>
        <div
          ref={stage.stageRef}
          className={
            phone
              ? css.Stage
              : classNames(css.ActiveLayer, ContainerColor({ variant: 'Background' }))
          }
          data-all-threads-stage={phone ? '' : undefined}
        >
          {active !== 'threads' && (
            <div
              ref={stage.overRef}
              className={phone && !homeHosted ? css.ActiveLayer : css.PassThrough}
              data-all-threads-outlet-layer={phone && !homeHosted ? '' : undefined}
            >
              {page}
            </div>
          )}
          {stage.mountUnder && (
            <div
              ref={stage.underRef}
              className={
                phone ? (active ? css.ActiveLayer : css.ParkedUnderLayer) : css.PassThrough
              }
              aria-hidden={!active || undefined}
              data-all-threads-layer={overview}
            >
              <main
                id={active ? PAGE_MAIN_ID : undefined}
                data-page-main={active ? '' : undefined}
                style={PAGE_MAIN_STYLE}
              >
                <PassivePeekContext.Provider value={stage.parked}>
                  <AllThreadsPassiveContext.Provider value={stage.parked && stage.peeking}>
                    <Activity key={overview} mode={stage.underVisible ? 'visible' : 'hidden'}>
                      <Suspense fallback={null}>{overview === 'home' ? home : threads}</Suspense>
                    </Activity>
                  </AllThreadsPassiveContext.Provider>
                </PassivePeekContext.Provider>
              </main>
            </div>
          )}
        </div>
      </HomeIndexHostedContext>
    </AllThreadsUnderLayerContext>
  );
}
