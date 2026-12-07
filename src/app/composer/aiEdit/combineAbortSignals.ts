/** Combine lifetimes on browsers predating AbortSignal.any (including iOS 16.4). */
export const combineAbortSignals = (...sources: AbortSignal[]) => {
  const controller = new AbortController();
  const cleanup = () => sources.forEach((source) => source.removeEventListener('abort', abort));
  const abort = () => {
    cleanup();
    controller.abort(sources.find((source) => source.aborted)?.reason);
  };
  if (sources.some((source) => source.aborted)) abort();
  else sources.forEach((source) => source.addEventListener('abort', abort, { once: true }));
  return { signal: controller.signal, cleanup };
};
