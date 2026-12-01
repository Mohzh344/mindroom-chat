// @vitest-environment jsdom
import { EventEmitter } from 'events';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MatrixEvent, MatrixEventEvent, RoomEvent, type Room } from 'matrix-js-sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useDrawnSecretRequestIds, type InlineSecretRequestPlan } from './inlineSecretRequests';
import { useInlineSecretRequestPlan } from './useInlineSecretRequestPlan';
import { AGENT, cardEvent, replyEvent } from './test-utils/secretRequestEvents';

const ROOM = '!room:example.org';
const NONE = new Set<string>();
const getContent = (event: MatrixEvent) => event.getContent();

// eslint-disable-next-line @typescript-eslint/no-unnecessary-type-assertion -- the types do not check without it
const env = vi.hoisted(() => ({ client: undefined as unknown }));
vi.mock('../matrix/hooks/useMatrixClient', () => ({ useMatrixClient: () => env.client }));

let client: EventEmitter;
let room: Room;
let plans: InlineSecretRequestPlan[];
let snapshots: { raw: ReadonlySet<string>; hidden: ReadonlySet<string> }[];
const plan = () => plans.at(-1)!;

function Thread({ events, routeId }: { events: MatrixEvent[]; routeId?: string }) {
  const current = useInlineSecretRequestPlan({
    room,
    events,
    getContent,
    ignored: NONE,
    viewerId: '@bas:example.org',
    threadId: '$root',
    routeId,
  });
  const hidden = useDrawnSecretRequestIds(current);
  plans.push(current);
  snapshots.push({ raw: current.drawn.getIds(), hidden });
  return null;
}

let host: HTMLDivElement;
let root: Root;
const render = (events: MatrixEvent[], routeId?: string) =>
  act(() => root.render(<Thread events={events} routeId={routeId} />));

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  client = new EventEmitter();
  env.client = client;
  room = Object.assign(new EventEmitter(), { roomId: ROOM }) as unknown as Room;
  plans = [];
  snapshots = [];
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

/** `event` as the SDK has it before it decrypts, in the thread, and the decryption to come. */
const encrypted = (event: MatrixEvent) => {
  const wire = new MatrixEvent({
    event_id: event.getId(),
    type: 'm.room.encrypted',
    sender: event.getSender(),
    room_id: ROOM,
    content: {
      algorithm: 'm.megolm.v1.aes-sha2',
      ciphertext: 'x',
      'm.relates_to': { rel_type: 'm.thread', event_id: '$root' },
    },
  });
  const decrypt = () =>
    act(() => {
      Object.assign(wire, { clearEvent: { type: event.getType(), content: event.getContent() } });
      client.emit(MatrixEventEvent.Decrypted, wire);
    });
  return { wire, decrypt };
};

/** The cards the plan lets a reply draw. */
const allowed = () =>
  [...plan().byReply.values()].flatMap((calls) => [...calls.values()].map((call) => call.eventId));

describe('useInlineSecretRequestPlan', () => {
  it.each(['card', 'reply'] as const)(
    'allows the request no longer once the %s is redacted in place',
    (redacted) => {
      const events = { card: cardEvent(), reply: replyEvent() };
      render([events.reply, events.card]);
      expect(allowed()).toEqual(['$card']);

      const redaction = new MatrixEvent({ type: 'm.room.redaction', sender: AGENT, content: {} });
      act(() => {
        events[redacted].makeRedacted(redaction, room);
        room.emit(RoomEvent.Redaction, redaction, room, '$root');
      });

      expect(allowed()).toEqual([]);
    }
  );

  it.each(['redaction', 'reveal'])('unhides a detached claim before pruning on %s', (change) => {
    const card = cardEvent();
    const events = [replyEvent(), card];
    render(events);
    const { drawn } = plan();
    const drawer = {};
    act(() => {
      drawn.take('$card', drawer);
      drawn.detach('$card', drawer);
    });
    const raw = drawn.getIds();
    expect(snapshots.at(-1)?.hidden).toBe(raw);
    const before = snapshots.length;

    if (change === 'reveal') render(events, '$card');
    else {
      const redaction = new MatrixEvent({ type: 'm.room.redaction', sender: AGENT, content: {} });
      act(() => {
        card.makeRedacted(redaction, room);
        room.emit(RoomEvent.Redaction, redaction, room, '$root');
      });
    }

    expect(snapshots[before]?.raw).toBe(raw);
    expect(snapshots[before]?.hidden.size).toBe(0);
    expect(drawn.getIds().size).toBe(0);
  });

  it('allows the request once its card decrypts, whatever its reply shows by then', () => {
    const events = { card: encrypted(cardEvent()), reply: encrypted(replyEvent()) };
    render([events.reply.wire, events.card.wire]);
    expect(allowed()).toEqual([]);

    events.card.decrypt();

    expect(allowed()).toEqual(['$card']);
  });

  it('keeps the same plan while the thread changes in ways that allow the same', () => {
    const events = [replyEvent(), cardEvent()];
    render(events);
    const first = plan();

    render([...events, replyEvent('$later')]);

    expect(plans.length).toBeGreaterThan(1);
    expect(plan()).toBe(first);
  });

  it('keeps one record of the mounted lines for the timeline, through every plan', () => {
    render([replyEvent()]);
    const { drawn } = plan();

    render([replyEvent(), cardEvent()]);

    expect(allowed()).toEqual(['$card']);
    expect(plan().drawn).toBe(drawn);
  });

  it('ignores MatrixEventEvent.Replaced on ordinary streaming replies', () => {
    const reply = replyEvent();
    render([reply]);
    const rendersBefore = plans.length;

    act(() => {
      client.emit(MatrixEventEvent.Replaced, reply);
    });
    expect(plans.length).toBe(rendersBefore);
  });
});
