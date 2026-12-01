import type { MatrixClient } from 'matrix-js-sdk';
import {
  applyLiveDelta,
  compareLiveOrder,
  type LiveDelta,
  type LiveDocs,
  type LiveFrame,
  type LiveOrder,
  type LivePendingMidTurnState,
} from '../../matrix/protocol/liveFrame';

/** A live entry counts for this long after the last frame that changed it. */
export const LIVE_REPLY_FRESHNESS_MS = 12_000;
/** The longest live text document, in UTF-16 code units. */
export const LIVE_DOCUMENT_CAP = 1_000_000;

export type StreamEntry<Doc> = LiveOrder & {
  sender: string;
  docs: Doc;
  lastFrameAt: number;
  /** A frame did not apply; the documents stay at their last valid state until a snapshot. */
  stale: boolean;
};

export type LiveReplyEntry = StreamEntry<LiveDocs>;

const entryKey = (roomId: string, replyId: string): string => `${roomId}\0${replyId}`;

type Listeners = Map<string, Set<() => void>>;

const subscribeKey = (map: Listeners, key: string, listener: () => void): (() => void) => {
  const listeners = map.get(key) ?? new Set();
  listeners.add(listener);
  map.set(key, listeners);
  return () => {
    listeners.delete(listener);
    if (!listeners.size && map.get(key) === listeners) map.delete(key);
  };
};

const emit = (map: Listeners, key: string): void => map.get(key)?.forEach((listener) => listener());

const fitsCap = ({ md, reasoning, activity }: LiveDocs): boolean =>
  md.length <= LIVE_DOCUMENT_CAP &&
  reasoning.length <= LIVE_DOCUMENT_CAP &&
  activity.length <= LIVE_DOCUMENT_CAP;

/**
 * Generic live-stream transition: applies a snapshot or contiguous delta, or marks `entry` stale
 * on a gap or failed apply; returns undefined when the frame changes nothing.
 */
export const nextStreamEntry = <Doc, Delta>(
  entry: StreamEntry<Doc> | undefined,
  sender: string,
  frame: LiveOrder & ({ snapshot: Doc } | { delta: Delta }),
  receivedAt: number,
  applyDelta: (docs: Doc, delta: Delta) => Doc | null,
  fits: (docs: Doc) => boolean = () => true
): StreamEntry<Doc> | undefined => {
  if (entry && (entry.sender !== sender || compareLiveOrder(frame, entry) <= 0)) return undefined;
  const fresh = (docs: Doc): StreamEntry<Doc> => ({
    sender,
    sid: frame.sid,
    seq: frame.seq,
    docs,
    lastFrameAt: receivedAt,
    stale: false,
  });
  const markStale = () => (entry && !entry.stale ? { ...entry, stale: true } : undefined);
  if ('snapshot' in frame) return fits(frame.snapshot) ? fresh(frame.snapshot) : markStale();
  if (!entry) return undefined;
  if (entry.stale || frame.sid !== entry.sid || frame.seq !== entry.seq + 1) return markStale();
  const docs = applyDelta(entry.docs, frame.delta);
  return docs && fits(docs) ? fresh(docs) : markStale();
};

/**
 * The entry after a frame: a new entry when the frame applies, a stale copy of `entry` when it
 * does not, or undefined when the frame changes nothing. Sub-agent runs follow it too.
 */
export const nextLiveEntry = (
  entry: LiveReplyEntry | undefined,
  sender: string,
  frame: LiveOrder & ({ snapshot: LiveDocs } | { delta: LiveDelta }),
  receivedAt: number
): LiveReplyEntry | undefined =>
  nextStreamEntry(entry, sender, frame, receivedAt, applyLiveDelta, fitsCap);

/** Live state of the replies one Matrix client streams, keyed by room and reply event. */
export class LiveReplyStore {
  private readonly entries = new Map<string, LiveReplyEntry>();

  private readonly expiries = new Map<string, ReturnType<typeof setTimeout>>();

  private readonly listeners: Listeners = new Map();

  private readonly pendingMidTurn = new Map<string, LivePendingMidTurnState>();

  private readonly pendingListeners: Listeners = new Map();

  private readonly roomFrames = new Map<string, number>();

  public ingest(roomId: string, sender: string, frame: LiveFrame, receivedAt: number): void {
    const key = entryKey(roomId, frame.reply);
    const entry = this.entries.get(key);
    const next = nextLiveEntry(entry, sender, frame, receivedAt);
    if (!next) return;
    this.entries.set(key, next);
    if (!next.stale) this.roomFrames.set(roomId, this.frameCount(roomId) + 1);
    if (next.lastFrameAt !== entry?.lastFrameAt) {
      clearTimeout(this.expiries.get(key));
      this.expiries.set(
        key,
        setTimeout(() => this.drop(roomId, frame.reply), LIVE_REPLY_FRESHNESS_MS)
      );
    }
    this.updatePendingMidTurn(roomId, entry?.docs.pending_mid_turn, next.docs.pending_mid_turn);
    this.notify(key);
  }

  /** How many frames have applied in the room, so a reader can tell whether one applied since. */
  public frameCount(roomId: string): number {
    return this.roomFrames.get(roomId) ?? 0;
  }

  public get(roomId: string, replyId: string): LiveReplyEntry | undefined {
    return this.entries.get(entryKey(roomId, replyId));
  }

  public drop(roomId: string, replyId: string): void {
    const key = entryKey(roomId, replyId);
    clearTimeout(this.expiries.get(key));
    this.expiries.delete(key);
    const entry = this.entries.get(key);
    if (!entry) return;
    this.entries.delete(key);
    this.updatePendingMidTurn(roomId, entry.docs.pending_mid_turn, undefined);
    this.notify(key);
  }

  public subscribe(roomId: string, replyId: string, listener: () => void): () => void {
    return subscribeKey(this.listeners, entryKey(roomId, replyId), listener);
  }

  public getPendingMidTurn(roomId: string, eventId: string): LivePendingMidTurnState | undefined {
    return this.pendingMidTurn.get(entryKey(roomId, eventId));
  }

  public subscribePendingMidTurn(
    roomId: string,
    eventId: string,
    listener: () => void
  ): () => void {
    return subscribeKey(this.pendingListeners, entryKey(roomId, eventId), listener);
  }

  /** Calls `listener` on each change of any of the room's replies. Returns the unsubscribe. */
  public subscribeRoom(roomId: string, listener: () => void): () => void {
    // The room's own key: no reply has an empty ID.
    return this.subscribe(roomId, '', listener);
  }

  public clear(): void {
    const keys = [...this.entries.keys()];
    const pendingKeys = [...this.pendingMidTurn.keys()];
    this.expiries.forEach((expiry) => clearTimeout(expiry));
    this.expiries.clear();
    this.entries.clear();
    this.pendingMidTurn.clear();
    pendingKeys.forEach((key) => emit(this.pendingListeners, key));
    keys.forEach((key) => this.notify(key));
  }

  private updatePendingMidTurn(
    roomId: string,
    before: LiveDocs['pending_mid_turn'],
    after: LiveDocs['pending_mid_turn']
  ): void {
    if (before === after) return;
    const affected = new Set([...(before ?? []), ...(after ?? [])].map(({ event_id }) => event_id));
    if (!affected.size) return;
    // Recompute only affected messages, not on prose deltas.
    const prefix = entryKey(roomId, '');
    const next = new Map<string, LivePendingMidTurnState>();
    for (const [key, { docs }] of this.entries) {
      if (!key.startsWith(prefix)) continue;
      for (const { event_id, state } of docs.pending_mid_turn ?? []) {
        if (!affected.has(event_id)) continue;
        const winner = next.get(event_id);
        if (!winner || (winner === 'queued' && state === 'steering')) next.set(event_id, state);
      }
    }
    const changed: string[] = [];
    for (const eventId of affected) {
      const key = entryKey(roomId, eventId);
      const previous = this.pendingMidTurn.get(key);
      const current = next.get(eventId);
      if (previous === current) continue;
      if (current) this.pendingMidTurn.set(key, current);
      else this.pendingMidTurn.delete(key);
      changed.push(key);
    }
    changed.forEach((key) => emit(this.pendingListeners, key));
  }

  private notify(key: string): void {
    emit(this.listeners, key);
    emit(this.listeners, key.slice(0, key.indexOf('\0') + 1));
  }
}

const stores = new WeakMap<MatrixClient, LiveReplyStore>();

export const getLiveReplyStore = (mx: MatrixClient): LiveReplyStore => {
  let store = stores.get(mx);
  if (!store) {
    store = new LiveReplyStore();
    stores.set(mx, store);
  }
  return store;
};
