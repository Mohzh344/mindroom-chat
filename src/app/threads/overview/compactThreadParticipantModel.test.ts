import { MatrixEvent, type Room } from 'matrix-js-sdk';
import { describe, expect, it, vi } from 'vitest';
import { AI_RUN_METADATA_KEY } from '../../matrix/protocol/aiRun';
import { threadModelContent } from '../../matrix/protocol/threadModel';
import type { RoomCatalog } from '../../models/modelCatalogStorage';
import type { ThreadModelOverride } from '../../models/modelController';
import { MODEL_RESULT } from '../../models/modelProtocol';
import { resolveCompactThreadParticipantModels } from './compactThreadParticipantModel';

const roomId = '!room:test';
const rootId = '$root';
const me = '@me:test';
const human = '@mara:test';
const bridgedAgent = '@birch:test';
const agent = '@mindroom_larch:test';
const otherAgent = '@mindroom_fern:test';
const owner = '@mindroom_router:test';
const models: RoomCatalog['models'] = [
  { key: 'default', display_name: 'Default', provider: 'openai', id: 'gpt-example' },
  {
    key: 'fast',
    display_name: 'Fast',
    provider: 'google',
    id: 'gemini-example',
    reasoning_levels: ['high'],
  },
  { key: 'deep', display_name: 'Deep', provider: 'anthropic', id: 'claude-example' },
];
const [openai, google, anthropic] = models.map(({ provider, id }) => ({ provider, id }));
const primary: RoomCatalog = {
  runtime: { id: 'one', userId: owner, deviceId: 'A', curveKey: 'a' },
  models,
  agentUserIds: [agent],
  inherited: [{ entity: 'larch', model: 'default@low' }],
};
const secondary: RoomCatalog = {
  runtime: { id: 'two', userId: owner, deviceId: 'B', curveKey: 'b' },
  models: [{ ...models[2]!, key: 'fast', reasoning_levels: ['high'] }],
  agentUserIds: [otherAgent],
  inherited: [{ entity: 'fern', user_id: otherAgent, model: 'fast' }],
};
const run = (model: Record<string, unknown>) => ({ [AI_RUN_METADATA_KEY]: { version: 1, model } });
const inThread = { 'm.relates_to': { rel_type: 'm.thread', event_id: rootId } };
const reply = (ts: number, sender: string, content: Record<string, unknown> = {}) =>
  new MatrixEvent({
    event_id: `$reply-${ts}-${sender}`,
    room_id: roomId,
    sender,
    origin_server_ts: ts,
    type: 'm.room.message',
    content: { body: 'Invented reply', msgtype: 'm.text', ...inThread, ...content },
  });
const result = (
  ts: number,
  model?: string,
  payload: Record<string, unknown> = {},
  sender = owner
) =>
  reply(ts, sender, {
    [MODEL_RESULT]: {
      version: 1,
      room_id: roomId,
      thread_id: rootId,
      command_event_id: '$command',
      runtime_user_id: sender,
      runtime_device_id: 'A',
      status: 'applied',
      ...(model
        ? { operation: 'set', model, override: model }
        : { operation: 'reset', override: null }),
      ...payload,
    },
  });
const pinned = (reference: string, device = 'A', sender = me) =>
  new MatrixEvent({
    event_id: rootId,
    sender,
    content: threadModelContent(owner, device, reference),
  });
const command = (sender = me) =>
  new MatrixEvent({
    event_id: '$command',
    room_id: roomId,
    sender,
    type: 'm.room.message',
    content: { msgtype: 'm.text', body: '!model fast', ...inThread },
  });

const resolve = ({
  ids = [agent],
  events = [],
  root,
  catalogs = [primary],
  roomModel,
  overrides = [],
  summary,
  commands = [command()],
}: {
  ids?: string[];
  events?: MatrixEvent[];
  root?: MatrixEvent;
  catalogs?: RoomCatalog[];
  roomModel?: string;
  overrides?: ThreadModelOverride[];
  summary?: MatrixEvent;
  commands?: MatrixEvent[];
} = {}) => {
  const room = {
    roomId,
    getThread: () => ({
      id: rootId,
      replyToEvent: summary,
      events: [...commands, ...events],
      findEventById: (id: string) => events.find((e) => e.getId() === id),
    }),
  } as unknown as Room;
  return resolveCompactThreadParticipantModels(room, rootId, root, ids, me, {
    catalogs,
    roomModel,
    threadOverrides: () => overrides,
  });
};

describe('compact thread participant models', () => {
  it('prefers an existing live thread override to newer-looking replies, results and the root', () => {
    expect(
      resolve({
        overrides: [{ runtimeId: primary.runtime.id, override: 'deep@high' }],
        events: [result(4, 'fast'), reply(5, agent, run(openai!))],
        root: pinned('fast'),
      })
    ).toEqual([anthropic]);
  });

  it('uses a standalone agent root’s run, superseded only by newer thread signals', () => {
    const root = new MatrixEvent({
      event_id: rootId,
      room_id: roomId,
      origin_server_ts: 1,
      sender: agent,
      type: 'm.room.message',
      content: { msgtype: 'm.text', body: 'Invented workshop notes', ...run(google!) },
    });
    expect(resolve({ root, catalogs: [], commands: [] })).toEqual([google]);
    expect(resolve({ root })).toEqual([google]); // The inherited default is OpenAI.
    root.makeReplaced(
      reply(5, agent, {
        'm.relates_to': { rel_type: 'm.replace', event_id: rootId },
        'm.new_content': { msgtype: 'm.text', body: 'Edited notes', ...run(anthropic!) },
      })
    );
    expect(resolve({ root })).toEqual([anthropic]);
    expect(resolve({ root, events: [reply(2, agent, run(google!))] })).toEqual([google]);
    expect(resolve({ root, events: [result(3)] })).toEqual([openai]);
  });

  it('skips edit lookup for older replies but honors out-of-order timestamps', () => {
    const history = Array.from({ length: 100 }, (_, index) => reply(index, agent, run(openai!)));
    const reads = history.map((event) => vi.spyOn(event, 'replacingEvent'));
    const latest = reply(200, agent, run(google!));
    const inspectLatest = vi.spyOn(latest, 'replacingEvent');
    expect(resolve({ events: [...history, latest] })).toEqual([google]);
    expect(inspectLatest).toHaveBeenCalledOnce();
    expect(reads.every((read) => read.mock.calls.length === 0)).toBe(true);

    const skewed = reply(300, agent, run(anthropic!));
    expect(resolve({ events: [skewed, ...history, latest] })).toEqual([anthropic]);
  });

  it('compares result and reply timestamps, with timeline order breaking ties', () => {
    const answer = reply(3, agent, run(anthropic!));
    expect(resolve({ events: [answer, result(2, 'fast')] })).toEqual([anthropic]);
    expect(resolve({ events: [answer, result(3, 'fast@medium')] })).toEqual([google]);
    expect(resolve({ events: [result(3, 'fast@medium'), answer] })).toEqual([anthropic]);
  });

  it('uses an edit’s model, without counting that edit as a new reply after a reset', () => {
    const answer = reply(2, agent, run(google!));
    answer.makeReplaced(
      reply(5, agent, {
        'm.relates_to': { rel_type: 'm.replace', event_id: answer.getId() },
        'm.new_content': { body: 'Edited reply', msgtype: 'm.text' },
        ...run(anthropic!),
      })
    );
    expect(resolve({ events: [answer] })).toEqual([anthropic]);
    const events = [answer, result(3, 'deep'), result(4)];
    expect(resolve({ events, root: pinned('fast') })).toEqual([openai]);
    expect(resolve({ events: [...events, reply(6, agent, run({ config: 'deep@high' }))] })).toEqual(
      [anthropic]
    );
  });

  it('reads the SDK summary reply on its newest edit without loading an unopened thread', () => {
    const summary = reply(2, agent, run(openai!));
    summary.makeReplaced(
      reply(5, agent, {
        'm.relates_to': { rel_type: 'm.replace', event_id: summary.getId() },
        'm.new_content': { body: 'Edited reply', msgtype: 'm.text', ...run(google!) },
      })
    );
    expect(resolve({ summary, root: pinned('deep') })).toEqual([google]);
    // The SDK summary can be a newer copy of a reply that is also in the timeline.
    expect(resolve({ summary, events: [reply(2, agent, run(openai!))] })).toEqual([google]);
  });

  it('reads the bundled latest reply and prefers a newer loaded revision of that reply', () => {
    const bundled = reply(2, agent, run({ config: 'deep' }));
    const root = pinned('fast');
    root.setUnsigned({
      'm.relations': { 'm.thread': { 'io.mindroom.latest_reply': bundled.event } },
    });
    expect(resolve({ root })).toEqual([anthropic]);
    expect(resolve({ root, events: [reply(2, agent, run(google!))] })).toEqual([google]);
    expect(resolve({ root, events: [result(3)] })).toEqual([openai]);
  });

  it('keeps runtime device IDs, agent ownership and same-name model keys separate', () => {
    const input = {
      ids: [agent, otherAgent, '@mindroom_larch:elsewhere'],
      catalogs: [primary, secondary],
    };
    expect(resolve({ ...input, root: pinned('fast@high', 'B') })).toEqual([
      openai,
      anthropic,
      undefined,
    ]);
    expect(resolve({ ...input, root: pinned('fast@high') })).toEqual([
      google,
      anthropic,
      undefined,
    ]);
    expect(resolve({ ...input, events: [result(2, 'fast')] })).toEqual([
      google,
      anthropic,
      undefined,
    ]);
    expect(resolve({ ...input, events: [result(2, 'fast', { runtime_device_id: 'B' })] })).toEqual([
      openai,
      anthropic,
      undefined,
    ]);
    expect(
      resolve({
        ...input,
        overrides: [
          { runtimeId: secondary.runtime.id, override: 'fast' },
          { runtimeId: primary.runtime.id, override: 'deep' },
        ],
      })
    ).toEqual([anthropic, anthropic, undefined]);
  });

  it('applies a room model only to runtimes that offer its key', () => {
    const input = {
      ids: [agent, otherAgent],
      catalogs: [
        primary,
        {
          ...secondary,
          models: [{ ...models[2]!, key: 'default' }],
          inherited: [
            { entity: 'fern', user_id: otherAgent, model: 'default', source: 'agent' as const },
          ],
        },
      ],
    };
    expect(resolve(input)).toEqual([openai, anthropic]);
    expect(resolve({ ...input, roomModel: 'fast@high' })).toEqual([google, anthropic]);

    // The same fallback must not resurrect a catalog's superseded room setting.
    const [a, b] = input.catalogs;
    expect(
      resolve({
        ...input,
        roomModel: 'fast@high',
        catalogs: [
          a!,
          {
            ...b!,
            inherited: [{ entity: 'fern', user_id: otherAgent, model: 'default', source: 'room' }],
          },
        ],
      })
    ).toEqual([google, undefined]);
  });

  it('handles a typed model set and reset answered by the managed agent’s own device', () => {
    const device = { runtime_device_id: 'LARCH' };
    const set = result(3, 'fast', device, agent);
    expect(resolve({ events: [set] })).toEqual([google]);
    expect(resolve({ events: [set, result(4, undefined, device, agent)] })).toEqual([openai]);
  });

  it('does not apply another requester’s root pin, set, or reset to the viewer’s agents', () => {
    const root = pinned('fast', 'A', human);
    const answer = reply(2, agent, run(anthropic!));
    expect(resolve({ root })).toEqual([openai]);
    for (const model of ['fast', undefined]) {
      const ack = result(3, model, { runtime_device_id: 'LARCH' }, agent);
      expect(resolve({ root, events: [answer, ack], commands: [command(human)] })).toEqual([
        anthropic,
      ]);
    }
  });

  it('ignores loaded and SDK summary results when their command was not loaded', () => {
    const ack = result(3, 'fast');
    expect(resolve({ events: [ack], commands: [] })).toEqual([openai]);
    expect(resolve({ summary: ack, commands: [] })).toEqual([openai]);
  });

  it('falls back from an unsupported reasoning level on a room setting or root pin', () => {
    const catalogs = [
      {
        ...primary,
        models: models.map((model) =>
          model.key === 'fast' ? { ...model, reasoning_levels: undefined } : model
        ),
      },
    ];
    expect(resolve({ catalogs, roomModel: 'fast@high' })).toEqual([openai]);
    expect(resolve({ catalogs, root: pinned('fast@high') })).toEqual([openai]);
    expect(resolve({ catalogs, events: [result(3, 'fast@high')] })).toEqual([google]);
  });

  it('ignores rejected, other-thread and impersonated results', () => {
    expect(
      resolve({
        events: [
          result(2, 'fast'),
          result(3, 'deep', { status: 'rejected', override: undefined }),
          result(4, 'deep', { thread_id: '$elsewhere' }),
          result(5, 'deep', {}, human),
        ],
      })
    ).toEqual([google]);
  });

  it('requires explicit evidence for non-agent IDs, and never badges the viewer', () => {
    const ids = [human, owner, me, bridgedAgent, '@external:test'];
    const catalog = {
      ...primary,
      agentUserIds: [agent, human, owner],
      inherited: [
        ...primary.inherited,
        { entity: 'birch', user_id: bridgedAgent, model: 'default' },
        { entity: 'me', user_id: me, model: 'default' },
      ],
    };
    expect(
      resolve({
        ids,
        catalogs: [catalog],
        root: pinned('fast'),
        events: [
          reply(2, me, run(google!)),
          reply(3, '@external:test', run({ id: 'claude-example' })),
        ],
      })
    ).toEqual([undefined, undefined, undefined, google, { id: 'claude-example' }]);
  });

  it('does not give an unknown reference a badge or resurrect an older model', () => {
    expect(
      resolve({ catalogs: [], events: [reply(2, agent, run({ provider: '', id: ' ' }))] })
    ).toEqual([undefined]);
    expect(resolve({ root: pinned('missing') })).toEqual([undefined]);
    expect(resolve({ events: [reply(2, agent, run(google!)), result(3, 'missing')] })).toEqual([
      undefined,
    ]);
    expect(resolve({ events: [reply(2, agent, run({ config: 'missing' }))] })).toEqual([undefined]);
  });
});
