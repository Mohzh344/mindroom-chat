import { useCallback, useLayoutEffect, useRef, useState, type Dispatch } from 'react';
import { flushSync } from 'react-dom';
import { useInert } from '../lib/hooks/useInert';
import { useLatestRef } from '../lib/hooks/useLatestRef';
import {
  completeLiveSlideHandoff,
  isLiveSlideSyncExit,
  playLiveSlide,
  skipActiveLiveSlide,
  SWIPE_THREAD_STAGE,
  SWIPE_UNDER_THREAD,
  type LiveThreadBackUnder,
} from './phonePageSlide';

type StageOptions = {
  phone: boolean;
  active: boolean;
  warm: boolean;
  slidingForward: boolean;
  setSlidingForward: Dispatch<boolean>;
  deferForwardSlide?: boolean;
  allowPeek?: boolean;
};

/** Coordinates the live layers; callers decide which route is worth keeping warm. */
export function useLiveUnderLayerStage({
  phone,
  active,
  warm,
  slidingForward,
  setSlidingForward,
  deferForwardSlide = false,
  allowPeek = true,
}: StageOptions) {
  const stageRef = useRef<HTMLDivElement>(null);
  const underRef = useRef<HTMLDivElement>(null);
  const overRef = useRef<HTMLDivElement>(null);
  const mountedRef = useRef(false);
  const [peeking, setPeeking] = useState(false);
  const mountUnder = active || (phone && warm);
  const parked = phone && !active;
  if (peeking && (!parked || !warm)) setPeeking(false);

  const latestRef = useLatestRef({ phone, active, warm, allowPeek, slidingForward });
  useLayoutEffect(() => {
    const stage = stageRef.current;
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (stage?.hasAttribute(SWIPE_THREAD_STAGE)) skipActiveLiveSlide(false);
    };
  }, []);

  useLayoutEffect(() => {
    const focused = document.activeElement;
    if (
      parked &&
      (focused instanceof HTMLElement || focused instanceof SVGElement) &&
      underRef.current?.contains(focused)
    ) {
      focused.blur();
    }
  }, [parked]);
  useInert(underRef, mountUnder && parked);

  useLayoutEffect(() => {
    if (active) completeLiveSlideHandoff();
  }, [active]);

  const revealLayers = useCallback(() => {
    const [stage, under, over] = [stageRef.current, underRef.current, overRef.current];
    if (!stage || !under || !over) return null;
    stage.setAttribute(SWIPE_THREAD_STAGE, '');
    under.setAttribute(SWIPE_UNDER_THREAD, '');
    return {
      stage,
      under,
      over,
      hide(setVisible: Dispatch<boolean>) {
        if (mountedRef.current) {
          if (isLiveSlideSyncExit()) flushSync(() => setVisible(false));
          else setVisible(false);
        }
        stage.removeAttribute(SWIPE_THREAD_STAGE);
        under.removeAttribute(SWIPE_UNDER_THREAD);
      },
    };
  }, []);

  useLayoutEffect(() => {
    if (!phone || !slidingForward || deferForwardSlide) return undefined;
    const layers = revealLayers();
    if (!layers) {
      setSlidingForward(false);
      return undefined;
    }
    const { hide, ...elements } = layers;
    const slide = playLiveSlide({
      direction: 'forward',
      ...elements,
      exit: () => hide(setSlidingForward),
    });
    return () => slide.skip(false);
  }, [deferForwardSlide, phone, revealLayers, setSlidingForward, slidingForward]);

  const enterLivePeek = useCallback((): LiveThreadBackUnder | null => {
    const current = latestRef.current;
    if (!current.phone || !current.warm || current.active || !current.allowPeek) return null;
    const layers = revealLayers();
    if (!layers) return null;
    try {
      flushSync(() => setPeeking(true));
    } catch (error) {
      layers.hide(setPeeking);
      throw error;
    }
    const { hide, ...elements } = layers;
    return { ...elements, exit: () => hide(setPeeking) };
  }, [latestRef, revealLayers]);

  const hasWarmUnder = useCallback(
    () => latestRef.current.phone && latestRef.current.warm,
    [latestRef]
  );
  const isSlideOwningThread = useCallback(() => latestRef.current.slidingForward, [latestRef]);
  return {
    stageRef,
    underRef,
    overRef,
    mountUnder,
    parked,
    peeking,
    underVisible: active || (phone && ((slidingForward && !deferForwardSlide) || peeking)),
    enterLivePeek,
    hasWarmUnder,
    isSlideOwningThread,
  };
}
