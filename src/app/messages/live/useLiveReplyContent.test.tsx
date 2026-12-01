// @vitest-environment jsdom

import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { createClient, MatrixEvent, Room, type IContent, type MatrixClient } from 'matrix-js-sdk';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  hydrateCachedEvents,
  serializeEventsForCache,
} from '../../event-store/cache/eventCacheEditUtils';
import { readReplyPhase } from '../../matrix/protocol/aiRun';
import type { LiveDocs, LiveFrame } from '../../matrix/protocol/liveFrame';
import { loadLiveMarkdown } from './liveMarkdown';
import { getLiveReplyStore, LIVE_REPLY_FRESHNESS_MS } from './liveReplyStore';
import {
  getLiveVerdict,
  LIVE_COMPACTIONS_KEY,
  LIVE_REASONING_KEY,
  LIVE_REASONING_SEGMENTS_KEY,
  useLiveReplyContent,
} from './useLiveReplyContent';
import { COMPACTIONS_CONTENT_KEY } from '../../matrix/protocol/compactions';
import { STREAM_STATUS_TS_KEY } from '../../matrix/protocol/editMetadata';
import { isThinkingPlaceholderBody } from '../../matrix/protocol/thinkingPlaceholder';
import { getEditedEvent, getLatestMessageContent } from '../../matrix/room';

const ROOM = '!room:example';
const REPLY = '$reply';
const AGENT = '@agent:example';
const SID = '1761858000123-0a1b2c3d';

const tool = { type: 'tool_call_started', tool_name: 'web_search' };
const snapshot = (
  seq: number,
  md = 'Live **text**',
  reasoning = 'Weighing options',
  segments: LiveDocs['segments'] = [],
  compactions: LiveDocs['compactions'] = []
): LiveFrame & { snapshot: LiveDocs } => ({
  reply: REPLY,
  sid: SID,
  seq,
  snapshot: {
    md,
    reasoning,
    tools: [tool],
    status: 'streaming',
    activity: 'Preparing isolated worker... 3s elapsed.',
    segments,
    compactions,
  },
});
const SEGMENTS = [
  { start: 0, after_tool: 0 },
  { start: 9, after_tool: 1 },
];

const durable = (status: string, extra: Record<string, unknown> = {}): IContent => {
  const newContent = {
    msgtype: 'm.text',
    body: 'Durable',
    format: 'org.matrix.custom.html',
    formatted_body: '<p>Durable</p>',
    'io.mindroom.stream_status': status,
    ...extra,
  };
  return { ...newContent, 'm.new_content': newContent };
};

const replyEvent = (sender = AGENT, unsigned: Record<string, unknown> = {}) =>
  new MatrixEvent({
    type: 'm.room.message',
    room_id: ROOM,
    event_id: REPLY,
    sender,
    origin_server_ts: 1,
    content: { msgtype: 'm.text', body: 'Thinking...' },
    unsigned,
  });

function Harness({
  mx,
  event,
  content,
}: {
  mx: MatrixClient;
  event: MatrixEvent;
  content: IContent;
}) {
  const { content: shown, live } = useLiveReplyContent(mx, event, content);
  return <pre data-live={live}>{JSON.stringify(shown)}</pre>;
}

describe('useLiveReplyContent', () => {
  let mx: MatrixClient;
  let renderer: ReactTestRenderer | undefined;

  beforeAll(async () => {
    await loadLiveMarkdown();
  });

  beforeEach(() => {
    vi.useFakeTimers();
    mx = {} as MatrixClient;
  });

  afterEach(() => {
    act(() => renderer?.unmount());
    renderer = undefined;
    getLiveReplyStore(mx).clear();
    vi.useRealTimers();
  });

  const store = () => getLiveReplyStore(mx);
  const ingest = (frame: LiveFrame, sender = AGENT, receivedAt = Date.now()) =>
    act(() => store().ingest(ROOM, sender, frame, receivedAt));
  const render = (content: IContent, event = replyEvent()) => {
    act(() => {
      renderer = create(<Harness mx={mx} event={event} content={content} />);
    });
  };
  const rendered = () => {
    const tree = renderer?.toJSON();
    if (!tree || Array.isArray(tree)) throw new Error('Nothing rendered');
    return tree;
  };
  const shown = (): Record<string, unknown> => JSON.parse(rendered().children?.[0] as string);
  const live = () => rendered().props['data-live'];

  it('shows the live state of a fresh entry from the reply sender while the reply streams', () => {
    ingest(snapshot(0));
    render(durable('streaming', { 'com.mindroom.original_sender': '@alice:example.org' }));

    expect(shown()).toEqual({
      msgtype: 'm.text',
      body: 'Live **text**',
      format: 'org.matrix.custom.html',
      formatted_body: '<p>Live <strong>text</strong></p>\n',
      'io.mindroom.stream_status': 'streaming',
      'io.mindroom.tool_trace': { version: 2, events: [tool] },
      'io.mindroom.live_activity': 'Preparing isolated worker... 3s elapsed.',
      'io.mindroom.live_reasoning': 'Weighing options',
      'io.mindroom.live_compactions': [],
      'com.mindroom.original_sender': '@alice:example.org',
    });
    expect(live()).toBe(true);
  });

  it('keeps live frames over a retry whose stream status was borrowed from the finished run', () => {
    ingest(snapshot(0, 'A fresh reply'));
    render(
      durable('completed', {
        [STREAM_STATUS_TS_KEY]: 1,
        'io.mindroom.ai_run': { version: 1, status: 'streaming' },
      })
    );
    expect(live()).toBe(true);
    expect(shown().body).toBe('A fresh reply');
    expect(store().get(ROOM, REPLY)).toBeDefined();
  });

  it('shows live frames after replaying a legacy cached retry with inherited completed run metadata', () => {
    const viewer = '@viewer:example';
    const room = new Room(
      ROOM,
      createClient({ baseUrl: 'https://matrix.example', userId: viewer }),
      viewer
    );
    const reply = replyEvent();
    const completedRun = { 'io.mindroom.ai_run': { version: 1, status: 'completed' } };
    const edit = (id: string, ts: number, status: string) =>
      new MatrixEvent({
        ...reply.event,
        event_id: id,
        origin_server_ts: ts,
        content: {
          // Old clients persisted the copy of the run metadata with no provenance marker.
          ...durable(status, completedRun),
          'm.relates_to': { rel_type: 'm.replace', event_id: REPLY },
        },
      });
    const raw = serializeEventsForCache(room, [
      reply,
      edit('$finish', 2, 'completed'),
      edit('$retry', 3, 'streaming'),
    ]);
    const [cached] = raw.map((event) => new MatrixEvent(structuredClone(event)));
    expect(cached).toBeDefined();
    hydrateCachedEvents({ room, events: [cached!] });
    const content = getLatestMessageContent(cached!, cached!.replacingEvent() ?? undefined);
    expect(content).toMatchObject({ ...completedRun, 'io.mindroom.stream_status': 'streaming' });

    ingest(snapshot(0));
    expect(readReplyPhase(content)).toBe('live');
    expect(getLiveVerdict(cached!, content, store().get(ROOM, REPLY)!, Date.now())).toBe('show');
  });

  it('shows the live reasoning segments', () => {
    ingest(snapshot(0, 'Live **text**', 'Weighing\n\noptions', SEGMENTS));
    render(durable('streaming'));

    expect(shown()[LIVE_REASONING_SEGMENTS_KEY]).toEqual(SEGMENTS);
  });

  it('shows the live compactions over the durable ones', () => {
    const compactions = [
      { id: 'a', phase: 'pre_turn', after_tool: 0, status: 'running', before_tokens: 366804 },
    ];
    ingest(snapshot(0, 'Live **text**', '', [], compactions));
    render(durable('streaming', { 'io.mindroom.compactions': [] }));

    expect(shown()[LIVE_COMPACTIONS_KEY]).toEqual(compactions);
  });

  it('shows an empty live list over a durable one', () => {
    const stale = [
      { id: 'a', phase: 'pre_turn', after_tool: 0, status: 'running', before_tokens: 366804 },
    ];
    ingest(snapshot(0));
    render(durable('streaming', { 'io.mindroom.compactions': stale }));

    expect(shown()[LIVE_COMPACTIONS_KEY]).toEqual([]);
  });

  it('leaves the live compactions out while the frames, from an older backend, have none', () => {
    const { compactions: _compactions, ...old } = snapshot(0).snapshot;
    ingest({ ...snapshot(0), snapshot: old });
    render(durable('streaming'));

    expect(shown()).not.toHaveProperty(LIVE_COMPACTIONS_KEY);
  });

  it('keeps the live reasoning segments over a durable checkpoint that covers the entry', () => {
    ingest(snapshot(4, 'Frame four', 'Weighing\n\noptions', SEGMENTS));
    render(durable('streaming', { 'io.mindroom.live_checkpoint': { sid: SID, seq: 4 } }));

    expect(shown()).toMatchObject({
      'io.mindroom.live_reasoning': 'Weighing\n\noptions',
      [LIVE_REASONING_SEGMENTS_KEY]: SEGMENTS,
    });
  });

  it('shows the thinking placeholder while the live Markdown is empty', () => {
    ingest(snapshot(0, ''));
    render(durable('pending'));

    expect(shown()).toMatchObject({
      body: 'Thinking...',
      'io.mindroom.stream_status': 'streaming',
    });
    expect(shown()).not.toHaveProperty('formatted_body');
  });

  it('follows new frames without a new durable edit', () => {
    ingest(snapshot(0, 'One'));
    render(durable('streaming'));
    ingest({
      reply: REPLY,
      sid: SID,
      seq: 1,
      delta: { md: { at: 3, del: 0, ins: ' two', len: 7 } },
    });

    expect(shown().body).toBe('One two');
  });

  it.each(['completed', 'cancelled', 'error', 'approval_pending'])(
    'lets a durable %s reply win and drops the entry',
    (status) => {
      ingest(snapshot(0));
      render(durable(status));

      expect(shown().body).toBe('Durable');
      expect(live()).toBe(false);
      expect(store().get(ROOM, REPLY)).toBeUndefined();
    }
  );

  it.each([
    ['as new as', 4],
    ['newer than', 5],
  ])('lets a durable checkpoint %s the entry win until a newer frame', (_name, checkpointSeq) => {
    ingest(snapshot(4, 'Frame four'));
    render(
      durable('streaming', { 'io.mindroom.live_checkpoint': { sid: SID, seq: checkpointSeq } })
    );

    expect(shown().body).toBe('Durable');
    expect(live()).toBe(true);

    ingest(snapshot(6, 'Frame six'));
    expect(shown().body).toBe('Frame six');
  });

  it('keeps only the live reasoning over a durable checkpoint that covers the entry', () => {
    const checkpointed = durable('streaming', {
      'io.mindroom.live_checkpoint': { sid: SID, seq: 4 },
    });
    ingest(snapshot(4, 'Frame four'));
    render(checkpointed);

    expect(shown()).toEqual({ ...checkpointed, 'io.mindroom.live_reasoning': 'Weighing options' });
  });

  it('keeps a running call output over a covering checkpoint while the call runs', () => {
    const running = { type: 'tool_call_started', tool_name: 'run_shell_command' };
    const checkpointed = durable('streaming', {
      'io.mindroom.live_checkpoint': { sid: SID, seq: 4 },
      'io.mindroom.tool_trace': { version: 2, events: [running] },
    });
    const frame = snapshot(4);
    ingest({
      ...frame,
      snapshot: { ...frame.snapshot, tools: [{ ...running, progress: 'step 3' }] },
    });
    render(checkpointed);

    expect(shown()['io.mindroom.tool_trace']).toEqual({
      version: 2,
      events: [{ ...running, progress: 'step 3' }],
    });
  });

  it('preserves finite live started_at over a covering checkpoint without overwriting a durable start', () => {
    const noProgress = { type: 'tool_call_started', tool_name: 'run_shell_command' };
    const withDurableStart = {
      type: 'tool_call_started',
      tool_name: 'bash',
      started_at: 1762790000,
    };
    const malformed = { type: 'tool_call_started', tool_name: 'grep' };
    const checkpointed = durable('streaming', {
      'io.mindroom.live_checkpoint': { sid: SID, seq: 4 },
      'io.mindroom.tool_trace': { version: 2, events: [noProgress, withDurableStart, malformed] },
    });
    const frame = snapshot(4);
    ingest({
      ...frame,
      snapshot: {
        ...frame.snapshot,
        tools: [
          { ...noProgress, started_at: 1762790005.5 },
          { ...withDurableStart, progress: 'line 1', started_at: 1762790099 },
          { ...malformed, started_at: Number.NaN },
        ],
      },
    });
    render(checkpointed);

    expect(shown()['io.mindroom.tool_trace']).toEqual({
      version: 2,
      events: [
        { ...noProgress, started_at: 1762790005.5 },
        { ...withDurableStart, progress: 'line 1' },
        malformed,
      ],
    });
  });

  it('shows no output for a call the covering checkpoint shows completed', () => {
    const completed = { type: 'tool_call_completed', tool_name: 'run_shell_command' };
    const checkpointed = durable('streaming', {
      'io.mindroom.live_checkpoint': { sid: SID, seq: 4 },
      'io.mindroom.tool_trace': { version: 2, events: [completed] },
    });
    const frame = snapshot(4);
    ingest({
      ...frame,
      snapshot: {
        ...frame.snapshot,
        tools: [{ type: 'tool_call_started', tool_name: 'run_shell_command', progress: 'step 3' }],
      },
    });
    render(checkpointed);

    expect(shown()['io.mindroom.tool_trace']).toEqual({ version: 2, events: [completed] });
  });

  it('shows a covering durable checkpoint as it is when the entry has no reasoning', () => {
    const checkpointed = durable('streaming', {
      'io.mindroom.live_checkpoint': { sid: SID, seq: 4 },
    });
    ingest(snapshot(4, 'Frame four', ''));
    render(checkpointed);

    expect(shown()).toEqual(checkpointed);
  });

  describe('a durable progress edit with worker warm-up lines', () => {
    const LINE_ONE = '⏳ Preparing isolated worker for `shell.run_shell_command`... 35s elapsed.';
    const LINE_TWO = '⏳ Preparing isolated worker for `python`... 2s elapsed.';
    const lineHtml = (line: string) => line.replace(/`([^`]+)`/g, '<code>$1</code>');
    const warmingUp = (lines: string[], extra: Record<string, unknown> = {}, text = 'Durable') =>
      durable('streaming', {
        body: `${text}\n\n${lines.join('\n')}`,
        formatted_body: `<p>${text}</p>\n${lines
          .map((line) => `<p>${lineHtml(line)}</p>`)
          .join('')}`,
        'io.mindroom.warmup_suffix': lines.join('\n'),
        ...extra,
      });

    it.each([
      ['one line', [LINE_ONE]],
      ['two lines', [LINE_ONE, LINE_TWO]],
    ])('shows %s below the body, as live frames do', (_name, lines) => {
      render(warmingUp(lines));

      expect(shown()).toMatchObject({
        body: 'Durable',
        formatted_body: '<p>Durable</p>\n',
        'io.mindroom.live_activity': lines.join('\n'),
      });
      expect(shown()).not.toHaveProperty('m.new_content');
    });

    it('moves a failure line whose error the HTML escapes', () => {
      const failure = '⚠️ Worker startup failed for `shell`: can\'t run `a < b & "c"`.';
      const failureHtml =
        '⚠️ Worker startup failed for <code>shell</code>: can&#x27;t run `a &lt; b &amp; &quot;c&quot;`.';
      render(
        durable('streaming', {
          body: `Durable\n\n${failure}`,
          formatted_body: `<p>Durable</p>\n<p>${failureHtml}</p>`,
          'io.mindroom.warmup_suffix': failure,
        })
      );

      expect(shown()).toMatchObject({ body: 'Durable', 'io.mindroom.live_activity': failure });
    });

    it('shows them below the body while its checkpoint covers the live entry', () => {
      ingest(snapshot(4, 'Frame four'));
      render(warmingUp([LINE_ONE], { 'io.mindroom.live_checkpoint': { sid: SID, seq: 4 } }));

      expect(shown()).toMatchObject({
        body: 'Durable',
        'io.mindroom.live_activity': LINE_ONE,
        'io.mindroom.live_reasoning': 'Weighing options',
      });
    });

    it('keeps the thinking placeholder recognizable when the reply has no text yet', () => {
      render(warmingUp([LINE_ONE], {}, 'Thinking...'));

      expect(isThinkingPlaceholderBody(shown())).toBe(true);
      expect(shown()['io.mindroom.live_activity']).toBe(LINE_ONE);
    });

    it.each([
      ['a body that does not end in the suffix', { body: `${LINE_ONE}\n\nDurable` }],
      ['HTML without the suffix paragraph', { formatted_body: '<p>Durable</p>' }],
      ['HTML whose last paragraph is other text', { formatted_body: '<p>Durable</p><p>Other</p>' }],
      [
        'HTML with fewer paragraphs than lines',
        {
          body: `Durable\n\n${LINE_ONE}\n${LINE_TWO}`,
          formatted_body: `<p>${lineHtml(LINE_ONE)}${lineHtml(LINE_TWO)}</p>`,
          'io.mindroom.warmup_suffix': `${LINE_ONE}\n${LINE_TWO}`,
        },
      ],
      ['no HTML', { formatted_body: undefined }],
      // Resolved edits keep `io.mindroom.*` keys of older edits, so a final edit can carry one.
      [
        'a final edit that kept an older suffix',
        {
          body: 'Done',
          formatted_body: '<p>Done</p>',
          'io.mindroom.stream_status': 'completed',
        },
      ],
    ])('leaves %s as it is', (_name, override) => {
      const content = { ...warmingUp([LINE_ONE]), ...override };
      render(content);

      expect(shown()).toEqual(JSON.parse(JSON.stringify(content)));
    });
  });

  it('keeps the overlay over an older checkpoint', () => {
    ingest(snapshot(4, 'Frame four'));
    render(durable('streaming', { 'io.mindroom.live_checkpoint': { sid: SID, seq: 3 } }));

    expect(shown().body).toBe('Frame four');
  });

  it('keeps the overlay over a checkpoint of an older publisher', () => {
    ingest(snapshot(0, 'Restarted'));
    render(
      durable('streaming', {
        'io.mindroom.live_checkpoint': { sid: '1761858000000-ffffffff', seq: 90 },
      })
    );

    expect(shown().body).toBe('Restarted');
  });

  it('renders the durable reply and drops the entry of another sender', () => {
    ingest(snapshot(0), '@mallory:example');
    render(durable('streaming'));

    expect(shown().body).toBe('Durable');
    expect(store().get(ROOM, REPLY)).toBeUndefined();
  });

  it('renders the durable reply of a redacted event and drops the entry', () => {
    ingest(snapshot(0));
    render(
      durable('streaming'),
      replyEvent(AGENT, { redacted_because: { type: 'm.room.redaction', sender: AGENT } })
    );

    expect(shown().body).toBe('Durable');
    expect(store().get(ROOM, REPLY)).toBeUndefined();
  });

  it('renders the durable reply when the entry is past its freshness', () => {
    ingest(snapshot(0), AGENT, Date.now() - LIVE_REPLY_FRESHNESS_MS);
    render(durable('streaming'));

    expect(shown().body).toBe('Durable');
    expect(store().get(ROOM, REPLY)).toBeUndefined();
  });

  it('returns to the durable reply when the entry expires without any new event', () => {
    ingest(snapshot(0));
    render(durable('streaming'));
    expect(shown().body).toBe('Live **text**');

    act(() => {
      vi.advanceTimersByTime(LIVE_REPLY_FRESHNESS_MS);
    });

    expect(shown().body).toBe('Durable');
  });

  it('keeps the newest live text when frames and edits stop while the durable reply is an earlier state of it', () => {
    const update = (content: IContent) =>
      act(() => {
        renderer?.update(<Harness mx={mx} event={replyEvent()} content={content} />);
      });
    ingest(snapshot(0, 'word1 word2 word3'));
    render(durable('streaming', { body: 'word1' }));
    expect(shown().body).toBe('word1 word2 word3');

    act(() => {
      vi.advanceTimersByTime(LIVE_REPLY_FRESHNESS_MS);
    });
    expect(store().get(ROOM, REPLY)).toBeUndefined();
    expect(shown().body).toBe('word1 word2 word3');
    expect(live()).toBe(true);

    // An edit with more of the reply takes over, and so does the finished reply.
    update(durable('streaming', { body: 'word1 word2 word3 word4' }));
    expect(shown().body).toBe('word1 word2 word3 word4');
    update(durable('completed', { body: 'word1' }));
    expect(shown().body).toBe('word1');
  });

  it('keeps the newest live text over the thinking placeholder when the entry expires', () => {
    ingest(snapshot(0, 'word1 word2'));
    render(durable('pending', { body: 'Thinking...' }));
    act(() => {
      vi.advanceTimersByTime(LIVE_REPLY_FRESHNESS_MS);
    });
    expect(shown().body).toBe('word1 word2');
  });

  const SIDECAR = {
    'io.mindroom.long_text': { version: 2, encoding: 'matrix_event_content_json' },
  };
  const OLDER = { 'io.mindroom.live_checkpoint': { sid: SID, seq: 5 } };
  const MARKED = '🔧 `read` [1]\n\nFound it.';
  /** What the row shows once the frame `md` came in over `content` and then expired. */
  const afterExpiry = (md: string, content: IContent, seq = 10) => {
    ingest(snapshot(seq, md));
    render(content);
    expect(shown().body).toBe(md);
    act(() => {
      vi.advanceTimersByTime(LIVE_REPLY_FRESHNESS_MS);
    });
    expect(store().get(ROOM, REPLY)).toBeUndefined();
    return shown();
  };

  // The backend sends a sidecar preview without the reply's marker lines, which the frames have.
  it.each([
    ['an older checkpoint', OLDER],
    ['no checkpoint', {}],
  ])('keeps an expired frame over the sidecar preview it grew from, with %s', (_name, extra) => {
    const md = `${MARKED} More...`;
    const preview = durable('streaming', { ...SIDECAR, ...extra, body: 'Found it.' });
    expect(afterExpiry(md, preview).body).toBe(md);
    expect(live()).toBe(true);
  });

  it.each([
    ['prose', `${MARKED} More...`, MARKED],
    ['a call', '🔧 `read` [1]\n\n🔧 `shell` [2] ⏳', '🔧 `read` [1]'],
  ])(
    'keeps an expired frame that added %s over the preview an older backend sent with its marker lines',
    (_name, md, body) => {
      expect(afterExpiry(md, durable('streaming', { ...SIDECAR, body })).body).toBe(md);
      expect(live()).toBe(true);
    }
  );

  // No sidecar and no tool trace: the text is all that says the frame grew from it.
  it.each([
    ['without a checkpoint', {}],
    ['after its checkpoint', OLDER],
  ])(
    'keeps an expired frame with more prose over the text sent when the sidecar upload failed, %s',
    (_name, extra) => {
      const md = `${MARKED} More...`;
      const fallback = durable('streaming', { ...extra, body: 'Found it.' });
      expect(afterExpiry(md, fallback).body).toBe(md);
      expect(live()).toBe(true);
    }
  );

  it.each([
    ['is not the start of its prose', 'Found it. More...', 'Found that.'],
    [
      'was cut short',
      `${MARKED} More...`,
      'Found\n\n[Message truncated because the attachment upload failed.]',
    ],
    ['has all of its text', MARKED, MARKED],
    ['has all of its prose', `${MARKED}\n\n🔧 \`shell\` [2] ⏳`, 'Found it.'],
  ])('returns from an expired frame to a durable reply that %s', (_name, md, body) => {
    expect(afterExpiry(md, durable('streaming', { body })).body).toBe(body);
    expect(live()).toBe(false);
  });

  // Completing a call takes the hourglass off its marker line, and no checkpoint says the edit
  // is the newer one: the same prose around the call must not make the frame the later state.
  it.each([
    [
      'with its tool trace',
      {
        'io.mindroom.tool_trace': {
          version: 2,
          events: [{ ...tool, type: 'tool_call_completed' }],
        },
      },
    ],
    ['as the sidecar preview of an older backend', SIDECAR],
  ])(
    'returns from an expired frame with a running call to the edit that completed it, sent %s',
    (_name, extra) => {
      const md = 'Looking.\n\n🔧 `web_search` [1] ⏳\n\nFound it.';
      const body = 'Looking.\n\n🔧 `web_search` [1]\n\nFound it.';
      expect(afterExpiry(md, durable('streaming', { ...extra, body })).body).toBe(body);
      expect(live()).toBe(false);
    }
  );

  // A checkpoint is the least the reply holds, so a preview after it can have more than a later
  // frame, and a held frame would keep its sidecar from loading.
  it('returns from an expired frame to a sidecar preview with more text and an older checkpoint', () => {
    const body = 'Found it. More, and then the rest of it.';
    const checkpoint = { 'io.mindroom.live_checkpoint': { sid: SID, seq: 9 } };
    const preview = durable('streaming', { ...SIDECAR, ...checkpoint, body });
    const read = afterExpiry(`${MARKED} More...`, preview, 10);
    expect(read.body).toBe(body);
    expect(read['io.mindroom.long_text']).toEqual(SIDECAR['io.mindroom.long_text']);
    expect(live()).toBe(false);
  });

  it('yields to a marker-free sidecar preview when the expired frame only adds a trailing pending call', () => {
    const preview = durable('streaming', { ...SIDECAR, body: 'Looking.' });
    const read = afterExpiry('Looking.\n\n🔧 `shell` [1] ⏳', preview);
    expect(read.body).toBe('Looking.');
    expect(read['io.mindroom.long_text']).toEqual(SIDECAR['io.mindroom.long_text']);
    expect(live()).toBe(false);
  });

  it('holds an expired frame with more live prose over a marker-free sidecar preview that borrowed an older tool trace', () => {
    const reply = replyEvent();
    const olderTrace = {
      version: 2,
      events: [{ type: 'tool_call_completed', tool_name: 'shell' }],
    };
    const editEvent = (eventId: string, ts: number, newContent: Record<string, unknown>) =>
      new MatrixEvent({
        type: 'm.room.message',
        room_id: ROOM,
        event_id: eventId,
        sender: AGENT,
        origin_server_ts: ts,
        content: {
          msgtype: 'm.text',
          body: `* ${String(newContent.body)}`,
          'm.new_content': newContent,
          'm.relates_to': { rel_type: 'm.replace', event_id: REPLY },
        },
      });
    const olderEdit = editEvent('$edit1', 2, {
      msgtype: 'm.text',
      body: '🔧 `shell` [1]\n\nFound it.',
      'io.mindroom.stream_status': 'streaming',
      'io.mindroom.tool_trace': olderTrace,
    });
    const sidecarEdit = editEvent('$edit2', 3, {
      msgtype: 'm.file',
      body: 'Found it.',
      'io.mindroom.stream_status': 'streaming',
      ...SIDECAR,
    });
    const timelineSet = {
      relations: {
        getChildEventsForEvent: () => ({
          getRelations: () => [olderEdit, sidecarEdit],
        }),
      },
    } as unknown as Parameters<typeof getEditedEvent>[2];

    const edited = getEditedEvent(REPLY, reply, timelineSet);
    expect(edited?.getId()).toBe('$edit2');
    const resolved = getLatestMessageContent(reply, edited);
    expect(resolved['io.mindroom.tool_trace']).toEqual(olderTrace);
    expect(resolved['io.mindroom.long_text']).toEqual(SIDECAR['io.mindroom.long_text']);

    const md = '🔧 `shell` [1]\n\nFound it. More...';
    expect(afterExpiry(md, resolved).body).toBe(md);
    expect(live()).toBe(true);
  });

  // A preview of calls alone has its calls in its sidecar, and nothing says which.
  describe.each([
    ['without a checkpoint', {}],
    ['with an older checkpoint', OLDER],
  ])('a sidecar preview of calls alone %s', (_name, extra) => {
    const preview = () => durable('streaming', { ...SIDECAR, ...extra, body: 'Thinking...' });

    it('stays under an expired frame with prose', () => {
      const md = `${MARKED} More...`;
      expect(afterExpiry(md, preview()).body).toBe(md);
      expect(live()).toBe(true);
    });

    it('takes over from an expired frame of calls alone', () => {
      const read = afterExpiry('🔧 `read` [1] ⏳', preview());
      expect(read.body).toBe('Thinking...');
      expect(read['io.mindroom.long_text']).toEqual(SIDECAR['io.mindroom.long_text']);
      expect(live()).toBe(false);
    });
  });

  it('returns from an expired frame to a newer sidecar preview of calls alone', () => {
    const update = (content: IContent) =>
      act(() => {
        renderer?.update(<Harness mx={mx} event={replyEvent()} content={content} />);
      });
    ingest(snapshot(5, 'Earlier live text'));
    render(durable('streaming', { body: 'Thinking...' }));
    expect(shown().body).toBe('Earlier live text');

    update(
      durable('streaming', {
        ...SIDECAR,
        body: 'Thinking...',
        'io.mindroom.live_checkpoint': { sid: SID, seq: 10 },
      })
    );
    act(() => {
      vi.advanceTimersByTime(LIVE_REPLY_FRESHNESS_MS);
    });
    expect(store().get(ROOM, REPLY)).toBeUndefined();
    expect(shown().body).toBe('Thinking...');
    expect(shown()['io.mindroom.long_text']).toEqual(SIDECAR['io.mindroom.long_text']);
    expect(live()).toBe(false);
  });

  it('uses a frame stored before the reply rendered', () => {
    ingest(snapshot(0, 'Early'));
    vi.advanceTimersByTime(1000);
    render(durable('streaming'));

    expect(shown().body).toBe('Early');
  });

  it('normalizes msgtype from m.file to m.text when showing a live frame over a long-text checkpoint', () => {
    ingest(snapshot(5, 'Live text over sidecar'));
    render(
      durable('streaming', {
        msgtype: 'm.file',
        url: 'mxc://example.org/sidecar',
        'io.mindroom.long_text': { version: 2, encoding: 'matrix_event_content_json' },
      })
    );

    expect(shown().msgtype).toBe('m.text');
    expect(shown().body).toBe('Live text over sidecar');
    expect(shown()).not.toHaveProperty('io.mindroom.long_text');
    expect(live()).toBe(true);
  });

  it('retains live reasoning, segments, compactions, and running tool progress across 12s expiry until completion', () => {
    const compactions = [
      { id: 'c1', phase: 'pre_turn', after_tool: 0, status: 'running', before_tokens: 120000 },
    ];
    const runningTool = { type: 'tool_call_started', tool_name: 'run_shell_command' };
    const completedTool = { type: 'tool_call_completed', tool_name: 'read_file' };
    const frame = snapshot(4, 'Frame four', 'Weighing\n\noptions', SEGMENTS, compactions);
    ingest({
      ...frame,
      snapshot: {
        ...frame.snapshot,
        tools: [
          { ...runningTool, progress: 'building...', started_at: 1762790010 },
          { type: 'tool_call_started', tool_name: 'read_file', progress: 'stale' },
        ],
      },
    });
    const checkpointed = durable('streaming', {
      'io.mindroom.live_checkpoint': { sid: SID, seq: 4 },
      'io.mindroom.tool_trace': { version: 2, events: [runningTool, completedTool] },
    });
    render(checkpointed);

    // Covering wait checkpoint preserves compactions alongside reasoning and running output.
    expect(shown()).toMatchObject({
      'io.mindroom.live_reasoning': 'Weighing\n\noptions',
      [LIVE_REASONING_SEGMENTS_KEY]: SEGMENTS,
      [LIVE_COMPACTIONS_KEY]: compactions,
    });

    // Freshness timeout expires the entry while durable is still streaming.
    act(() => {
      vi.advanceTimersByTime(LIVE_REPLY_FRESHNESS_MS);
    });
    expect(store().get(ROOM, REPLY)).toBeUndefined();
    expect(live()).toBe(false);
    expect(shown()).toMatchObject({
      'io.mindroom.live_reasoning': 'Weighing\n\noptions',
      [LIVE_REASONING_SEGMENTS_KEY]: SEGMENTS,
      [LIVE_COMPACTIONS_KEY]: compactions,
      'io.mindroom.tool_trace': {
        version: 2,
        events: [
          { ...runningTool, progress: 'building...', started_at: 1762790010 },
          completedTool,
        ],
      },
    });

    // Once the reply completes, all live enrichment is cleared.
    const finished = durable('completed', {
      'io.mindroom.tool_trace': { version: 2, events: [completedTool] },
    });
    act(() => {
      renderer?.update(<Harness mx={mx} event={replyEvent()} content={finished} />);
    });
    expect(shown()).not.toHaveProperty('io.mindroom.live_reasoning');
    expect(shown()).not.toHaveProperty(LIVE_REASONING_SEGMENTS_KEY);
    expect(shown()).not.toHaveProperty(LIVE_COMPACTIONS_KEY);
  });

  it('does not overwrite durable io.mindroom.compactions with an older live frame on wait or expiry', () => {
    const runningCompaction = [
      { id: 'c1', phase: 'pre_turn', after_tool: 0, status: 'running', before_tokens: 120000 },
    ];
    const finishedCompaction = [
      {
        id: 'c1',
        phase: 'pre_turn',
        after_tool: 0,
        status: 'success',
        before_tokens: 120000,
        after_tokens: 42000,
      },
    ];
    ingest(snapshot(4, 'Frame four', 'Weighing options', SEGMENTS, runningCompaction));

    // Covering durable checkpoint carries updated compaction status: live compactions must not override it.
    render(
      durable('streaming', {
        'io.mindroom.live_checkpoint': { sid: SID, seq: 4 },
        [COMPACTIONS_CONTENT_KEY]: finishedCompaction,
      })
    );
    expect(shown()[COMPACTIONS_CONTENT_KEY]).toEqual(finishedCompaction);
    expect(shown()).not.toHaveProperty(LIVE_COMPACTIONS_KEY);

    // Covering durable checkpoint carrying an explicit empty list [] is also preserved.
    act(() => {
      renderer?.update(
        <Harness
          mx={mx}
          event={replyEvent()}
          content={durable('streaming', {
            'io.mindroom.live_checkpoint': { sid: SID, seq: 4 },
            [COMPACTIONS_CONTENT_KEY]: [],
          })}
        />
      );
    });
    expect(shown()[COMPACTIONS_CONTENT_KEY]).toEqual([]);
    expect(shown()).not.toHaveProperty(LIVE_COMPACTIONS_KEY);

    // After 12s expiry while still streaming, durable compactions remain untouched...
    act(() => {
      vi.advanceTimersByTime(LIVE_REPLY_FRESHNESS_MS);
    });
    expect(store().get(ROOM, REPLY)).toBeUndefined();
    expect(shown()[COMPACTIONS_CONTENT_KEY]).toEqual([]);
    expect(shown()).not.toHaveProperty(LIVE_COMPACTIONS_KEY);

    // ...while durable content omitting io.mindroom.compactions still receives the live compactions.
    act(() => {
      renderer?.update(
        <Harness
          mx={mx}
          event={replyEvent()}
          content={durable('streaming', {
            'io.mindroom.live_checkpoint': { sid: SID, seq: 4 },
          })}
        />
      );
    });
    expect(shown()[LIVE_COMPACTIONS_KEY]).toEqual(runningCompaction);
  });

  it('prefers live reasoning over an inherited prior-turn io.mindroom.reasoning while regenerating until completed', () => {
    const inheritedReasoning = { text: 'Previous turn thought', duration_ms: 5000 };
    const finalReasoning = { text: 'Final turn thought', duration_ms: 6000 };
    ingest(snapshot(4, 'Frame four', 'Current turn thought', SEGMENTS));

    // A regenerating reply inherits the prior turn's io.mindroom.reasoning on progress edits:
    // live reasoning must still win on wait checkpoints...
    render(
      durable('streaming', {
        'io.mindroom.live_checkpoint': { sid: SID, seq: 4 },
        'io.mindroom.reasoning': inheritedReasoning,
      })
    );
    expect(shown()[LIVE_REASONING_KEY]).toBe('Current turn thought');
    expect(shown()[LIVE_REASONING_SEGMENTS_KEY]).toEqual(SEGMENTS);

    // ...and across 12s freshness expiry while still streaming...
    act(() => {
      vi.advanceTimersByTime(LIVE_REPLY_FRESHNESS_MS);
    });
    expect(store().get(ROOM, REPLY)).toBeUndefined();
    expect(shown()[LIVE_REASONING_KEY]).toBe('Current turn thought');
    expect(shown()[LIVE_REASONING_SEGMENTS_KEY]).toEqual(SEGMENTS);

    // ...and clears once the regenerated reply completes.
    act(() => {
      renderer?.update(
        <Harness
          mx={mx}
          event={replyEvent()}
          content={durable('completed', { 'io.mindroom.reasoning': finalReasoning })}
        />
      );
    });
    expect(shown()).not.toHaveProperty(LIVE_REASONING_KEY);
    expect(shown()).not.toHaveProperty(LIVE_REASONING_SEGMENTS_KEY);
    expect(shown()['io.mindroom.reasoning']).toEqual(finalReasoning);
  });

  it.each([
    ['without run metadata', {}],
    ['with status-less run metadata', { 'io.mindroom.ai_run': { version: 1 } }],
  ])('keeps early snapshots when stream status is missing %s', (_, metadata) => {
    const plainContent: IContent = {
      msgtype: 'm.text',
      body: 'Thinking...',
      ...metadata,
    };
    ingest(snapshot(0, 'Hello'));
    render(plainContent);

    // Durable content renders while stream_status is absent, and the early snapshot stays in store.
    expect(shown().body).toBe('Thinking...');
    expect(live()).toBe(false);
    expect(store().get(ROOM, REPLY)).toBeDefined();

    // Once the first streaming status edit and a delta arrive, the delta applies on top of the snapshot.
    act(() => {
      renderer?.update(<Harness mx={mx} event={replyEvent()} content={durable('streaming')} />);
    });
    ingest({
      reply: REPLY,
      sid: SID,
      seq: 1,
      delta: { md: { at: 5, del: 0, ins: ' world', len: 11 } },
    });

    expect(shown().body).toBe('Hello world');
    expect(live()).toBe(true);
  });
});
