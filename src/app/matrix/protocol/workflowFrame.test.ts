import { describe, expect, it } from 'vitest';
import frames from '../../messages/live/__fixtures__/workflow-frames-v1.json';
import {
  applyWorkflowRunDelta,
  isLiveWorkflowRunStatus,
  parseWorkflowFrame,
  parseWorkflowRunGraph,
  WORKFLOW_FRAME_EVENT_TYPE,
} from './workflowFrame';

const firstFrame = frames[0]!;
const secondFrame = frames[1]!;
const fourthFrame = frames[3]!;

describe('workflowFrame', () => {
  it('exports the workflow ephemeral event type', () => {
    expect(WORKFLOW_FRAME_EVENT_TYPE).toBe('io.mindroom.workflow');
  });

  it('parses a snapshot frame into camel case', () => {
    const frame = parseWorkflowFrame(firstFrame);
    expect(frame).not.toBeNull();
    expect(frame?.meta).toMatchObject({
      agent: 'panels',
      threadId: '$thread-sample-1',
      title: 'Audit the sample module',
      status: 'running',
      attempt: 1,
      large: false,
    });
    expect(frame && 'snapshot' in frame && frame.snapshot.nodes[0]).toMatchObject({
      id: 'n2',
      kind: 'agent',
      label: 'Audit auth/session.py',
      waitingOn: null,
      phase: 0,
      group: 'n1',
      session: null,
      turns: 1,
    });
  });

  it('trims optional run description and status text', () => {
    const parseMeta = (fields: Record<string, unknown>) =>
      parseWorkflowFrame({ ...firstFrame, meta: { ...firstFrame.meta, ...fields } })?.meta;
    expect(
      parseMeta({ description: '  Check sample exports. \n', status_text: '\tScanning exports ' })
    ).toMatchObject({ description: 'Check sample exports.', statusText: 'Scanning exports' });
    for (const fields of [
      {},
      { description: '', status_text: '' },
      { description: ' \t', status_text: ' \n' },
    ]) {
      const meta = parseMeta(fields);
      expect(meta).toBeDefined();
      expect(meta).not.toHaveProperty('description');
      expect(meta).not.toHaveProperty('statusText');
    }
  });

  it('reads secret and desktop node waits and leaves unknown wait reasons unset', () => {
    const graph = parseWorkflowRunGraph({
      nodes: ['secret', 'desktop', 'unknown'].map((waiting_on) => ({
        id: waiting_on,
        kind: 'agent',
        label: 'Sample agent',
        status: 'waiting',
        waiting_on,
      })),
    });
    expect(graph?.nodes.map((node) => node.waitingOn)).toEqual(['secret', 'desktop', null]);
  });

  it('reads branch orders, labels, and worker timings on snapshots and deltas', () => {
    const group = { id: 'n1', kind: 'foreach', label: 'Sample checks', branches: 6, order: [0, 0] };
    const node = {
      id: 'n2',
      kind: 'tool',
      label: 'shell',
      status: 'completed',
      group: 'n1',
      order: [5, 1],
      sandbox: true,
      worker_wait_ms: 62100,
    };
    const snapshot = parseWorkflowFrame({
      ...firstFrame,
      snapshot: { ...firstFrame.snapshot, groups: [group], nodes: [node] },
    });
    const delta = parseWorkflowFrame({ ...secondFrame, delta: { groups: [group], nodes: [node] } });
    if (!snapshot || !('snapshot' in snapshot) || !delta || !('delta' in delta)) {
      throw new Error('Expected workflow frames');
    }
    expect(snapshot.snapshot.groups[0]).toMatchObject({
      label: 'Sample checks',
      branches: 6,
      order: [0, 0],
    });
    expect(snapshot.snapshot.nodes[0]).toMatchObject({
      turns: 0,
      order: [5, 1],
      sandbox: true,
      workerWaitMs: 62100,
    });
    expect(delta.delta.nodes).toEqual(snapshot.snapshot.nodes);
    expect(delta.delta.groups).toEqual(snapshot.snapshot.groups);
  });

  it('defaults omitted legacy fields without losing agent or turn counts', () => {
    const node = { id: 'n2', label: 'Sample check', status: 'completed' };
    const graph = parseWorkflowRunGraph({
      groups: [{ id: 'n1', kind: 'parallel' }],
      nodes: [node, { ...node, id: 'n3', kind: 'turn' }, { ...node, id: 'n4', kind: 'session' }],
    });
    expect(graph?.nodes[0]).toStrictEqual({
      id: 'n2',
      label: 'Sample check',
      status: 'completed',
      kind: 'agent',
      turns: 1,
      name: null,
      phase: null,
      group: null,
      waitingOn: null,
      session: null,
      startedAt: null,
      endedAt: null,
      cached: false,
      error: null,
    });
    expect(graph?.nodes.map((n) => n.turns)).toEqual([1, 1, 0]);
    expect(graph?.groups[0]).toStrictEqual({
      id: 'n1',
      kind: 'parallel',
      phase: null,
      parent: null,
      total: 0,
      done: 0,
      failed: 0,
    });
  });

  it.each(
    [[], [1], [1, 2, 3], [-1, 0], [0, 0.5], [0, '1'], [0, Number.MAX_SAFE_INTEGER + 1]].map(
      (order) => ({ order })
    )
  )('ignores invalid scheduling metadata %j', ({ order }) => {
    const graph = parseWorkflowRunGraph({
      groups: [{ id: 'n1', kind: 'parallel', label: '', branches: 0, order }],
      nodes: [
        { id: 'n2', label: 'shell', status: 'completed', order, sandbox: 1, worker_wait_ms: -1 },
      ],
    });
    expect(graph?.groups[0]?.id).toBe('n1');
    expect(graph?.nodes[0]?.id).toBe('n2');
    expect(graph?.groups[0]?.order).toBeUndefined();
    expect(graph?.groups[0]?.branches).toBeUndefined();
    expect(graph?.groups[0]?.label).toBeUndefined();
    expect(graph?.nodes[0]?.order).toBeUndefined();
    expect(graph?.nodes[0]?.sandbox).toBeUndefined();
    expect(graph?.nodes[0]?.workerWaitMs).toBeUndefined();
  });

  it('keeps optional saved workflow name, session links, and message edges', () => {
    const frame = parseWorkflowFrame({
      ...firstFrame,
      meta: { ...firstFrame.meta, name: 'audit-module' },
      snapshot: {
        ...firstFrame.snapshot,
        nodes: [
          {
            ...firstFrame.snapshot!.nodes[0],
            id: 'n10',
            kind: 'session',
            turns: 2,
            session: null,
          },
          {
            ...firstFrame.snapshot!.nodes[1],
            id: 'n11',
            kind: 'turn',
            turns: 1,
            session: 'n10',
          },
        ],
        edges: [{ from: 'n10', to: 'n11', kind: 'message', count: 3 }],
      },
    });
    expect(frame?.meta.name).toBe('audit-module');
    expect(frame && 'snapshot' in frame && frame.snapshot.nodes[1]?.session).toBe('n10');
    expect(frame && 'snapshot' in frame && frame.snapshot.edges).toEqual([
      { from: 'n10', to: 'n11', count: 3 },
    ]);
  });

  it('parses decimal string costs from signed card graphs', () => {
    const graph = parseWorkflowRunGraph({
      ...firstFrame.snapshot,
      nodes: [
        {
          ...firstFrame.snapshot!.nodes[0],
          usage: { input_tokens: 100, output_tokens: 20, tool_calls: 1, cost_usd: '0.000096' },
        },
      ],
    });
    expect(graph?.nodes[0]?.usage?.costUsd).toBeCloseTo(0.000096, 8);
  });

  it('keeps the frame and drops a malformed node, group, or edge row', () => {
    const validNode = firstFrame.snapshot!.nodes[0];
    const frame = parseWorkflowFrame({
      ...firstFrame,
      snapshot: {
        ...firstFrame.snapshot,
        nodes: [{ id: 7 }, validNode],
        groups: [{ id: 9 }, ...firstFrame.snapshot!.groups],
        edges: [
          { from: 'n1', to: 2, count: 1 },
          { from: 'n2', to: 'n3', kind: 'message', count: 2 },
        ],
      },
    });
    expect(frame && 'snapshot' in frame && frame.snapshot.nodes).toHaveLength(1);
    expect(frame && 'snapshot' in frame && frame.snapshot.groups).toHaveLength(1);
    expect(frame && 'snapshot' in frame && frame.snapshot.edges).toHaveLength(1);
  });

  it('accepts a meta-only empty delta and a counts-only snapshot', () => {
    const metaOnly = parseWorkflowFrame({ ...secondFrame, delta: {} });
    expect(metaOnly && 'delta' in metaOnly).toBe(true);
    const countsOnly = parseWorkflowFrame({
      ...fourthFrame,
      snapshot: {
        phases: [],
        groups: [],
        nodes: [],
        edges: [],
        omitted: {
          queued: 1000,
          running: 0,
          waiting: 0,
          completed: 0,
          failed: 0,
          edges: 0,
          groups: 2,
          phases: 1,
          log: 3,
        },
        log: [],
      },
    });
    expect(countsOnly && 'snapshot' in countsOnly && countsOnly.snapshot.omitted.queued).toBe(1000);
  });

  it.each([
    {},
    { ...firstFrame, run: 'x' },
    { ...firstFrame, meta: null },
    { ...firstFrame, sid: 5 },
    { ...firstFrame, v: 2 },
  ])('drops invalid frame %j', (content) => {
    expect(parseWorkflowFrame(content)).toBeNull();
  });

  it('applies deltas keeping untouched node references and capping log at 20 lines', () => {
    const snap = parseWorkflowFrame({
      ...firstFrame,
      snapshot: {
        ...firstFrame.snapshot,
        log: Array.from({ length: 20 }, (_, i) => `seed-${i}`),
      },
    });
    const delta1 = parseWorkflowFrame({
      ...secondFrame,
      delta: { ...secondFrame.delta, log_append: ['extra-20'] },
    });
    if (!snap || !('snapshot' in snap) || !delta1 || !('delta' in delta1)) {
      throw new Error('Expected fixture frames to parse');
    }
    const after1 = applyWorkflowRunDelta(snap.snapshot, delta1.delta);
    expect(after1.nodes[0]?.status).toBe('completed');
    expect(after1.nodes[1]).toBe(snap.snapshot.nodes[1]);
    expect(after1.groups[0]?.done).toBe(1);
    expect(after1.log).toHaveLength(20);
    expect(after1.log[0]).toBe('seed-1');
    expect(after1.log[19]).toBe('extra-20');
  });

  it('parses messages, omitted.messages, node.preview, and defaults for older backends', () => {
    const legacy = parseWorkflowFrame(firstFrame);
    expect(legacy && 'snapshot' in legacy && legacy.snapshot.messages).toEqual([]);
    expect(legacy && 'snapshot' in legacy && legacy.snapshot.omitted.messages).toBe(0);

    const frame = parseWorkflowFrame({
      ...firstFrame,
      snapshot: {
        ...firstFrame.snapshot,
        nodes: [
          {
            ...firstFrame.snapshot!.nodes[0],
            preview: 'Checked 12 files, 0 issues.',
          },
        ],
        messages: [
          { seq: -1, from: 'n1', from_name: 'a', to: 'n2', to_name: 'b', text: 'bad' },
          {
            seq: 1,
            from: null,
            from_name: 'script',
            to: 'n2',
            to_name: 'auditor',
            text: 'Start audit',
            sent_at: 1795389740,
          },
          {
            seq: 2,
            from: 'n2',
            from_name: 'auditor',
            to: 'n3',
            to_name: 'reviewer',
            text: 'Found 0 issues',
            sent_at: 1e20,
          },
        ],
        omitted: { ...firstFrame.snapshot!.omitted, messages: 7 },
      },
    });
    expect(frame && 'snapshot' in frame && frame.snapshot.nodes[0]?.preview).toBe(
      'Checked 12 files, 0 issues.'
    );
    expect(frame && 'snapshot' in frame && frame.snapshot.omitted.messages).toBe(7);
    expect(frame && 'snapshot' in frame && frame.snapshot.messages).toEqual([
      {
        seq: 1,
        from: null,
        fromName: 'script',
        to: 'n2',
        toName: 'auditor',
        text: 'Start audit',
        sentAt: 1795389740,
      },
      {
        seq: 2,
        from: 'n2',
        fromName: 'auditor',
        to: 'n3',
        toName: 'reviewer',
        text: 'Found 0 issues',
        sentAt: null,
      },
    ]);
  });

  it('merges messages_append deduplicating by seq and keeping the newest 50 messages', () => {
    const seed = Array.from({ length: 49 }, (_, i) => ({
      seq: i + 1,
      from: 'n2',
      from_name: 'a',
      to: 'n3',
      to_name: 'b',
      text: `msg-${i + 1}`,
      sent_at: 1795389740 + i,
    }));
    const snap = parseWorkflowFrame({
      ...firstFrame,
      snapshot: { ...firstFrame.snapshot, messages: seed },
    });
    const delta = parseWorkflowFrame({
      ...secondFrame,
      delta: {
        messages_append: [
          { seq: 49, from: 'n2', from_name: 'a', to: 'n3', to_name: 'b', text: 'msg-49-updated' },
          { seq: 51, from: 'n2', from_name: 'a', to: 'n3', to_name: 'b', text: 'msg-51' },
          { seq: 50, from: 'n2', from_name: 'a', to: 'n3', to_name: 'b', text: 'msg-50' },
        ],
      },
    });
    if (!snap || !('snapshot' in snap) || !delta || !('delta' in delta)) {
      throw new Error('Expected frames to parse');
    }
    const merged = applyWorkflowRunDelta(snap.snapshot, delta.delta);
    expect(merged.messages).toHaveLength(50);
    expect(merged.messages[0]?.seq).toBe(2);
    expect(merged.messages[47]).toMatchObject({ seq: 49, text: 'msg-49-updated' });
    expect(merged.messages[48]?.seq).toBe(50);
    expect(merged.messages[49]?.seq).toBe(51);
  });

  it('identifies live workflow run statuses', () => {
    expect(isLiveWorkflowRunStatus('starting')).toBe(true);
    expect(isLiveWorkflowRunStatus('running')).toBe(true);
    expect(isLiveWorkflowRunStatus('waiting')).toBe(true);
    expect(isLiveWorkflowRunStatus('completed')).toBe(false);
    expect(isLiveWorkflowRunStatus('failed')).toBe(false);
    expect(isLiveWorkflowRunStatus('cancelled')).toBe(false);
    expect(isLiveWorkflowRunStatus('interrupted')).toBe(false);
  });
});
