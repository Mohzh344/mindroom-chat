import { abortableDelay } from '../lib/waitForScheduledWork';
import { isNavigationMotionActive } from './motionState';

export { isNavigationMotionActive };

export const INTERACTION_IDLE_POLL_MS = 50;

export const waitForInteractionIdle = async (
  signal: AbortSignal,
  shouldPause = isNavigationMotionActive
): Promise<void> => {
  while (!signal.aborted && shouldPause()) {
    // eslint-disable-next-line no-await-in-loop
    await abortableDelay(INTERACTION_IDLE_POLL_MS, signal);
  }
};
