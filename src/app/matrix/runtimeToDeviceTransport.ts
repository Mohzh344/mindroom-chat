import { calculateRetryBackoff, HTTPError, MatrixClient, safeGetRetryAfterMs } from 'matrix-js-sdk';
import type { CryptoApi } from 'matrix-js-sdk/lib/crypto-api';
import type { ToDeviceMessage } from 'matrix-js-sdk/lib/models/ToDeviceMessage';
import { abortableDelay } from '../lib/waitForScheduledWork';
import { ModelRuntime, signedModelDevices } from './runtimeDeviceTrust';

// Match the SDK's ToDeviceMessageQueue batch size without using its persistent FIFO.
const MAX_BATCH_SIZE = 20;

const recipientKey = (r: { userId: string; deviceId: string }): string =>
  JSON.stringify([r.userId, r.deviceId]);

/** Send one chunk of ephemeral ciphertext without persisting it in the SDK queue. */
export const sendEncryptedToDeviceChunk = (
  mx: MatrixClient,
  chunk: readonly ToDeviceMessage[],
  txnId?: string
): ReturnType<MatrixClient['sendToDevice']> => {
  const messages = new Map<string, Map<string, Record<string, unknown>>>();
  for (const { userId, deviceId, payload } of chunk) {
    let devices = messages.get(userId);
    if (!devices) messages.set(userId, (devices = new Map()));
    devices.set(deviceId, payload);
  }
  return mx.sendToDevice('m.room.encrypted', messages, txnId);
};

// The SDK gives up after step 4. Keep its last delay if the caller's deadline allows more retries.
const MAX_SDK_BACKOFF_STEP = 4;
export const toDeviceRetryBackoff = (error: Error, attempt: number): number =>
  calculateRetryBackoff(error, Math.min(attempt, MAX_SDK_BACKOFF_STEP), true);

/** Honor a positive homeserver delay on a 429; otherwise use the SDK backoff. */
export const toDeviceRateLimitDelay = (error: unknown, attempt = 1): number | undefined => {
  if (!(error instanceof HTTPError) || error.httpStatus !== 429) return undefined;
  const hint = safeGetRetryAfterMs(error, 0);
  // Don't hand the original hint to the SDK again: a zero or expired hint would bypass backoff.
  const delay = hint > 0 ? hint : toDeviceRetryBackoff(new HTTPError(error.message, 429), attempt);
  // Avoid overflow in setTimeout, including for delay suggestions beyond the caller's deadline.
  return delay > 0 ? Math.min(delay, 2 ** 31 - 1) : undefined;
};

const encryptAndSendDevices = async (
  mx: MatrixClient,
  crypto: CryptoApi,
  eventType: string,
  devices: ModelRuntime[],
  content: Record<string, unknown>,
  signal: AbortSignal,
  onDelivered: () => void
): Promise<Set<string>> => {
  const ready: ToDeviceMessage[] = [];
  const sent = new Set<string>();
  let flushing: Promise<void> | undefined;
  const flush = async () => {
    // Coalesce encryptions that settle together without waiting on any unfinished key claims.
    await Promise.resolve();
    let rateLimitAttempt = 0;
    while (ready.length && !signal.aborted) {
      const chunk = ready.splice(0, MAX_BATCH_SIZE);
      try {
        await sendEncryptedToDeviceChunk(mx, chunk);
        rateLimitAttempt = 0;
        for (const recipient of chunk) sent.add(recipientKey(recipient));
        if (!signal.aborted) onDelivered();
      } catch (error) {
        const delay = toDeviceRateLimitDelay(error, rateLimitAttempt + 1);
        if (delay === undefined || signal.aborted) continue;
        rateLimitAttempt += 1;
        await abortableDelay(delay, signal);
        if (!signal.aborted) ready.unshift(...chunk);
      }
    }
    flushing = undefined;
  };

  let onAbort: () => void = () => undefined;
  const aborted = new Promise<void>((resolve) => {
    onAbort = resolve;
  });
  if (signal.aborted) return sent;
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    // Encrypt separately: the SDK rejects a whole encryption batch if one device has no session.
    const encrypting = Promise.allSettled(
      devices.map(async (device) => {
        const encrypted = await crypto.encryptToDeviceMessages(eventType, [device], content);
        if (signal.aborted || encrypted.eventType !== 'm.room.encrypted') return;
        const recipient = encrypted.batch.find(
          (item) => item.userId === device.userId && item.deviceId === device.deviceId
        );
        if (!recipient) return;
        ready.push(recipient);
        flushing ??= flush();
      })
    );
    await Promise.race([encrypting.then(() => flushing), aborted]);
    return sent;
  } finally {
    signal.removeEventListener('abort', onAbort);
    if (signal.aborted) ready.length = 0;
  }
};

/** Retry only missing recipients; never queue plaintext or broaden an encrypted batch. */
const sendBatch = async (
  mx: MatrixClient,
  eventType: string,
  devices: ModelRuntime[],
  content: Record<string, unknown>,
  signal: AbortSignal,
  onDelivered: () => void,
  retrySignal = signal
): Promise<void> => {
  const crypto = mx.getCrypto();
  if (crypto === undefined) return;
  let remaining = devices;
  for (const delay of [0, 250, 1000]) {
    const roundSignal = delay ? retrySignal : signal;
    if (roundSignal.aborted || remaining.length === 0) return;
    if (delay) await abortableDelay(delay, roundSignal);
    if (roundSignal.aborted) return;
    try {
      const current = await signedModelDevices(mx, [...new Set(remaining.map((d) => d.userId))]);
      if (roundSignal.aborted) return;
      remaining = remaining.filter((d) => current.some((known) => known.id === d.id));
      if (!remaining.length) return;
      const sent = await encryptAndSendDevices(
        mx,
        crypto,
        eventType,
        remaining,
        content,
        roundSignal,
        onDelivered
      );
      remaining = remaining.filter((device) => !sent.has(recipientKey(device)));
    } catch {
      // Olm session creation or transport may race device discovery. Try again next round.
    }
  }
};

/**
 * Retries because an Olm message can arrive before the receiver knows a new sender device.
 * Reports the first homeserver acceptance immediately via `onDelivered`, even without a reply.
 * Returns whether any encrypted message was accepted.
 * Callers passing `retrySignal` must abort it alongside `signal` to cancel the whole request.
 */
export const sendEncryptedToDeviceRequest = async (
  mx: MatrixClient,
  eventType: string,
  devices: ModelRuntime[],
  content: Record<string, unknown>,
  signal: AbortSignal,
  answered: (runtimeId: string) => boolean,
  retrySignal?: AbortSignal,
  onDelivered?: () => void
): Promise<boolean> => {
  if (signal.aborted) return false;
  const retries = retrySignal ?? signal;
  let delivered = false;
  const markDelivered = () => {
    if (delivered) return;
    delivered = true;
    onDelivered?.();
  };
  await sendBatch(mx, eventType, devices, content, signal, markDelivered, retries);
  for (const delay of [2000, 3000]) {
    if (retries.aborted || devices.every((device) => answered(device.id))) break;
    await abortableDelay(delay, retries);
    if (retries.aborted) break;
    const unanswered = devices.filter((device) => !answered(device.id));
    if (!unanswered.length) break;
    await sendBatch(mx, eventType, unanswered, content, retries, markDelivered);
  }
  return delivered;
};
