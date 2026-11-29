/** Wait for work scheduled for a later task, cancelling it if the owner leaves. */
export const waitForScheduledWork = (
  signal: AbortSignal,
  schedule: (run: () => void) => () => void
): Promise<void> => {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      signal.removeEventListener('abort', abort);
      resolve();
    };
    const abort = () => {
      cancel();
      done();
    };
    const cancel = schedule(done);
    signal.addEventListener('abort', abort, { once: true });
  });
};

export const abortableDelay = (ms: number, signal: AbortSignal): Promise<void> =>
  waitForScheduledWork(signal, (run) => {
    const timer = setTimeout(run, ms);
    return () => clearTimeout(timer);
  });
