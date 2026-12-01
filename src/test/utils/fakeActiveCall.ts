import type { ActiveCall } from '../../app/calls/callStore';
import type { CallPhase } from '../../app/calls/RoomCall';

export const fakeActiveCall = (phase: CallPhase = 'connecting') => {
  const listeners = new Set<() => void>();
  const active = {
    kind: 'room',
    call: {
      getState: () => ({ phase }),
      subscribe: (listener: () => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    },
  } as unknown as ActiveCall;
  return {
    active,
    setPhase: (next: CallPhase) => {
      phase = next;
      listeners.forEach((listener) => listener());
    },
  };
};
