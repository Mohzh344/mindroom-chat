import { createContext, useContext } from 'react';

/** True during a Back peek, when Space cards and controls suppress badges and focus effects. */
export const AllThreadsPassiveContext = createContext(false);

export const useIsAllThreadsPassive = (): boolean => useContext(AllThreadsPassiveContext);
