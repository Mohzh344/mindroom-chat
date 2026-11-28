import { atom, useSetAtom } from 'jotai';
import { type RefObject, useEffect } from 'react';
import { type InteractiveSwipeBegin, SWIPE_PRIORITY } from './interactiveSwipe';
import { useEdgeSwipe } from './useEdgeSwipe';

/**
 * How many back swipes (a thread's) are on: while one is, a swipe from the screen's left edge
 * goes back, and a phone's drawer leaves that swipe to it.
 */
export const edgeSwipeBackCountAtom = atom(0);

export const useEdgeSwipeBack = (
  onBack: () => void,
  enabled: boolean = true,
  options: {
    allowBodyStart?: boolean;
    blockStandaloneWebApp?: boolean;
    bodyWithin?: RefObject<Element | null>;
    priority?: number;
    begin?: InteractiveSwipeBegin;
  } = {}
): void => {
  useEdgeSwipe({
    direction: 'back',
    enabled,
    onSwipe: onBack,
    allowBodyStart: options.allowBodyStart,
    blockStandaloneWebApp: options.blockStandaloneWebApp,
    bodyWithin: options.bodyWithin,
    priority: options.priority ?? SWIPE_PRIORITY.PAGE,
    begin: options.begin,
  });

  const setCount = useSetAtom(edgeSwipeBackCountAtom);
  useEffect(() => {
    if (!enabled) return undefined;
    setCount((count) => count + 1);
    return () => setCount((count) => count - 1);
  }, [enabled, setCount]);
};
