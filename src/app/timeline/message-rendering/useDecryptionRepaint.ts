import { useCallback, useEffect, useMemo, useReducer, useRef, type RefObject } from 'react';
import { EventType, MatrixEventEvent, type MatrixClient, type MatrixEvent } from 'matrix-js-sdk';
import { matchesEnum } from '../../lib/matchesEnum';
import { isUnreadableYet } from '../../matrix/decryptionWaits';

const REPAINT_EVENTS = [MatrixEventEvent.Decrypted, MatrixEventEvent.Replaced] as const;

type RowKey = string | number | bigint;
export type RowEventBuckets = Map<RowKey, MatrixEvent[]>;
export type RowEventCapture = {
  run: <T>(key: RowKey, fn: () => T) => T;
  prune: (activeKeys: ReadonlySet<RowKey>) => void;
};

// A failed event already has a clear m.room.message placeholder, even during a key retry.
const isFirstDecryptionPending = (event: MatrixEvent): boolean =>
  matchesEnum(event.getType(), EventType.RoomMessageEncrypted) && isUnreadableYet(event);

/**
 * Re-render the host when an encrypted row on screen decrypts or gets new content from an edit,
 * or when an edit already on a row decrypts.
 * An encrypted edit, such as each step of an agent reply streaming in an encrypted room, replaces
 * its target only once decrypted, after the timeline change that brought it; an edit in a room
 * without encryption replaces its target before that change. Listens to the events the last
 * render showed or deferred for decryption, and unsubscribes from rows that left the screen.
 */
export const useDecryptionRepaint = (
  renderedEventsRef: RefObject<MatrixEvent[]>,
  client?: Pick<MatrixClient, 'getCrypto' | 'decryptEventIfNeeded'>,
  rowBucketsRef?: RefObject<RowEventBuckets | undefined>
) => {
  const [decryptions, repaint] = useReducer((value: number) => value + 1, 0);
  const deferredRef = useRef<MatrixEvent[]>([]);
  deferredRef.current = [];
  // Scratch captures are published only when the viewport commits.
  const captures = useRef<[RowKey, MatrixEvent[]][]>([]);
  captures.current.length = 0;
  const captureRowEvents = useMemo<RowEventCapture>(
    () => ({
      run(key, fn) {
        if (!rowBucketsRef) return fn();
        const bucket: MatrixEvent[] = [];
        const rendered = renderedEventsRef.current;
        const firstDeferred = deferredRef.current.length;
        renderedEventsRef.current = bucket;
        try {
          return fn();
        } finally {
          renderedEventsRef.current = rendered;
          // Deferred encrypted events stay in the row bucket; only new deferrals get retried.
          if (deferredRef.current.length > firstDeferred)
            bucket.push(...deferredRef.current.slice(firstDeferred));
          captures.current.push([key, bucket]);
        }
      },
      // Rows call captureRowEvents.run() during render. TimelineViewport calls prune() in its
      // layout effect so the subscription effect below reads only committed row buckets.
      prune(activeKeys) {
        if (!rowBucketsRef) return;
        const buckets = (rowBucketsRef.current ??= new Map());
        for (const [key, bucket] of captures.current) {
          if (bucket.length) buckets.set(key, bucket);
          else buckets.delete(key);
        }
        for (const key of buckets.keys()) if (!activeKeys.has(key)) buckets.delete(key);
        captures.current.length = 0;
      },
    }),
    [renderedEventsRef, rowBucketsRef]
  );
  const hasCrypto = !!client?.getCrypto();
  const deferUntilDecrypted = useCallback(
    (event: MatrixEvent): boolean => {
      if (!hasCrypto || !isFirstDecryptionPending(event)) return false;
      deferredRef.current.push(event);
      return true;
    },
    [hasCrypto]
  );
  const subscribedRef = useRef(new Set<MatrixEvent>());
  useEffect(() => {
    const subscribed = subscribedRef.current;
    const retry = new Set(deferredRef.current);
    const current = new Set(retry);
    const watchRendered = (event: MatrixEvent) => {
      if (event.isEncrypted?.()) current.add(event);
      // The SDK can put an edit on the event before it decrypts the edit (one the server bundles
      // with the event); the row shows what it says once it decrypts.
      const replacement = event.replacingEvent?.();
      if (replacement && isUnreadableYet(replacement)) current.add(replacement);
    };
    renderedEventsRef.current?.forEach(watchRendered);
    rowBucketsRef?.current?.forEach((bucket) => bucket.forEach(watchRendered));
    subscribed.forEach((event) => {
      if (current.has(event)) return;
      REPAINT_EVENTS.forEach((name) => event.removeListener(name, repaint));
      subscribed.delete(event);
    });
    current.forEach((event) => {
      // Rows can hold stand-ins for events that never decrypt and emit nothing.
      if (subscribed.has(event) || typeof event.on !== 'function') return;
      REPAINT_EVENTS.forEach((name) => event.on(name, repaint));
      subscribed.add(event);
    });
    // Listen first, then catch an attempt that finished between rendering and this effect.
    retry.forEach((event) => {
      if (!isFirstDecryptionPending(event)) repaint();
      else if (event.shouldAttemptDecryption()) {
        void client?.decryptEventIfNeeded(event).catch(() => undefined);
      }
    });
  });
  useEffect(
    () => () => {
      subscribedRef.current.forEach((event) =>
        REPAINT_EVENTS.forEach((name) => event.removeListener(name, repaint))
      );
      subscribedRef.current.clear();
    },
    []
  );
  return { decryptions, deferUntilDecrypted, captureRowEvents };
};
