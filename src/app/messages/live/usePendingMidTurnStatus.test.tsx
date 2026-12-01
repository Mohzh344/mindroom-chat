// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import {
  ClientEvent,
  createClient,
  EventStatus,
  EventType,
  MatrixEvent,
  MatrixEventEvent,
  RelationType,
  Room,
  RoomEvent,
} from 'matrix-js-sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { keepSyncedEdits } from '../../matrix/client/syncedEdits';
import type { LivePendingMidTurnState } from '../../matrix/protocol/liveFrame';
import { MidTurnLiveChip } from '../agent-run/MidTurnLiveChip';
import { bindLiveReplyFrames } from './bindLiveReplyFrames';
import { getLiveReplyStore } from './liveReplyStore';

const USER = '@reader:example.org';
const AGENT = '@mindroom_helper:example.org';
const ROOM = '!room:example.org';
const SID = '1761858000123-0a1b2c3d';
const WAITING = '$waiting';
let cleanup: (() => void) | undefined;
afterEach(() => cleanup?.());

const setup = () => {
  const mx = createClient({ baseUrl: 'https://example.org', userId: USER });
  const room = new Room(ROOM, mx, USER);
  mx.store.storeRoom(room);
  mx.reEmitter.reEmit(room, [RoomEvent.Timeline]);
  const stopEdits = keepSyncedEdits(mx);
  const stopFrames = bindLiveReplyFrames(mx);
  const store = getLiveReplyStore(mx);
  const container = document.createElement('div');
  const root = createRoot(container);
  const rowRendered = vi.fn();

  function Row({ eventId }: { eventId: string }) {
    rowRendered(eventId);
    return <MidTurnLiveChip mx={mx} roomId={ROOM} eventId={eventId} />;
  }
  act(() =>
    root.render(
      <>
        <Row eventId={WAITING} />
        <Row eventId="$ordinary" />
      </>
    )
  );
  cleanup = () => {
    act(() => root.unmount());
    stopFrames();
    stopEdits();
  };
  const emit = (
    type: string,
    content: Record<string, unknown>,
    sender = AGENT,
    ts = Date.now()
  ) => {
    mx.emit(
      ClientEvent.Event,
      new MatrixEvent({ type, content, sender, room_id: ROOM, origin_server_ts: ts })
    );
  };
  const send = (state: LivePendingMidTurnState, reply = '$reply', seq = 0) =>
    act(async () => {
      emit('io.mindroom.live', {
        v: 1,
        reply,
        sid: SID,
        seq,
        snapshot: {
          md: '',
          reasoning: '',
          tools: [],
          status: 'streaming',
          activity: '',
          pending_mid_turn: [{ event_id: WAITING, state }],
        },
      });
    });
  const finish = (replyId: string, sender = AGENT, ts?: number) =>
    act(() => {
      emit(
        'm.room.message',
        {
          'm.relates_to': { rel_type: RelationType.Replace, event_id: replyId },
          'm.new_content': {
            msgtype: 'm.text',
            body: 'Done.',
            'io.mindroom.stream_status': 'completed',
          },
        },
        sender,
        ts
      );
    });
  return {
    mx,
    room,
    store,
    rowRendered,
    send,
    finish,
    region: () => container.querySelector('[aria-live="polite"]'),
  };
};

describe('MidTurnLiveChip from live frames', () => {
  it('fills the existing polite region and clears it on completion of an unloaded reply', async () => {
    const { room, store, rowRendered, send, finish, region } = setup();
    const idle = region();
    expect(idle?.hasAttribute('role')).toBe(false);
    expect(idle?.getAttribute('aria-live')).toBe('polite');
    expect(idle?.getAttribute('aria-atomic')).toBe('true');
    expect(idle?.textContent).toBe('');
    expect(idle?.hasAttribute('data-mid-turn-status')).toBe(false);
    rowRendered.mockClear();

    await send('queued');
    expect(region()).toBe(idle);
    expect(region()?.textContent).toBe('Queued · waiting for reply');
    await send('steering', '$reply', 1);
    expect(region()).toBe(idle);
    expect(region()?.textContent).toBe('Steering after current step…');
    expect(rowRendered).not.toHaveBeenCalled();

    expect(room.findEventById('$reply')).toBeUndefined();
    finish('$reply', USER, 2);
    expect(region()?.getAttribute('data-mid-turn-status')).toBe('steering');
    finish('$reply', AGENT, 1);
    expect(store.getPendingMidTurn(ROOM, WAITING)).toBeUndefined();
    expect(region()).toBe(idle);
    expect(region()?.textContent).toBe('');
    await send('steering', '$reply', 2);
    expect(region()?.textContent).toBe('');
  });

  it('falls back immediately to the other active reply when the steering reply finishes', async () => {
    const { send, finish, region } = setup();
    await send('steering', '$a');
    await send('queued', '$b');
    expect(region()?.getAttribute('data-mid-turn-status')).toBe('steering');
    finish('$a');
    expect(region()?.getAttribute('data-mid-turn-status')).toBe('queued');
  });

  it('falls back when history applies a bundled finish without a synced edit', async () => {
    const { mx, room, store, send, region } = setup();
    await send('steering', '$a');
    await send('queued', '$b');
    const onReplaced = vi.fn();
    mx.on(MatrixEventEvent.Replaced, onReplaced);
    const reply = mx.getEventMapper()({
      event_id: '$a',
      type: 'm.room.message',
      room_id: ROOM,
      sender: AGENT,
      content: { 'io.mindroom.stream_status': 'streaming' },
      unsigned: {
        'm.relations': {
          'm.replace': {
            event_id: '$finish',
            type: 'm.room.message',
            room_id: ROOM,
            sender: AGENT,
            content: {
              'm.relates_to': { rel_type: RelationType.Replace, event_id: '$a' },
              'm.new_content': { 'io.mindroom.stream_status': 'completed' },
            },
          },
        },
      },
    });
    expect(reply.replacingEvent()?.getId()).toBe('$finish');
    expect(onReplaced).not.toHaveBeenCalled();
    expect(region()?.getAttribute('data-mid-turn-status')).toBe('steering');
    act(() => room.getUnfilteredTimelineSet().addLiveEvent(reply, { addToState: false }));
    expect(region()?.getAttribute('data-mid-turn-status')).toBe('queued');
    expect(store.get(ROOM, '$a')).toBeUndefined();
    await send('steering', '$a', 1);
    expect(region()?.getAttribute('data-mid-turn-status')).toBe('queued');
  });

  it('clears a live chip only for a real, confirmed redaction', async () => {
    const { mx, store, send, region } = setup();
    await send('queued');
    expect(region()?.getAttribute('data-mid-turn-status')).toBe('queued');
    const spoof = mx.getEventMapper({ decrypt: false })({
      type: EventType.RoomMessageEncrypted,
      event_id: '$spoof',
      room_id: ROOM,
      sender: USER,
      content: { algorithm: 'm.megolm.v1.aes-sha2', ciphertext: 'opaque', redacts: '$reply' },
    });
    type Crypto = Parameters<MatrixEvent['attemptDecryption']>[0];
    const decryptEvent: Crypto['decryptEvent'] = async () => ({
      clearEvent: { type: EventType.RoomRedaction, content: { redacts: '$reply' } },
    });
    await act(() => spoof.attemptDecryption({ decryptEvent } as Crypto));
    expect(spoof.isRedaction()).toBe(true);
    // A sync event can be decoded before it reaches the wire-type guard.
    act(() => {
      mx.emit(ClientEvent.Event, spoof);
    });
    expect(region()?.getAttribute('data-mid-turn-status')).toBe('queued');
    await send('steering', '$reply', 1);
    expect(region()?.getAttribute('data-mid-turn-status')).toBe('steering');

    const redaction = new MatrixEvent({
      type: EventType.RoomRedaction,
      room_id: ROOM,
      sender: AGENT,
      content: { redacts: '$reply' },
    });
    redaction.setStatus(EventStatus.SENDING);
    act(() => {
      mx.emit(ClientEvent.Event, redaction);
    });
    expect(region()?.getAttribute('data-mid-turn-status')).toBe('steering');
    redaction.setStatus(null);
    act(() => {
      mx.emit(ClientEvent.Event, redaction);
    });
    expect(store.get(ROOM, '$reply')).toBeUndefined();
    expect(region()?.hasAttribute('data-mid-turn-status')).toBe(false);
  });
});
