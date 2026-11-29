import { createContext, useContext } from 'react';
import type { LiveThreadBackUnder } from '../navigation/phonePageSlide';

export type SpaceUnderLayerContextValue = {
  /** Whether this Space's All threads view is currently mounted and warm for live peek. */
  hasWarmSpaceThreads: () => boolean;
  /** Reveals the parked Space All threads view behind the active thread on phones. */
  enterLiveSpaceThreadsPeek: () => LiveThreadBackUnder | null;
  /** True while SpaceSectionPage owns a forward slide into the active thread. */
  isSpaceSlideOwningThread: () => boolean;
};

export const SpaceUnderLayerContext = createContext<SpaceUnderLayerContextValue | null>(null);

export const useSpaceUnderLayer = (): SpaceUnderLayerContextValue | null =>
  useContext(SpaceUnderLayerContext);

export {
  AllThreadsPassiveContext as SpaceThreadsPassiveContext,
  useIsAllThreadsPassive as useIsSpaceThreadsPassive,
} from '../threads/all/allThreadsPassiveContext';
