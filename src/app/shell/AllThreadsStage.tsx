import { Activity, Suspense, useState, type ReactNode } from 'react';
import { NavigationType, useLocation, useNavigationType, type Location } from 'react-router-dom';
import { PassivePeekContext } from '../lib/hooks/usePaneCollapsed';
import { ScreenSize, useScreenSizeContext } from '../lib/hooks/useScreenSize';
import { useActiveSession } from '../matrix/session/useSessionStore';
import * as css from '../navigation/liveUnderLayerStage.css';
import { canPlayLiveSlide } from '../navigation/phonePageSlide';
import { useLiveUnderLayerStage } from '../navigation/useLiveUnderLayerStage';
import { historyPageOf, isAllThreadsPage } from '../routes/historyStack';
import { decodeRouteParam, isRoomIdOrAliasSegment } from '../routes/pathUtils';
import { getRoomThreadExitTargetFromHistoryState } from '../routes/roomNavigateState';
import { AllThreadsPassiveContext } from '../threads/all/allThreadsPassiveContext';
import { AllThreadsUnderLayerContext } from '../threads/all/allThreadsUnderLayerContext';
import { PAGE_MAIN_ID, PAGE_MAIN_STYLE } from '../ui/page/Page';

const isThreadReturningToAllThreads = (location: Location, sessionId?: string): boolean => {
  if (!new URLSearchParams(location.search).get('threadId')) return false;
  const segments = location.pathname.split('/').filter(Boolean).map(decodeRouteParam);
  const [section = '', room = ''] = segments;
  if (
    (segments.length !== 2 && segments.length !== 3) ||
    !isRoomIdOrAliasSegment(room) ||
    (!['home', 'direct', 'activity', 'threads'].includes(section) &&
      !isRoomIdOrAliasSegment(section))
  ) {
    return false;
  }

  const historyState = window.history.state as { key?: unknown } | null;
  const target =
    getRoomThreadExitTargetFromHistoryState({ key: location.key, usr: location.state }) ??
    (historyState?.key === location.key
      ? getRoomThreadExitTargetFromHistoryState(historyState)
      : undefined);
  return (
    target?.returnToOrigin === true &&
    !!target.exitPath &&
    (target.sessionId === undefined || target.sessionId === sessionId) &&
    isAllThreadsPage(historyPageOf(target.exitPath))
  );
};

/** On phones, keeps /threads/ live while reading a thread opened from it. */
export function AllThreadsStage({
  page,
  threads,
  waitingForAlias,
}: {
  page: ReactNode;
  threads: ReactNode;
  waitingForAlias: boolean;
}) {
  const location = useLocation();
  const navigationType = useNavigationType();
  const phone = useScreenSizeContext() === ScreenSize.Mobile;
  const sessionId = useActiveSession()?.sessionId;
  const active = isAllThreadsPage(location);
  const [warm, setWarm] = useState(active);
  const [previous, setPrevious] = useState({ active, phone, sessionId });
  const [slidingForward, setSlidingForward] = useState(false);

  const keepParked =
    phone &&
    warm &&
    previous.sessionId === sessionId &&
    isThreadReturningToAllThreads(location, sessionId);
  if (active !== previous.active || phone !== previous.phone || sessionId !== previous.sessionId) {
    setPrevious({ active, phone, sessionId });
    if (active || !keepParked) {
      setWarm(active);
      setSlidingForward(false);
    } else if (
      previous.phone &&
      previous.active &&
      navigationType !== NavigationType.Pop &&
      canPlayLiveSlide()
    ) {
      setSlidingForward(true);
    }
  } else if (!active && warm && !keepParked) {
    setWarm(false);
    setSlidingForward(false);
  }

  const stage = useLiveUnderLayerStage({
    phone,
    active,
    warm,
    slidingForward,
    setSlidingForward,
    deferForwardSlide: waitingForAlias,
    allowPeek: !waitingForAlias,
  });
  const underLayer = {
    enterLiveAllThreadsPeek: stage.enterLivePeek,
    isAllThreadsSlideOwningThread: stage.isSlideOwningThread,
  };
  return (
    <AllThreadsUnderLayerContext value={phone ? underLayer : null}>
      <div
        ref={stage.stageRef}
        className={phone ? css.Stage : css.PassThrough}
        data-all-threads-stage={phone ? '' : undefined}
      >
        {!active && (
          <div
            ref={stage.overRef}
            className={phone ? css.ActiveLayer : css.PassThrough}
            data-all-threads-outlet-layer={phone ? '' : undefined}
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
            data-all-threads-layer="threads"
          >
            <main
              id={active ? PAGE_MAIN_ID : undefined}
              data-page-main={active ? '' : undefined}
              style={PAGE_MAIN_STYLE}
            >
              <PassivePeekContext.Provider value={stage.parked}>
                <AllThreadsPassiveContext.Provider value={stage.parked && stage.peeking}>
                  <Activity mode={stage.underVisible ? 'visible' : 'hidden'}>
                    <Suspense fallback={null}>{threads}</Suspense>
                  </Activity>
                </AllThreadsPassiveContext.Provider>
              </PassivePeekContext.Provider>
            </main>
          </div>
        )}
      </div>
    </AllThreadsUnderLayerContext>
  );
}
