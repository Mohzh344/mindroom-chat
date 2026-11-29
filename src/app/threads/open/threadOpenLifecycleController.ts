import { useEffect, useLayoutEffect } from 'react';
import type { ThreadOpenRuntime, ThreadRoute, ThreadSessionCommands } from './threadSessionTypes';

/** Install after route opening and before focus consumers, independently of snapshot updates. */
export const useThreadOpenLifecycleController = ({
  route: { roomId, threadId, eventId },
  commands,
  runtime,
}: {
  route: ThreadRoute;
  commands: ThreadSessionCommands;
  runtime: ThreadOpenRuntime;
}) => {
  // Establish the opening paint hold before any incomplete rows can show. On a click,
  // startOpen leaves SDK/cache work for after the first frame.
  useLayoutEffect(() => {
    if (!threadId) return undefined;
    return commands.startOpen(
      runtime,
      typeof window !== 'undefined' && window.event?.type === 'click'
    );
  }, [commands, runtime, roomId, threadId, eventId]);

  const { render, viewport } = runtime;
  useEffect(() => {
    if (threadId) return;
    commands.leaveThread({ render, viewport });
  }, [commands, render, viewport, threadId]);
};
