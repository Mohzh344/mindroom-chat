import { useLayoutEffect, useRef } from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import {
  createClient,
  FeatureSupport,
  MatrixEvent,
  MatrixEventEvent,
  Room,
  Thread,
  type MatrixClient,
} from 'matrix-js-sdk';
import { DecryptionError } from 'matrix-js-sdk/lib/common-crypto/CryptoBackend';
import { DecryptionFailureCode } from 'matrix-js-sdk/lib/crypto-api';
import { setReplacementRetentionPolicy } from 'matrix-js-sdk/lib/models/relations';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  getEditedEvent,
  getLatestMessageContent,
  getPendingEdits,
  getReleasableEdits,
} from '../../matrix/room';
import { useDecryptionRepaint, type RowEventBuckets } from './useDecryptionRepaint';

// Regression (L5-F009): a row repainted when its own event decrypted, but not when the edit the
// SDK had put on it decrypted, so a reply kept the text it had before that edit until a reload.

const ROOM = '!room:example.org';
const AGENT = '@mindroom_helper:example.org';

const encrypted = (id: string, ts: number, relatesTo?: Record<string, unknown>): MatrixEvent =>
  new MatrixEvent({
    type: 'm.room.encrypted',
    event_id: id,
    room_id: ROOM,
    sender: AGENT,
    origin_server_ts: ts,
    content: {
      algorithm: 'm.megolm.v1.aes-sha2',
      ciphertext: 'opaque',
      ...(relatesTo ? { 'm.relates_to': relatesTo } : {}),
    },
  });

const decryptsTo = (content: Record<string, unknown>) => ({
  decryptEvent: vi.fn().mockResolvedValue({ clearEvent: { type: 'm.room.message', content } }),
});

function Host({ events, onRender }: { events: MatrixEvent[]; onRender: (n: number) => void }) {
  const renderedRef = useRef<MatrixEvent[]>(events);
  onRender(useDecryptionRepaint(renderedRef).decryptions);
  return null;
}

describe('useDecryptionRepaint', () => {
  let renderer: ReactTestRenderer | undefined;

  afterEach(() => {
    act(() => renderer?.unmount());
    renderer = undefined;
  });

  it('repaints if the first attempt settles before the subscription effect', () => {
    const event = encrypted('$reply', 1);
    const client = {
      getCrypto: () => ({}) as ReturnType<MatrixClient['getCrypto']>,
      decryptEventIfNeeded: vi.fn(),
    };
    const deferred: boolean[] = [];
    function Row() {
      const renderedRef = useRef<MatrixEvent[]>([]);
      const { deferUntilDecrypted } = useDecryptionRepaint(renderedRef, client);
      deferred.push(deferUntilDecrypted(event));
      useLayoutEffect(() => {
        vi.spyOn(event, 'getType').mockReturnValue('m.room.message');
        event.emit(MatrixEventEvent.Decrypted, event);
      }, []);
      return null;
    }
    act(() => {
      renderer = create(<Row />);
    });
    expect(deferred).toEqual([true, false]);
    expect(client.decryptEventIfNeeded).not.toHaveBeenCalled();
  });

  it('retains skipped row subscriptions without retrying until rows leave the window', async () => {
    const pending = encrypted('$pending', 1);
    const reply = encrypted('$reply', 2);
    await reply.attemptDecryption(decryptsTo({ msgtype: 'm.text', body: 'Reply' }) as never);
    const edit = encrypted('$edit', 3, { rel_type: 'm.replace', event_id: '$reply' });
    reply.makeReplaced(edit);
    const client = {
      getCrypto: () => ({}) as ReturnType<MatrixClient['getCrypto']>,
      decryptEventIfNeeded: vi.fn<(event: MatrixEvent) => Promise<void>>().mockResolvedValue(undefined),
    };
    let revision = 0;
    function Rows({ draw, active }: { draw?: boolean; active: boolean }) {
      const rendered = useRef<MatrixEvent[]>([]);
      const buckets = useRef<RowEventBuckets>(new Map());
      const feature = useDecryptionRepaint(rendered, client, buckets);
      const { captureRowEvents } = feature;
      revision = feature.decryptions;
      if (draw) {
        captureRowEvents.run(1, () => feature.deferUntilDecrypted(pending));
        captureRowEvents.run(2, () => rendered.current.push(reply));
      }
      useLayoutEffect(() => captureRowEvents.prune(new Set(active ? [1, 2] : [])));
      return null;
    }
    act(() => {
      renderer = create(<Rows draw active />);
    });
    act(() => renderer?.update(<Rows active />));
    expect(client.decryptEventIfNeeded).toHaveBeenCalledExactlyOnceWith(pending);
    act(() => {
      reply.emit(MatrixEventEvent.Replaced, reply);
    });
    expect(revision).toBe(1);
    await act(async () => {
      await edit.attemptDecryption(decryptsTo({ msgtype: 'm.text', body: 'Edited' }) as never);
    });
    expect(revision).toBe(2);
    await act(async () => {
      await pending.attemptDecryption(decryptsTo({ msgtype: 'm.text', body: 'Read' }) as never);
    });
    expect(revision).toBe(3);
    act(() => renderer?.update(<Rows active={false} />));
    expect(pending.listenerCount(MatrixEventEvent.Decrypted)).toBe(0);
    expect(reply.listenerCount(MatrixEventEvent.Replaced)).toBe(0);
    expect(edit.listenerCount(MatrixEventEvent.Decrypted)).toBe(0);
  });

  it("repaints when the edit on a row's event decrypts", async () => {
    const reply = encrypted('$reply', 1);
    await reply.attemptDecryption(decryptsTo({ msgtype: 'm.text', body: 'Thinking...' }) as never);
    const edit = encrypted('$edit', 2, { rel_type: 'm.replace', event_id: '$reply' });
    reply.makeReplaced(edit);
    const renders: number[] = [];
    act(() => {
      renderer = create(<Host events={[reply]} onRender={(n) => renders.push(n)} />);
    });

    await act(async () => {
      await edit.attemptDecryption(
        decryptsTo({
          msgtype: 'm.text',
          body: '* word1',
          'm.new_content': { msgtype: 'm.text', body: 'word1' },
          'm.relates_to': { rel_type: 'm.replace', event_id: '$reply' },
        }) as never
      );
    });
    expect(renders.at(-1)).toBeGreaterThan(0);
  });
});

// An older edit that could not be decrypted can lend the shown edit its tool trace once its key
// arrives. The shown edit stays the same, so nothing replaces the row's event: the row repaints
// because it listens to that edit too.
describe('a row whose older edit could not be decrypted', () => {
  const TOOL_TRACE = 'io.mindroom.tool_trace';
  const trace = { version: 2, events: [{ tool_name: 'search' }] };
  const editContent = (id: string, metadata: Record<string, unknown> = {}) => ({
    msgtype: 'm.text',
    body: `* ${id}`,
    'm.new_content': { msgtype: 'm.text', body: id, ...metadata },
    'm.relates_to': { rel_type: 'm.replace', event_id: '$reply' },
  });
  let renderer: ReactTestRenderer | undefined;
  const support = Thread.hasServerSideSupport;

  afterEach(() => {
    act(() => renderer?.unmount());
    renderer = undefined;
    setReplacementRetentionPolicy(undefined);
    Thread.hasServerSideSupport = support;
  });

  it('repaints with the tool trace that edit lends once its key arrives', async () => {
    Thread.hasServerSideSupport = FeatureSupport.None;
    setReplacementRetentionPolicy(getReleasableEdits);
    const fetchFn = () => Promise.reject(new Error('offline'));
    const client = createClient({
      baseUrl: 'https://example.org',
      userId: '@me:example.org',
      fetchFn,
    });
    const room = new Room(ROOM, client, '@me:example.org', { timelineSupport: true });
    const reply = new MatrixEvent({
      type: 'm.room.message',
      event_id: '$reply',
      room_id: ROOM,
      sender: AGENT,
      origin_server_ts: 1,
      content: { msgtype: 'm.text', body: 'Thinking...' },
    });
    const readable = new MatrixEvent({
      type: 'm.room.message',
      event_id: '$readable',
      room_id: ROOM,
      sender: AGENT,
      origin_server_ts: 20,
      content: editContent('$readable'),
    });
    const older = encrypted('$older', 10, { rel_type: 'm.replace', event_id: '$reply' });
    let keyed = false;
    const crypto = {
      decryptEvent: vi.fn(async () => {
        if (!keyed) {
          throw new DecryptionError(
            DecryptionFailureCode.MEGOLM_UNKNOWN_INBOUND_SESSION_ID,
            'no key'
          );
        }
        return {
          clearEvent: {
            type: 'm.room.message',
            content: editContent('$older', { [TOOL_TRACE]: trace }),
          },
        };
      }),
    };
    await older.attemptDecryption(crypto as never);
    await room.addLiveEvents([reply, readable, older], { addToState: false });
    const timelineSet = room.getUnfilteredTimelineSet();

    const traces: unknown[] = [];
    // What a message row does (useTimelineMessageFeature): listen to the events it showed.
    function Row() {
      const renderedRef = useRef<MatrixEvent[]>([]);
      renderedRef.current = [];
      useDecryptionRepaint(renderedRef);
      renderedRef.current.push(...getPendingEdits('$reply', reply, timelineSet), reply);
      const content = getLatestMessageContent(reply, getEditedEvent('$reply', reply, timelineSet));
      traces.push(content[TOOL_TRACE]);
      return null;
    }
    const listeners = older.listenerCount(MatrixEventEvent.Decrypted);
    act(() => {
      renderer = create(<Row />);
    });
    expect(older.listenerCount(MatrixEventEvent.Decrypted)).toBe(listeners + 1);
    expect(traces.at(-1)).toBeUndefined();

    await act(async () => {
      keyed = true;
      await older.attemptDecryption(crypto as never, { isRetry: true });
    });

    expect(traces.at(-1)).toEqual(trace);
  });
});
