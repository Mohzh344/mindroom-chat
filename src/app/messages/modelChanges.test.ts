// @vitest-environment jsdom
import { EventStatus, MatrixEvent } from 'matrix-js-sdk';
import { act, renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import {
  NO_MODEL_CHANGES,
  planModelChanges,
  sameModelChangePlan,
  useModelChangePlan,
} from './modelChanges';
import { getEditedEvent, getLatestMessageContent } from '../matrix/room';
import { MODEL_TIMEOUT } from '../models/modelProtocol';

const ROOM = '!room:example.org';
const ROOT = '$root';
const ROUTER = '@mindroom_router:example.org';
const PERSON = '@sam:example.org';
const SELECTION = 'io.mindroom.model_selection';
const RESULT = 'io.mindroom.model_selection_result';

const inThread = (rootId = ROOT) => ({
  'm.relates_to': { rel_type: 'm.thread', event_id: rootId },
});

const message = (
  id: string,
  content: Record<string, unknown>,
  { sender = PERSON, roomId = ROOM, type = 'm.room.message' } = {}
) => new MatrixEvent({ event_id: id, type, sender, room_id: roomId, content });

/** A typed command in the thread. */
const typed = (body: string, id = '$command', sender = PERSON) =>
  message(id, { msgtype: 'm.text', body, ...inThread() }, { sender });

/** The picker's command: the readable body with the structured operation. */
const picked = (operation: 'set' | 'reset', model?: string, id = '$command') =>
  message(id, {
    msgtype: 'm.text',
    body: `!model ${model ?? 'reset'}`,
    ...inThread(),
    [SELECTION]: {
      version: 1,
      runtime_user_id: ROUTER,
      runtime_device_id: 'DEVICE',
      operation,
      ...(model ? { model } : {}),
    },
  });

const result = (changes: Record<string, unknown> = {}) => ({
  version: 1,
  command_event_id: '$command',
  room_id: ROOM,
  thread_id: ROOT,
  runtime_user_id: ROUTER,
  runtime_device_id: 'DEVICE',
  operation: 'set',
  model: 'fast',
  status: 'applied',
  override: 'fast',
  ...changes,
});
const RESET = { operation: 'reset', model: undefined, override: null };

/** The agent's reply with `resultContent`, in the thread. */
const ack = (
  resultContent: Record<string, unknown> = result(),
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-assertion -- the types do not check without it
  { id = '$ack', sender = ROUTER, relation = inThread() as Record<string, unknown> } = {}
) =>
  message(
    id,
    {
      msgtype: 'm.text',
      body: '✅ This thread now uses fast',
      ...relation,
      [RESULT]: resultContent,
    },
    { sender }
  );

const replaceWith = (event: MatrixEvent, newContent: Record<string, unknown>) => {
  event.makeReplaced(
    new MatrixEvent({
      event_id: `${event.getId() ?? ''}-edit`,
      type: 'm.room.message',
      sender: event.getSender(),
      room_id: ROOM,
      content: {
        ...newContent,
        'm.new_content': newContent,
        'm.relates_to': { rel_type: 'm.replace', event_id: event.getId() },
      },
    })
  );
  return event;
};

const inputFor = (
  events: MatrixEvent[],
  options: {
    ignored?: ReadonlySet<string>;
    /** Rows that must stay as they are. */
    kept?: string[];
    trustedAccountIds?: ReadonlySet<string>;
    viewerId?: string;
    now?: number;
  } = {}
) => ({
  events,
  // As the timeline reads a row: the latest replacement by the event's own sender.
  getContent: (event: MatrixEvent) =>
    getLatestMessageContent(event, getEditedEvent(event.getId() ?? '', event, undefined)),
  trustedAccountIds: new Set([ROUTER]),
  ignored: new Set<string>(),
  keeps: (eventId: string) => !!options.kept?.includes(eventId),
  ...options,
});

const plan = (...args: Parameters<typeof inputFor>) => planModelChanges(inputFor(...args));

const localEcho = (event: MatrixEvent) => {
  event.setTxnId('local-txn');
  event.setStatus(EventStatus.SENDING);
  return event;
};

describe('pending model changes', () => {
  const own = { viewerId: PERSON };

  it.each([
    ['picker', () => picked('set', 'fast', '~command')],
    ['typed !model', () => typed('!model fast', '~command')],
    ['typed /model', () => typed('/model fast', '~command')],
  ] as const)('shows a single marker from %s send through acknowledgement', (_source, make) => {
    const command = localEcho(make());
    const now = Date.now() - 50;
    const initial = plan([command], { ...own, now });
    expect([...initial.byMarkerId.keys()]).toEqual(['~command']);
    expect(initial.byMarkerId.get('~command')).toMatchObject({ pending: true, model: 'fast' });
    expect(initial.hiddenEventIds.size).toBe(0);

    // The SDK reuses the local echo object and transaction ID for the server's echo.
    command.handleRemoteEcho({ ...command.event, event_id: '$command', unsigned: { age: 0 } });
    const confirmed = plan([command], own);
    expect([...confirmed.byMarkerId.keys()]).toEqual(['$command']);
    expect(confirmed.byMarkerId.get('$command')).toMatchObject({ pending: true });
    expect(confirmed.hiddenEventIds.size).toBe(0);
    expect(confirmed.nextExpiry).toBe(now + MODEL_TIMEOUT);

    const applied = plan([command, ack()], own);
    expect([...applied.byMarkerId.keys()]).toEqual(['$ack']);
    expect(applied.byMarkerId.get('$ack')?.pending).toBeUndefined();
    expect([...applied.hiddenEventIds]).toEqual(['$command']);
  });

  it('restores the raw command and reply when the runtime rejects a pick', () => {
    const command = localEcho(picked('set', 'fast'));
    expect(plan([command], own).byMarkerId.size).toBe(1);
    const rejected = ack(result({ status: 'rejected', override: undefined, error: 'Unavailable' }));
    expect(plan([command, rejected], own)).toBe(NO_MODEL_CHANGES);
    expect(
      plan(
        [
          command,
          ack(result({ status: 'rejected', override: undefined, runtime_device_id: 'OTHER' })),
        ],
        own
      ).byMarkerId.size
    ).toBe(1);
  });

  it('keeps a plain error from the router and restores the typed command it answers', () => {
    const command = localEcho(typed('!model missing'));
    const reply = (is_falling_back: boolean) =>
      message(
        '$error',
        {
          body: 'Unknown model',
          msgtype: 'm.notice',
          'm.relates_to': {
            ...inThread()['m.relates_to'],
            'm.in_reply_to': { event_id: '$command' },
            is_falling_back,
          },
        },
        { sender: ROUTER }
      );
    expect(plan([command, reply(true)], own).byMarkerId.size).toBe(1);
    expect(plan([command, reply(false)], own)).toBe(NO_MODEL_CHANGES);
  });

  it('restores the original row on transport failure or when the result times out', () => {
    const command = localEcho(typed('!model fast'));
    const now = Date.now();
    expect(plan([command], { ...own, now }).nextExpiry).toBe(now + MODEL_TIMEOUT);
    expect(plan([command], { ...own, now: now + MODEL_TIMEOUT })).toBe(NO_MODEL_CHANGES);
    command.setStatus(EventStatus.NOT_SENT);
    expect(plan([command], own)).toBe(NO_MODEL_CHANGES);
  });

  it('does not bring an expired marker back when the SDK receives the remote echo', () => {
    const command = localEcho(typed('!model fast', '~command'));
    const deadline = Date.now() - 1;
    command.localTimestamp = deadline - MODEL_TIMEOUT;
    expect(plan([command], { ...own, now: deadline - MODEL_TIMEOUT }).nextExpiry).toBe(deadline);
    expect(plan([command], { ...own, now: deadline })).toBe(NO_MODEL_CHANGES);

    command.handleRemoteEcho({ ...command.event, event_id: '$command', unsigned: { age: 0 } });
    expect(command.localTimestamp).toBeGreaterThan(deadline);
    expect(plan([command], own)).toBe(NO_MODEL_CHANGES);
  });

  it('wakes again if the expiry timer fires before the deadline', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const startedAt = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(startedAt);
    try {
      const input = inputFor([localEcho(typed('!model fast'))], own);
      const { result: rendered, unmount } = renderHook(() => useModelChangePlan(input));
      act(() => {
        clock.mockReturnValue(startedAt + MODEL_TIMEOUT - 3);
        vi.advanceTimersByTime(MODEL_TIMEOUT);
      });
      expect(rendered.current.byMarkerId.size).toBe(1);
      act(() => {
        clock.mockReturnValue(startedAt + MODEL_TIMEOUT);
        vi.advanceTimersByTime(3);
      });
      expect(rendered.current).toBe(NO_MODEL_CHANGES);
      unmount();
    } finally {
      clock.mockRestore();
      vi.useRealTimers();
    }
  });

  it('keeps an attachment named like a model command visible, even with a matching result', () => {
    const file = localEcho(
      message('$command', {
        ...inThread(),
        msgtype: 'm.file',
        body: '!model notes.pdf',
        url: 'mxc://example.org/notes',
      })
    );
    expect(plan([file], own)).toBe(NO_MODEL_CHANGES);
    expect(plan([file, ack(result({ model: 'notes.pdf', override: 'notes.pdf' }))], own)).toBe(
      NO_MODEL_CHANGES
    );
  });

  it('does not treat history or a room command as a pending thread change', () => {
    const history = typed('!model fast');
    history.setUnsigned({ transaction_id: 'previously-sent' });
    expect(plan([history, localEcho(typed('!room_model fast', '$room-command'))], own)).toBe(
      NO_MODEL_CHANGES
    );
  });
});

describe('planModelChanges', () => {
  it('pairs a trusted answering agent acknowledgement in its own name', () => {
    const sender = '@mindroom_helper:example.org';
    const made = plan(
      [typed('!model fast'), ack(result({ runtime_user_id: sender }), { sender })],
      {
        trustedAccountIds: new Set([ROUTER, sender]),
      }
    );
    expect([...made.hiddenEventIds]).toEqual(['$command']);
    expect(made.byMarkerId.get('$ack')?.runtimeUserId).toBe(sender);
  });

  it("keeps a trusted agent acknowledgement in another trusted account's name", () => {
    const sender = '@mindroom_helper:example.org';
    expect(
      plan([typed('!model fast'), ack(result(), { sender })], {
        trustedAccountIds: new Set([ROUTER, sender]),
      })
    ).toBe(NO_MODEL_CHANGES);
  });
  it('pairs a typed change with its acknowledgement and hides the command', () => {
    const command = typed('!model fast');
    const made = plan([command, ack()]);
    expect([...made.hiddenEventIds]).toEqual(['$command']);
    expect(made.byMarkerId.get('$ack')).toEqual({
      command,
      operation: 'set',
      model: 'fast',
      senderId: PERSON,
      threadId: ROOT,
      runtimeUserId: ROUTER,
      runtimeDeviceId: 'DEVICE',
    });
  });

  it.each([
    ['a slash command', '/model fast'],
    ['another case and spacing', '  !MODEL   fast '],
  ])('pairs %s', (_case, body) => {
    expect(plan([typed(body), ack()]).byMarkerId.has('$ack')).toBe(true);
  });

  it('pairs a model at a level by its whole reference', () => {
    const made = plan([
      typed('!model fast@high'),
      ack(result({ model: 'fast@high', override: 'fast@high' })),
    ]);
    expect(made.byMarkerId.get('$ack')?.model).toBe('fast@high');
  });

  it.each([
    ['reset', '!model reset'],
    ['clear', '/model Clear'],
  ])('pairs a typed %s with an applied reset', (_case, body) => {
    const made = plan([typed(body), ack(result(RESET))]);
    expect(made.byMarkerId.get('$ack')).toMatchObject({ operation: 'reset', model: undefined });
  });

  it("pairs the picker's command, whose structured operation and text both say the change", () => {
    const set = picked('set', 'fast');
    expect(plan([set, ack()]).byMarkerId.get('$ack')).toMatchObject({ operation: 'set' });
    const reset = picked('reset');
    expect(plan([reset, ack(result(RESET))]).byMarkerId.get('$ack')).toMatchObject({
      operation: 'reset',
    });
  });

  it('keeps a command addressed to another trusted runtime, even after a text-only edit', () => {
    const sender = '@mindroom_helper:example.org';
    const command = picked('set', 'fast');
    const otherAck = ack(result({ runtime_user_id: sender }), { sender });
    const options = { trustedAccountIds: new Set([ROUTER, sender]) };
    expect(plan([command, otherAck], options)).toBe(NO_MODEL_CHANGES);
    replaceWith(command, { msgtype: 'm.text', body: '!MODEL fast' });
    expect(plan([command, otherAck], options)).toBe(NO_MODEL_CHANGES);
  });

  it('keeps a command addressed to a different device of the same runtime account', () => {
    expect(plan([picked('set', 'fast'), ack(result({ runtime_device_id: 'OTHER' }))])).toBe(
      NO_MODEL_CHANGES
    );
  });

  it('pairs a model named reset when the router set it', () => {
    const made = plan([typed('!model reset'), ack(result({ model: 'reset', override: 'reset' }))]);
    expect(made.byMarkerId.get('$ack')).toMatchObject({ operation: 'set', model: 'reset' });
  });

  it.each([
    ['an ordinary message', 'which model is fast?'],
    ['a listing', '!model'],
    ['a listing by name', '!model list'],
    ['another model than the one applied', '!model slow'],
    ['a model in another case', '!model Fast'],
    ['the room model command', '!room_model fast'],
    ['a command behind other words', 'please !model fast'],
    ['a command with more lines', '!model fast\nand thanks'],
    ['a voice transcript of the command', '🎤 !model fast'],
  ])('keeps both rows when the named message is %s', (_case, body) => {
    expect(plan([typed(body), ack()])).toBe(NO_MODEL_CHANGES);
  });

  it('keeps both rows of a typed set that the router applied as a reset, and the reverse', () => {
    expect(plan([typed('!model fast'), ack(result(RESET))])).toBe(NO_MODEL_CHANGES);
    expect(plan([typed('!model reset'), ack()])).toBe(NO_MODEL_CHANGES);
  });

  it("keeps both rows when the picker's operation differs from the result", () => {
    expect(plan([picked('set', 'slow'), ack()])).toBe(NO_MODEL_CHANGES);
    expect(plan([picked('reset'), ack()])).toBe(NO_MODEL_CHANGES);
    // A structured command is never read as typed text.
    const malformed = message('$command', {
      msgtype: 'm.text',
      body: '!model fast',
      ...inThread(),
      [SELECTION]: { operation: 'set' },
    });
    expect(plan([malformed, ack()])).toBe(NO_MODEL_CHANGES);
  });

  it.each([
    ['rejected', result({ status: 'rejected', override: undefined, error: 'Unknown model' })],
    ['malformed', { status: 'applied' }],
    ['of another version', result({ version: 2 })],
    ['for another room', result({ room_id: '!other:example.org' })],
    ['for another thread', result({ thread_id: '$other' })],
    ['in the name of another runtime account', result({ runtime_user_id: '@mindroom_x:e.org' })],
    ['for a command that is not loaded', result({ command_event_id: '$elsewhere' })],
    ['for itself', result({ command_event_id: '$ack' })],
  ])('keeps both rows when the result is %s', (_case, resultContent) => {
    expect(plan([typed('!model fast'), ack(resultContent)])).toBe(NO_MODEL_CHANGES);
  });

  it('keeps both rows of a reply without a result, as an older backend answers a typed change', () => {
    const reply = message(
      '$ack',
      { msgtype: 'm.text', body: '✅ This thread now uses fast', ...inThread() },
      { sender: ROUTER }
    );
    expect(plan([typed('!model fast'), reply])).toBe(NO_MODEL_CHANGES);
  });

  it.each([
    ['another agent', '@mindroom_helper:example.org'],
    ["another installation's router", '@mindroom_router_lab1:example.org'],
    ['a person', PERSON],
  ])('keeps both rows when %s is not trusted to send the result', (_case, sender) => {
    const forged = ack(result({ runtime_user_id: sender }), { sender });
    expect(plan([typed('!model fast'), forged])).toBe(NO_MODEL_CHANGES);
  });

  it('keeps both rows when the sender is not trusted or the viewer ignores it', () => {
    const events = [typed('!model fast'), ack()];
    expect(plan(events, { trustedAccountIds: new Set() })).toBe(NO_MODEL_CHANGES);
    expect(plan(events, { ignored: new Set([ROUTER]) })).toBe(NO_MODEL_CHANGES);
  });

  it.each([
    ['outside the thread', {}],
    ['in another thread', inThread('$other')],
    ['an edit of another message', { 'm.relates_to': { rel_type: 'm.replace', event_id: '$x' } }],
  ])('keeps both rows of an acknowledgement %s', (_case, relation) => {
    expect(plan([typed('!model fast'), ack(result(), { relation })])).toBe(NO_MODEL_CHANGES);
  });

  it.each([
    ['is redacted', () => Object.assign(typed('!model fast'), { isRedacted: () => true })],
    ['comes from an ignored sender', () => typed('!model fast', '$command', '@ignored:e.org')],
    [
      'comes from an agent, which sends it for someone else',
      () => typed('!model fast', '$command', '@mindroom_helper:example.org'),
    ],
    ['is the thread root', () => message('$command', { msgtype: 'm.text', body: '!model fast' })],
    [
      'is in another thread',
      () => message('$command', { msgtype: 'm.text', body: '!model fast', ...inThread('$other') }),
    ],
    [
      'is in another room',
      () =>
        message(
          '$command',
          { msgtype: 'm.text', body: '!model fast', ...inThread() },
          { roomId: '!other:example.org' }
        ),
    ],
    [
      'is no message',
      () =>
        message(
          '$command',
          { msgtype: 'm.text', body: '!model fast', ...inThread() },
          { type: 'm.sticker' }
        ),
    ],
  ])('keeps both rows when the command %s', (_case, command) => {
    expect(plan([command(), ack()], { ignored: new Set(['@ignored:e.org']) })).toBe(
      NO_MODEL_CHANGES
    );
  });

  it('keeps both rows when a trusted agent with a custom ID sends the command', () => {
    const sender = '@helper:example.org';
    expect(
      plan([typed('!model fast', '$command', sender), ack()], {
        trustedAccountIds: new Set([ROUTER, sender]),
      })
    ).toBe(NO_MODEL_CHANGES);
  });

  it('keeps both rows of a redacted acknowledgement', () => {
    const redacted = Object.assign(ack(), { isRedacted: () => true });
    expect(plan([typed('!model fast'), redacted])).toBe(NO_MODEL_CHANGES);
  });

  it('keeps both rows once the command was edited into another message', () => {
    const edited = replaceWith(typed('!model fast'), {
      msgtype: 'm.text',
      body: 'never mind',
      ...inThread(),
    });
    expect(plan([edited, ack()])).toBe(NO_MODEL_CHANGES);
  });

  it("keeps both rows of a picker's command whose text an edit changed, though the edit keeps its operation", () => {
    const original = picked('set', 'fast');
    const edited = replaceWith(original, {
      ...original.getContent(),
      body: 'never mind',
      'm.relates_to': undefined,
    });
    // Hiding it would hide the text the person wrote over it.
    expect(plan([edited, ack()])).toBe(NO_MODEL_CHANGES);
  });

  it.each([
    ['a typed command', typed('!model fast')],
    ["the picker's command", picked('set', 'fast')],
  ])(
    'pairs %s edited into the same change: an edit carries no thread relation, the event does',
    (_case, command) => {
      // As Chat's editor sends an edit: `m.new_content` holds the text alone.
      const edited = replaceWith(command, { msgtype: 'm.text', body: '!MODEL fast' });
      expect([...plan([edited, ack()]).hiddenEventIds]).toEqual(['$command']);
    }
  );

  it('reads the thread of an edited acknowledgement from the event itself', () => {
    const edited = replaceWith(ack(), {
      msgtype: 'm.text',
      body: '✅ applied',
      [RESULT]: result(),
    });
    expect(plan([typed('!model fast'), edited]).byMarkerId.size).toBe(1);
  });

  it('reads the result from the latest version of the acknowledgement', () => {
    const rejected = result({ status: 'rejected', override: undefined });
    const now = { msgtype: 'm.text', body: '✅ applied', ...inThread() };
    expect(
      plan([typed('!model fast'), replaceWith(ack(rejected), { ...now, [RESULT]: result() })])
        .byMarkerId.size
    ).toBe(1);
    expect(plan([typed('!model fast'), replaceWith(ack(), { ...now, [RESULT]: rejected })])).toBe(
      NO_MODEL_CHANGES
    );
  });

  it('keeps both rows when an encrypted command is answered in the clear', () => {
    const command = Object.assign(typed('!model fast'), { isEncrypted: () => true });
    expect(plan([command, ack()])).toBe(NO_MODEL_CHANGES);
    const encryptedAck = Object.assign(ack(), { isEncrypted: () => true });
    expect(plan([command, encryptedAck]).byMarkerId.size).toBe(1);
  });

  it('keeps both rows when either must stay as it is: opened by the route or a jump, hidden by a plugin, the point of a fork', () => {
    const events = [typed('!model fast'), ack()];
    expect(plan(events, { kept: ['$command'] })).toBe(NO_MODEL_CHANGES);
    expect(plan(events, { kept: ['$ack'] })).toBe(NO_MODEL_CHANGES);
  });

  it('pairs a command once: a second acknowledgement of it keeps its row', () => {
    const made = plan([typed('!model fast'), ack(), ack(result(), { id: '$again' })]);
    expect([...made.byMarkerId.keys()]).toEqual(['$ack']);
    expect([...made.hiddenEventIds]).toEqual(['$command']);
  });

  it('pairs each change of a thread with its own command', () => {
    const made = plan([
      typed('!model fast', '$first'),
      ack(result({ command_event_id: '$first' }), { id: '$ack1' }),
      message('$talk', { msgtype: 'm.text', body: 'thanks', ...inThread() }),
      typed('!model reset', '$second'),
      ack(result({ ...RESET, command_event_id: '$second' }), { id: '$ack2' }),
    ]);
    expect([...made.hiddenEventIds]).toEqual(['$first', '$second']);
    expect(made.byMarkerId.get('$ack1')).toMatchObject({ operation: 'set' });
    expect(made.byMarkerId.get('$ack1')?.command.getId()).toBe('$first');
    expect(made.byMarkerId.get('$ack2')).toMatchObject({ operation: 'reset' });
    expect(made.byMarkerId.get('$ack2')?.command.getId()).toBe('$second');
  });
});

describe('sameModelChangePlan', () => {
  it('holds while the plans draw the same lines', () => {
    const command = typed('!model fast');
    const first = plan([command, ack()]);
    expect(sameModelChangePlan(first, plan([command, ack()]))).toBe(true);
    expect(sameModelChangePlan(first, NO_MODEL_CHANGES)).toBe(false);
    const other = plan([
      typed('!model fast@high'),
      ack(result({ model: 'fast@high', override: 'fast@high' })),
    ]);
    expect(sameModelChangePlan(first, other)).toBe(false);
    // Another runtime's acknowledgement names its own catalog.
    const elsewhere = plan([command, ack(result({ runtime_device_id: 'OTHER' }))]);
    expect(sameModelChangePlan(first, elsewhere)).toBe(false);
    // Another copy of the command is the one the line listens to from then on.
    expect(sameModelChangePlan(first, plan([typed('!model fast'), ack()]))).toBe(false);
  });
});
