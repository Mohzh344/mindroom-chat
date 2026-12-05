import { createContext, useContext, useEffectEvent, useLayoutEffect } from 'react';

export type FindRevealConsumer = 'collapsible' | 'finished-work';
export type FindRevealRequest = { eventId: string; nonce: number };

// The provider lives above virtual rows, so a request stays consumed even after a row remounts.
export const FindRevealContext = createContext<
  | {
      request: FindRevealRequest;
      consume: (request: FindRevealRequest, consumer: FindRevealConsumer) => boolean;
    }
  | undefined
>(undefined);

export function useFindReveal(
  eventId: string | undefined,
  consumer: FindRevealConsumer,
  eligible: boolean,
  onReveal: () => void
): void {
  const reveal = useContext(FindRevealContext);
  const applyReveal = useEffectEvent(onReveal);
  useLayoutEffect(() => {
    if (!eligible || !reveal || reveal.request.eventId !== eventId) return;
    if (reveal.consume(reveal.request, consumer)) applyReveal();
  }, [consumer, eligible, eventId, reveal]);
}
