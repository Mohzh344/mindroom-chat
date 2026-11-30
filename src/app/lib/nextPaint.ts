/** Schedule work in the next frame, preserving a microtask fallback outside a browser. */
export const onNextFrame = (run: () => void, fallback = queueMicrotask): (() => void) => {
  if (typeof requestAnimationFrame === 'function') {
    const frame = requestAnimationFrame(run);
    return () => cancelAnimationFrame(frame);
  }
  let cancelled = false;
  fallback(() => {
    if (!cancelled) run();
  });
  return () => {
    cancelled = true;
  };
};

/** Combine layout notifications into one measurement outside the observer's delivery loop. */
export const coalesceOnNextFrame = (measure: () => void) => {
  let frame = 0;
  return {
    schedule: () => {
      if (typeof requestAnimationFrame === 'undefined') {
        measure();
      } else if (!frame) {
        frame = requestAnimationFrame(() => {
          frame = 0;
          measure();
        });
      }
    },
    cancel: () => {
      if (frame) cancelAnimationFrame(frame);
      frame = 0;
    },
  };
};

/** Start a task after the frame, not inside the frame or the current input event's microtasks. */
export const afterNextPaint = (run: () => void): (() => void) => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const cancelFrame = onNextFrame(
    () => {
      timer = setTimeout(run, 0);
    },
    (schedule) => schedule()
  );
  return () => {
    cancelFrame();
    clearTimeout(timer);
  };
};
