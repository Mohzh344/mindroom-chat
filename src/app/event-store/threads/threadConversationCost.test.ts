import { MatrixEvent, RelationType } from 'matrix-js-sdk';
import { describe, expect, it } from 'vitest';
import { summarizeThreadConversationCost } from './threadConversationCost';

const AGENT = '@mindroom_code:example.org';
const PERSON = '@alice:example.org';

const message = (id: string, sender: string, usd?: string, extra: Record<string, unknown> = {}) =>
  new MatrixEvent({
    type: 'm.room.message',
    event_id: id,
    room_id: '!room:example.org',
    sender,
    content: {
      msgtype: 'm.text',
      body: id,
      ...(usd === undefined
        ? {}
        : { 'io.mindroom.ai_run': { version: 1, status: 'completed', cost: { usd } } }),
      ...extra,
    },
  });

const edit = (id: string, targetId: string, usd: string) =>
  new MatrixEvent({
    type: 'm.room.message',
    event_id: id,
    room_id: '!room:example.org',
    sender: AGENT,
    content: {
      msgtype: 'm.text',
      body: '* edited',
      'm.new_content': {
        msgtype: 'm.text',
        body: 'edited',
        'io.mindroom.ai_run': { version: 1, status: 'completed', cost: { usd } },
      },
      'm.relates_to': { rel_type: 'm.replace', event_id: targetId },
    },
  });

const isTrustedSender = (userId: string) => userId === AGENT;

describe('summarizeThreadConversationCost', () => {
  it('sums priced agent replies in order', () => {
    const cost = summarizeThreadConversationCost(
      [message('$root', PERSON), message('$r1', AGENT, '0.01'), message('$r2', AGENT, '0.02')],
      { historyComplete: true, isTrustedSender }
    );

    expect(cost?.byEventId.get('$r1')).toEqual({ usd: 0.01, replyCount: 1, hasUnknownCost: false });
    expect(cost?.byEventId.get('$r2')?.usd).toBeCloseTo(0.03);
    expect(cost?.byEventId.get('$r2')?.replyCount).toBe(2);
    expect(cost?.replies).toEqual([
      { eventId: '$r1', usd: 0.01 },
      { eventId: '$r2', usd: 0.02 },
    ]);
  });

  it("uses the latest edit's cost", () => {
    const original = message('$r1', AGENT);
    const latest = edit('$e1', '$r1', '0.5');
    const cost = summarizeThreadConversationCost([original, latest], {
      getEdits: () => [latest],
      historyComplete: true,
      isTrustedSender,
    });

    expect(cost?.byEventId.get('$r1')).toEqual({ usd: 0.5, replyCount: 1, hasUnknownCost: false });
    expect(cost?.byEventId.has('$e1')).toBe(false);
  });

  it('treats the ciphertext bundle of an already readable latest edit as known spend', () => {
    const encrypted = (clear: MatrixEvent, ts: number) => {
      const ciphertext = new MatrixEvent({
        ...clear.event,
        type: 'm.room.encrypted',
        origin_server_ts: ts,
        content: { 'm.relates_to': clear.getRelation() ?? undefined, ciphertext: 'opaque' },
      });
      ciphertext['setClearData']({
        clearEvent: { type: clear.getType(), content: clear.getContent() },
      });
      return ciphertext;
    };
    const target = encrypted(message('$r1', AGENT), 1);
    const progress = encrypted(edit('$progress', '$r1', '1'), 2);
    const finish = encrypted(edit('$finish', '$r1', '2'), 3);
    target.setUnsigned({ 'm.relations': { 'm.replace': finish.event } });
    const bundle = new MatrixEvent(finish.event);

    const cost = summarizeThreadConversationCost([target], {
      historyComplete: true,
      isTrustedSender,
      getEdits: () => [progress, finish, bundle],
    });
    expect(cost?.complete).toBe(true);
    expect(cost?.byEventId.get('$r1')).toEqual({ usd: 2, replyCount: 1, hasUnknownCost: false });
  });

  it.each([true, false])(
    'keeps explicit final spend and usage exact unless an unreadable edit is newer (%s)',
    (newer) => {
      const original = message('$r1', AGENT);
      const reply = new MatrixEvent({ ...original.event, type: 'm.room.encrypted', content: {} });
      reply['setClearData']({
        clearEvent: { type: original.getType(), content: original.getContent() },
      });
      const finish = new MatrixEvent({
        ...edit('$finish', '$r1', '2').event,
        origin_server_ts: 2,
        content: {
          'm.relates_to': { rel_type: RelationType.Replace, event_id: '$r1' },
          'm.new_content': message('$r1', AGENT, undefined, {
            'io.mindroom.ai_run': {
              version: 1,
              cost: { usd: 2 },
              usage: { input_tokens: 100, output_tokens: 50 },
            },
          }).getContent(),
        },
      });
      reply.makeReplaced(finish);
      const opaque = new MatrixEvent({
        ...finish.event,
        event_id: '$opaque',
        origin_server_ts: newer ? 3 : 1,
        type: 'm.room.encrypted',
        content: { 'm.relates_to': finish.getRelation() ?? undefined },
      });
      const cost = summarizeThreadConversationCost([reply], {
        historyComplete: true,
        isTrustedSender,
        getEdits: () => [opaque, finish],
      });
      if (newer) {
        expect(cost?.byEventId.get('$r1')).toEqual({ usd: 0, replyCount: 0, hasUnknownCost: true });
        expect(cost?.replies).toEqual([]);
        return;
      }
      expect(cost?.complete).toBe(true);
      expect(cost?.byEventId.get('$r1')).toMatchObject({ usd: 2, hasUnknownCost: false });
      expect(cost?.tokensByEventId.get('$r1')).toMatchObject({
        counts: { input: 100, output: 50 },
        hasUnknownUsage: false,
      });
    }
  );

  it('excludes a superseded reply from the floor until its replacement decrypts', () => {
    const priced = (id: string, usd: number, output: number) =>
      message(id, AGENT, undefined, {
        'io.mindroom.ai_run': { version: 1, cost: { usd }, usage: { output_tokens: output } },
      });
    const original = priced('$r1', 1, 100);
    const later = priced('$r2', 2, 50);
    const clear = edit('$e1', '$r1', '0.10');
    const replacement = new MatrixEvent({
      ...clear.event,
      type: 'm.room.encrypted',
      content: { 'm.relates_to': clear.getRelation() ?? undefined },
    });
    const summarize = (events: MatrixEvent[]) =>
      summarizeThreadConversationCost(events, {
        historyComplete: true,
        isTrustedSender,
        getEdits: (event) => (event === original ? [replacement] : []),
      });

    const floor = summarize([original, later]);
    expect(floor?.complete).toBe(false);
    expect(floor?.replies).toEqual([{ eventId: '$r2', usd: 2 }]);
    expect(floor?.byEventId.get('$r2')).toEqual({ usd: 2, replyCount: 1, hasUnknownCost: true });
    expect(floor?.tokensByEventId.get('$r2')).toEqual({
      counts: { output: 50 },
      replyCount: 1,
      hasUnknownUsage: true,
    });

    const carry = summarize([priced('$prior', 0.5, 20), original, later]);
    expect(carry?.byEventId.get('$r1')).toEqual({ usd: 0.5, replyCount: 1, hasUnknownCost: true });
    expect(carry?.tokensByEventId.get('$r1')).toEqual({
      counts: { output: 20 },
      replyCount: 1,
      hasUnknownUsage: true,
    });

    replacement['setClearData']({
      clearEvent: {
        type: clear.getType(),
        content: { ...clear.getContent(), 'm.new_content': priced('$r1', 0.1, 5).getContent() },
      },
    });
    const exact = summarize([original, later]);
    expect(exact?.complete).toBe(true);
    expect(exact?.byEventId.get('$r2')).toEqual({ usd: 2.1, replyCount: 2, hasUnknownCost: false });
    expect(exact?.tokensByEventId.get('$r2')).toEqual({
      counts: { output: 55 },
      replyCount: 2,
      hasUnknownUsage: false,
    });
  });

  it('excludes borrowed spend and usage while an intervening edit is unreadable', () => {
    const priced = (id: string, usd: number, input: number) =>
      message(id, AGENT, undefined, {
        'io.mindroom.ai_run': { version: 1, cost: { usd }, usage: { input_tokens: input } },
      }).getContent();
    const revision = (id: string, ts: number, newContent: Record<string, unknown>) =>
      new MatrixEvent({
        ...edit(id, '$r1', '0').event,
        origin_server_ts: ts,
        content: {
          'm.relates_to': { rel_type: RelationType.Replace, event_id: '$r1' },
          'm.new_content': newContent,
        },
      });
    const donor = revision('$e1', 1, priced('$r1', 5, 500));
    const clear = revision('$e2', 2, priced('$r1', 1, 100));
    const pending = new MatrixEvent({
      ...clear.event,
      type: 'm.room.encrypted',
      content: { 'm.relates_to': clear.getRelation() ?? undefined },
    });
    const correction = revision('$e3', 3, { msgtype: 'm.text', body: 'Corrected' });
    const original = message('$r1', AGENT);
    const later = message('$r2', AGENT, undefined, priced('$r2', 2, 200));
    const summarize = () =>
      summarizeThreadConversationCost([original, later], {
        historyComplete: true,
        isTrustedSender,
        getEdits: (event) => (event === original ? [donor, pending, correction] : []),
      });
    const floor = summarize();
    expect(floor?.complete).toBe(false);
    expect(floor?.byEventId.get('$r2')).toMatchObject({ usd: 2, hasUnknownCost: true });
    expect(floor?.tokensByEventId.get('$r2')).toMatchObject({
      counts: { input: 200 },
      hasUnknownUsage: true,
    });

    pending['setClearData']({ clearEvent: { type: clear.getType(), content: clear.getContent() } });
    const exact = summarize();
    expect(exact?.complete).toBe(true);
    expect(exact?.byEventId.get('$r2')).toMatchObject({ usd: 3, hasUnknownCost: false });
    expect(exact?.tokensByEventId.get('$r2')).toMatchObject({
      counts: { input: 300 },
      hasUnknownUsage: false,
    });
  });

  it('counts a readable final edit exactly even without the original placeholder’s key', () => {
    const reply = new MatrixEvent({
      ...message('$encrypted', AGENT).event,
      type: 'm.room.encrypted',
      content: {},
    });
    const priced = (usd: number) =>
      message('$clear', AGENT, undefined, {
        'io.mindroom.ai_run': {
          version: 1,
          cost: { usd },
          usage: { input_tokens: 100, output_tokens: 50 },
        },
      }).getContent();
    const final = new MatrixEvent({
      ...edit('$final', '$encrypted', '2').event,
      content: { 'm.new_content': priced(2) },
    });
    const later = message('$later', AGENT, undefined, priced(1));
    const cost = summarizeThreadConversationCost([reply, later], {
      getEdits: (event) => (event === reply ? [final] : []),
      historyComplete: true,
      isTrustedSender,
    });
    expect(cost?.historyComplete).toBe(true);
    expect(cost?.complete).toBe(true);
    expect(cost?.byEventId.get('$later')).toMatchObject({ usd: 3, hasUnknownCost: false });
    expect(cost?.tokensByEventId.get('$later')).toMatchObject({
      counts: { input: 200, output: 100 },
      hasUnknownUsage: false,
    });
  });

  it.each([true, false])(
    'keeps a text-only replacement exact before and after its original decrypts (unpriced edit donor: %s)',
    (withDonor) => {
      const original = message('$placeholder', AGENT, '5');
      const placeholder = new MatrixEvent({
        ...original.event,
        type: 'm.room.encrypted',
        content: {},
      });
      const finish = new MatrixEvent({
        ...edit('$finish', '$placeholder', '0').event,
        origin_server_ts: 2,
        content: {
          'm.relates_to': { rel_type: RelationType.Replace, event_id: '$placeholder' },
          'm.new_content': {
            msgtype: 'm.text',
            body: 'Done',
            'io.mindroom.ai_run': { version: 1, status: 'completed', model: 'unpriced' },
          },
        },
      });
      const correction = new MatrixEvent({
        ...finish.event,
        event_id: '$correction',
        origin_server_ts: 3,
        content: {
          ...finish.event.content,
          'm.new_content': { msgtype: 'm.text', body: 'Corrected' },
        },
      });
      const later = message('$later', AGENT, undefined, {
        'io.mindroom.ai_run': { version: 1, cost: { usd: 2 }, usage: { input_tokens: 10 } },
      });
      const summarize = () =>
        summarizeThreadConversationCost([placeholder, later], {
          historyComplete: true,
          isTrustedSender,
          getEdits: (row) =>
            row === placeholder ? (withDonor ? [finish, correction] : [correction]) : [],
        });
      const unreadable = summarize();
      expect(unreadable?.complete).toBe(true);
      expect(unreadable?.byEventId.get('$later')).toEqual({
        usd: 2,
        replyCount: 1,
        hasUnknownCost: false,
      });
      expect(unreadable?.tokensByEventId.get('$later')?.hasUnknownUsage).toBe(false);
      placeholder['setClearData']({
        clearEvent: { type: original.getType(), content: original.getContent() },
      });
      expect(summarize()).toEqual(unreadable);
    }
  );

  it('ignores costs from non-agent senders', () => {
    const cost = summarizeThreadConversationCost(
      [message('$r1', AGENT, '0.01'), message('$fake', PERSON, '100')],
      { historyComplete: true, isTrustedSender }
    );

    expect(cost?.replies).toEqual([{ eventId: '$r1', usd: 0.01 }]);
    expect(cost?.byEventId.has('$fake')).toBe(false);
  });

  it('ignores costs from ignored senders', () => {
    const cost = summarizeThreadConversationCost([message('$r1', AGENT, '0.01')], {
      historyComplete: true,
      isTrustedSender,
      ignoredUserIds: new Set([AGENT]),
    });

    expect(cost).toBeUndefined();
  });

  it("counts the subagents' cost on the reply that received their results", () => {
    const run = (cost: Record<string, string>) => ({
      'io.mindroom.ai_run': { version: 1, status: 'completed', cost },
    });
    const cost = summarizeThreadConversationCost(
      [
        message('$r1', AGENT, undefined, run({ usd: '0.01', subagents_usd: '0.25' })),
        message('$r2', AGENT, undefined, run({ subagents_usd: '0.5' })),
      ],
      { historyComplete: true, isTrustedSender }
    );

    expect(cost?.replies).toEqual([
      { eventId: '$r1', usd: 0.26 },
      { eventId: '$r2', usd: 0.5 },
    ]);
    expect(cost?.byEventId.get('$r1')).toEqual({ usd: 0.26, replyCount: 1, hasUnknownCost: false });
    expect(cost?.byEventId.get('$r2')).toEqual({ usd: 0.76, replyCount: 2, hasUnknownCost: false });
  });

  it.each(['cancelled', 'error', 'interrupted'])(
    "is a lower bound when a reply ended %s with only its subagents' cost",
    (status) => {
      const cost = summarizeThreadConversationCost(
        [
          message('$r1', AGENT, '0.01'),
          message('$r2', AGENT, undefined, {
            'io.mindroom.ai_run': { version: 1, status, cost: { subagents_usd: '0.5' } },
          }),
        ],
        { historyComplete: true, isTrustedSender }
      );

      expect(cost?.complete).toBe(false);
      expect(cost?.byEventId.get('$r2')).toEqual({
        usd: 0.51,
        replyCount: 2,
        hasUnknownCost: true,
      });
    }
  );

  it.each([
    ['cancelled', undefined, false, true],
    ['error', true, true, true],
    ['error', false, false, false],
  ] as const)(
    'keeps earlier totals exact when a later %s has cost_unknown=%s',
    (status, costUnknown, priced, unknown) => {
      const cost = summarizeThreadConversationCost(
        [
          message('$r1', AGENT, '0.01'),
          message('$ended', AGENT, undefined, {
            'io.mindroom.ai_run': {
              version: 1,
              status,
              cost_unknown: costUnknown,
              ...(priced ? { cost: { usd: '0.02' } } : {}),
            },
          }),
          message('$r3', AGENT, undefined, {
            'io.mindroom.ai_run': {
              version: 1,
              status: 'completed',
              cost: { usd: '0.03' },
              usage: { output_tokens: 50 },
            },
          }),
        ],
        { historyComplete: true, isTrustedSender }
      );
      expect(cost?.historyComplete).toBe(true);
      expect(cost?.byEventId.get('$r1')?.hasUnknownCost).toBe(false);
      expect(cost?.byEventId.get('$r3')?.hasUnknownCost).toBe(unknown);
      expect(cost?.tokensByEventId.get('$r3')?.hasUnknownUsage).toBe(true);
      expect(cost?.complete).toBe(!unknown);
    }
  );

  it('counts unreadable agent spend as unknown independently of missing fork history', () => {
    const encrypted = new MatrixEvent({
      type: 'm.room.encrypted',
      event_id: '$encrypted',
      sender: AGENT,
    });
    const cost = summarizeThreadConversationCost([encrypted, message('$r1', AGENT, '0.01')], {
      historyComplete: false,
      isTrustedSender,
    });
    expect(cost?.historyComplete).toBe(false);
    expect(cost?.byEventId.get('$r1')?.hasUnknownCost).toBe(true);
  });

  it('skips replies without cost', () => {
    const cost = summarizeThreadConversationCost(
      [message('$r1', AGENT), message('$r2', AGENT, '0.02')],
      { historyComplete: true, isTrustedSender }
    );

    expect(cost?.replies).toEqual([{ eventId: '$r2', usd: 0.02 }]);
    expect(cost?.byEventId.has('$r1')).toBe(false);
  });

  it("is a lower bound when an agent's run stopped or failed without a cost", () => {
    const ended = (id: string, status: string, sender = AGENT) =>
      message(id, sender, undefined, { 'io.mindroom.ai_run': { version: 1, status } });
    const complete = (events: MatrixEvent[]) =>
      summarizeThreadConversationCost([message('$r1', AGENT, '0.01'), ...events], {
        historyComplete: true,
        isTrustedSender,
      })?.complete;

    expect(complete([ended('$r2', 'cancelled')])).toBe(false);
    expect(complete([ended('$r2', 'error')])).toBe(false);
    // A completed run without a cost used no priced model, and only agents' metadata counts.
    expect(complete([ended('$r2', 'completed')])).toBe(true);
    expect(complete([ended('$r2', 'cancelled', PERSON)])).toBe(true);
  });

  it("is a lower bound when an agent's reply ended in a stopped or failed note without run metadata", () => {
    // The backend's terminal note: the reply's text and stream status, no io.mindroom.ai_run.
    const note = (id: string, status: string) =>
      message(id, AGENT, undefined, { 'io.mindroom.stream_status': status });
    const complete = (events: MatrixEvent[]) =>
      summarizeThreadConversationCost([message('$r1', AGENT, '0.01'), ...events], {
        historyComplete: true,
        isTrustedSender,
      })?.complete;

    expect(complete([note('$r2', 'cancelled')])).toBe(false);
    expect(complete([note('$r2', 'error')])).toBe(false);
    expect(complete([note('$r2', 'interrupted')])).toBe(false);
    expect(complete([note('$r2', 'completed')])).toBe(true);
  });

  it('returns undefined when nothing is priced', () => {
    expect(
      summarizeThreadConversationCost([message('$root', PERSON), message('$r1', AGENT)], {
        historyComplete: true,
        isTrustedSender,
      })
    ).toBeUndefined();
  });

  it("sums each agent reply's own tokens through each reply, priced or not", () => {
    const used = (usage: Record<string, number>, cost?: Record<string, string>) => ({
      'io.mindroom.ai_run': { version: 1, status: 'completed', usage, cost },
    });
    const cost = summarizeThreadConversationCost(
      [
        message('$root', PERSON, undefined, used({ input_tokens: 999 })),
        message(
          '$r1',
          AGENT,
          undefined,
          used(
            {
              input_tokens: 2_000,
              cache_read_tokens: 1_250_000,
              cache_write_tokens: 240_600,
              uncached_input_tokens: 242_000,
              output_tokens: 2_700,
            },
            // The subagents' cost counts, but the metadata carries no tokens of theirs.
            { usd: '0.4', subagents_usd: '0.1' }
          )
        ),
        // An unpriced model's reply has no cost but still used tokens.
        message('$r2', AGENT, undefined, used({ input_tokens: 300, output_tokens: 20 })),
      ],
      { historyComplete: true, isTrustedSender }
    );

    const r1 = { cacheRead: 1_250_000, cacheWrite: 240_600, notCached: 1_400, output: 2_700 };
    expect(cost?.tokensByEventId.get('$r1')).toEqual({
      counts: r1,
      replyCount: 1,
      hasUnknownUsage: false,
    });
    // A reply without a cache split adds to the input as a whole, so the parts still add up.
    expect(cost?.tokensByEventId.get('$r2')).toEqual({
      counts: { ...r1, input: 300, output: 2_720 },
      replyCount: 2,
      hasUnknownUsage: false,
    });
    expect(cost?.tokensByEventId.has('$root')).toBe(false);
    expect(cost?.replies).toEqual([{ eventId: '$r1', usd: 0.5 }]);
  });

  it('sums tokens when no reply is priced', () => {
    const cost = summarizeThreadConversationCost(
      [
        message('$r1', AGENT, undefined, {
          'io.mindroom.ai_run': { version: 1, status: 'completed', usage: { output_tokens: 5 } },
        }),
      ],
      { historyComplete: true, isTrustedSender }
    );

    expect(cost?.replies).toEqual([]);
    expect(cost?.tokensByEventId.get('$r1')).toEqual({
      counts: { output: 5 },
      replyCount: 1,
      hasUnknownUsage: false,
    });
  });

  it('does not report an exact total when history is incomplete', () => {
    const events = [message('$r1', AGENT, '0.01')];
    expect(
      summarizeThreadConversationCost(events, { historyComplete: true, isTrustedSender })?.complete
    ).toBe(true);
    const incomplete = summarizeThreadConversationCost(events, {
      historyComplete: false,
      isTrustedSender,
    });
    expect(incomplete?.complete).toBe(false);
    expect(incomplete?.byEventId.get('$r1')?.usd).toBe(0.01);
  });
});
