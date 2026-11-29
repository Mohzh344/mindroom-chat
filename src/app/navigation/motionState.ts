// Shared with background jobs without pulling in navigation UI or styles.
const motionReaders = new Set<() => boolean>();

export const registerNavigationMotion = (isActive: () => boolean): (() => void) => {
  motionReaders.add(isActive);
  return () => {
    motionReaders.delete(isActive);
  };
};

export const isNavigationMotionActive = (): boolean => {
  for (const isActive of motionReaders) {
    if (isActive()) return true;
  }
  return false;
};
