import { createContext, useContext } from 'react';
import type { LiveThreadBackUnder } from '../../navigation/phonePageSlide';

type AllThreadsUnderLayer = {
  enterLiveAllThreadsPeek: () => LiveThreadBackUnder | null;
  isAllThreadsSlideOwningThread: () => boolean;
};

// Kept separate from SpaceUnderLayerContext: a Space room can open from app-wide All Threads.
export const AllThreadsUnderLayerContext = createContext<AllThreadsUnderLayer | null>(null);
export const useAllThreadsUnderLayer = () => useContext(AllThreadsUnderLayerContext);
