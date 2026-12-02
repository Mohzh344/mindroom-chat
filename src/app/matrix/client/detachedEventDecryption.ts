import type { MatrixClient, MatrixEvent } from 'matrix-js-sdk';

type PendingKeyQueue = {
  getEventsPendingRoomKey(roomId: string, sessionId: string): MatrixEvent[];
  removeEventFromPendingList(event: MatrixEvent): void;
};

/** Keep SDK key retries for detached copies only for the lifetime of their reader. */
export const releaseDetachedDecryptionsOnAbort = (
  mx: MatrixClient,
  copies: readonly MatrixEvent[],
  signal: AbortSignal
) => {
  // SDK 45.2 has no public cancellation API. Its remover uses MatrixEvent identity, not ID.
  const { eventDecryptor: queue } = (mx.getCrypto?.() ?? {}) as {
    eventDecryptor?: PendingKeyQueue;
  };
  if (!queue?.getEventsPendingRoomKey || !queue.removeEventFromPendingList) return;

  const release = (copy: MatrixEvent) => {
    const roomId = copy.getRoomId();
    const sessionId: unknown = copy.getWireContent().session_id;
    if (!roomId || typeof sessionId !== 'string' || !copy.isDecryptionFailure()) return;
    // The SDK remover creates an empty room bucket if called for a room with no pending events.
    const pending = queue.getEventsPendingRoomKey(roomId, sessionId);
    if (pending.includes(copy)) queue.removeEventFromPendingList(copy);
  };
  const onAbort = () =>
    copies.forEach((copy) => {
      const inFlight = copy.getDecryptionPromise();
      // The attempt (or a queued retry) can add itself to the pending list after abort.
      const done = () => release(copy);
      if (inFlight) void inFlight.then(done, done);
      else done();
    });
  if (signal.aborted) onAbort();
  else signal.addEventListener('abort', onAbort, { once: true });
};
