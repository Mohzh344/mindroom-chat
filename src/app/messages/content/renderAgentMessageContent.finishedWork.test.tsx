// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import React from 'react';
import { act, create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HTMLReactParserOptions } from 'html-react-parser';
import { MatrixEvent, type MatrixClient } from 'matrix-js-sdk';
import { MatrixClientProvider } from '../../matrix/hooks/useMatrixClient';
import {
  ExpandAllInitContext,
  ManualExpansionStateContext,
  clearBulkExpansionOverrides,
} from '../manualExpansionState';
import { ClientConfigProvider, type ClientConfig } from '../../config/useClientConfig';
import { renderAgentMessageContent } from './renderAgentMessageContent';
import { getDefaultStore } from 'jotai';
import { getSettings, settingsAtom } from '../../preferences/settings';
import { showToolCalls } from '../../../test/utils/showToolCalls';
import { LIVE_REASONING_KEY, LIVE_REASONING_SEGMENTS_KEY } from '../live/useLiveReplyContent';
import {
  InlineSecretRequestsContext,
  NO_INLINE_SECRET_REQUESTS,
  createDrawnSecretRequests,
  type InlineSecretRequestPlan,
} from '../inlineSecretRequests';
import { ToolCallMessageContext } from '../agent-run/toolCallStatus';
import { MINDROOM_THINKING_PLACEHOLDER_BODY } from '../../matrix/protocol/thinkingPlaceholder';

// The folded work shows its tool calls once open, so these tests show them.
beforeEach(showToolCalls);

// The real RenderBody and its memo, under an MText that passes the formatted body.
vi.mock('./MsgTypeRenderers', async () => {
  return {
    MEmote: () => null,
    MNotice: () => null,
    MText: ({ content, renderBody, renderAfterBody }: any) =>
      React.createElement(
        'div',
        null,
        renderBody({ body: content.body, customBody: content.formatted_body }),
        renderAfterBody
      ),
  };
});
vi.mock('./RenderBody', async () => {
  const { RenderBody } = await import('./RenderBody');
  return {
    RenderBody,
  };
});
vi.mock('./BrokenContent', async () => {
  return {
    BrokenContent: () => null,
  };
});

vi.mock('./FallbackContent', () => ({ MessageEmptyContent: () => null }));

vi.mock('../html/react-custom-html-parser', () => ({
  renderTextWithLatex: (text: string) => text,
}));

vi.mock('../agent-run/StreamingIndicator', () => ({ renderStreamingIndicator: () => null }));
vi.mock('../thread-summary/ThreadSummaryCard', () => ({ ThreadSummaryCard: () => null }));
vi.mock('../../approvals/ToolApprovalCard', () => ({ ToolApprovalCard: () => null }));
vi.mock('../../approvals/SecretRequestLine', () => ({ SecretRequestLine: () => 'secret line' }));
vi.mock('./PasteAttachmentContent', () => ({ PasteAttachmentContent: () => null }));
vi.mock('../agent-run/ThinkingPlaceholder', () => ({ ThinkingPlaceholder: () => null }));
vi.mock('../question/QuestionCard', () => ({
  QuestionCard: () => React.createElement('div', { 'data-question-card': true }, 'question card'),
}));
const sidecarHydrations = vi.hoisted(() => new Map<string, Record<string, unknown>>());
vi.mock('../../event-store/cache/attachmentRepository', () => ({
  hydrateCachedLongText: async (
    _mx: unknown,
    source: { mxcUri?: string; previewContent: Record<string, unknown> }
  ) => (source.mxcUri ? sidecarHydrations.get(source.mxcUri) : undefined) ?? source.previewContent,
}));

vi.mock('../../approvals/ApprovalArgumentFields.css', () => ({
  Arguments: 'Arguments',
  Fields: 'Fields',
  Key: 'Key',
  Value: 'Value',
  Clamped: 'Clamped',
  Scalar: 'Scalar',
  Code: 'Code',
  Toggle: 'Toggle',
  Count: 'Count',
}));

vi.mock('../agent-run/Reasoning.css', () => ({
  Reasoning: 'Reasoning',
  Line: 'Line',
  Toggle: 'Toggle',
  CogRow: 'CogRow',
  CollapseEnd: 'CollapseEnd',
  Label: 'Label',
  Chevron: 'Chevron',
  Segment: 'Segment',
  Rail: 'Rail',
  Body: 'Body',
  ActivityCode: 'ActivityCode',
  Bulb: 'Bulb',
  BulbIcon: 'BulbIcon',
}));
vi.mock('../agent-run/OutlineComet.css', () => ({ Outline: 'Outline' }));
vi.mock('../agent-run/ToolCallsFold.css', () => ({ CogRipple: 'CogRipple' }));
vi.mock('../html/HtmlBlocks.css', () => ({
  Block: 'Block',
  BlockBody: 'BlockBody',
  BlockChevron: 'BlockChevron',
  BlockHeader: 'BlockHeader',
  BlockHeaderMeta: 'BlockHeaderMeta',
  PasteMarkerBadge: 'PasteMarkerBadge',
  PasteMarkerBadgeMeta: 'PasteMarkerBadgeMeta',
}));

vi.mock('../../ui/PendingSendIndicator.css', () => ({ Container: 'PendingSendIndicator' }));

vi.mock('../agent-run/TranscribingPlaceholder.css', () => ({
  Placeholder: 'TranscribingPlaceholder',
  Text: 'TranscribingText',
  Wave: 'TranscribingWave',
  WaveBar: 'TranscribingWaveBar',
}));

const htmlReactParserOptions: HTMLReactParserOptions = {};
const linkifyOpts = {};

const marker = (name: string, index: number) => `<p>🔧 <code>${name}</code> [${index}]</p>`;

const toolTrace = (...toolNames: string[]) => ({
  version: 2,
  events: toolNames.map((name, index) => ({
    type: 'tool_call_completed',
    tool_name: name,
    tool_call_id: `call_${index + 1}`,
  })),
});

/** The work of a reply that searched and read a file: its notes and calls. */
const WORK = `<p>Let me look.</p>${marker('web_search', 1)}<p>Now the file.</p>${marker(
  'read_file',
  2
)}`;
const BODY =
  'Let me look.\n\n🔧 `web_search` [1]\n\nNow the file.\n\n🔧 `read_file` [2]\n\nThe answer.';

/** A reply that searched, read a file, then answered. */
const reply = (
  status: string | undefined,
  html = `${WORK}<p>The answer.</p>`
): Record<string, unknown> => ({
  msgtype: 'm.text',
  body: BODY,
  format: 'org.matrix.custom.html',
  formatted_body: html,
  'io.mindroom.tool_trace': toolTrace('web_search', 'read_file'),
  ...(status === undefined ? {} : { 'io.mindroom.ai_run': { version: 1, status } }),
});

// Sent, then last edited 2 min 13 s later.
const mEvent = new MatrixEvent({
  event_id: '$reply',
  type: 'm.room.message',
  room_id: '!room:example.org',
  sender: '@agent:example.org',
  origin_server_ts: 1_000_000,
  content: {},
});
vi.spyOn(mEvent, 'replacingEvent').mockReturnValue(
  new MatrixEvent({ origin_server_ts: 1_133_000 })
);

// Each test shows a reply of its own.
let replyCount = 0;
let replyId = '$reply';

let renderer: ReactTestRenderer | undefined;
let manualExpansionState = new Map<string, boolean>();
const mockMx = { getUserId: () => '@reader:example.org' } as unknown as MatrixClient;
// The deployment's configuration, as a test sets it.
let clientConfig: ClientConfig = {};
const render = (
  content: Record<string, unknown>,
  fromMindroomAgent = true,
  highlightRegex?: RegExp,
  secrets: InlineSecretRequestPlan = NO_INLINE_SECRET_REQUESTS,
  expandAllInit?: boolean
) =>
  act(() => {
    const msgType = typeof content.msgtype === 'string' ? content.msgtype : 'm.text';
    const tree = (
      <MatrixClientProvider value={mockMx}>
        <ExpandAllInitContext.Provider value={expandAllInit}>
          <ManualExpansionStateContext.Provider value={manualExpansionState}>
            <ClientConfigProvider value={clientConfig}>
              <InlineSecretRequestsContext value={secrets}>
                <ToolCallMessageContext value={{ eventId: replyId, roomId: '!room:example.org' }}>
                  {renderAgentMessageContent({
                    mEvent,
                    eventId: replyId,
                    fromMindroomAgent,
                    highlightRegex,
                    displayName: 'Agent',
                    msgType,
                    content,
                    htmlReactParserOptions,
                    linkifyOpts,
                  })}
                </ToolCallMessageContext>
              </InlineSecretRequestsContext>
            </ClientConfigProvider>
          </ManualExpansionStateContext.Provider>
        </ExpandAllInitContext.Provider>
      </MatrixClientProvider>
    );
    if (renderer) renderer.update(tree);
    else renderer = create(tree);
  });
const text = () => JSON.stringify(renderer?.toJSON());
const textOf = (node: ReactTestInstance | string): string =>
  typeof node === 'string' ? node : node.children.map(textOf).join('');
const firstParagraph = () =>
  renderer!.root.find((node) => node.type === 'p' && textOf(node) === 'Let me look.');
const reasoningToggle = () =>
  renderer!.root.find((node) => node.type === 'button' && textOf(node).startsWith('Thinking'));
const workedRow = () =>
  renderer!.root.find((node) => node.type === 'button' && textOf(node).startsWith('Worked'));
const toolCalls = () =>
  renderer?.root
    .findAll((node) => node.props.className === 'activity-detail')
    .map((node) => node.children.join(''));

describe('finished agent work', () => {
  beforeEach(() => {
    replyCount += 1;
    replyId = `$reply${replyCount}`;
    manualExpansionState = new Map<string, boolean>();
    sidecarHydrations.clear();
  });

  afterEach(() => {
    act(() => renderer?.unmount());
    renderer = undefined;
    clientConfig = {};
  });

  it('folds the work of a finished reply and keeps its answer', () => {
    render(reply('completed'));

    expect(text()).toContain('Worked for 2m 13s');
    expect(text()).toContain('The answer.');
    expect(text()).not.toContain('Let me look.');
    expect(text()).not.toContain('Now the file.');
    expect(toolCalls()).toEqual([]);
  });

  it("keeps a link of the deployment's extra scheme in the folded answer", () => {
    clientConfig = { messageRendering: { additionalAllowedUriSchemes: ['obsidian'] } };
    const link = '<a href="obsidian://open?vault=Notes">Open notes</a>';
    render(reply('completed', `${WORK}<p>The answer: ${link}</p>`));

    expect(text()).not.toContain('Let me look.');
    const anchor = renderer!.root.find((node) => node.type === 'a');
    expect(anchor.props.href).toBe('obsidian://open?vault=Notes');
  });

  it('shows the work in place when the row is clicked', () => {
    render(reply('cached'));
    act(() => {
      workedRow().props.onClick();
    });

    expect(workedRow().props['aria-expanded']).toBe(true);
    expect(text()).toContain('Let me look.');
    expect(text()).toContain('Now the file.');
    expect(toolCalls()).toEqual(['web_search', 'read_file']);
    expect(text()).toContain('The answer.');
  });

  it.each([[undefined], ['streaming'], ['error'], ['cancelled']])(
    'does not fold a reply whose run status is %s',
    (status) => {
      render(reply(status));

      expect(text()).not.toContain('Worked');
      expect(text()).toContain('Let me look.');
      expect(toolCalls()).toEqual(['web_search', 'read_file']);
    }
  );

  it('does not fold a reply without tool calls', () => {
    render(reply('completed', '<p>Just an answer.</p>'));

    expect(text()).not.toContain('Worked');
    expect(text()).toContain('Just an answer.');
  });

  it('does not fold a reply that ends in a tool call', () => {
    render(reply('completed', `<p>Let me look.</p>${marker('web_search', 1)}`));

    expect(text()).not.toContain('Worked');
    expect(text()).toContain('Let me look.');
  });

  it('does not fold a reply whose work is only reasoning and tool calls', () => {
    render({
      ...reply(
        'completed',
        `${marker('web_search', 1)}${marker('read_file', 2)}<p>The answer.</p>`
      ),
      body: '🔧 `web_search` [1]\n\n🔧 `read_file` [2]\n\nThe answer.',
      'io.mindroom.reasoning': {
        text: 'Which source is newest?',
        duration_ms: 4000,
        segments: [{ start: 0, after_tool: 0, duration_ms: 4000 }],
      },
    });

    expect(text()).not.toContain('Worked');
    expect(text()).toContain('Thought for 4 s');
    // Calls in a row draw as one group.
    expect(toolCalls()).toEqual(['web_search, read_file']);
    expect(text()).toContain('The answer.');
  });

  it('does not fold a message from someone other than a MindRoom agent', () => {
    render(reply('completed'), false);

    expect(text()).not.toContain('Worked');
    expect(text()).toContain('Let me look.');
  });

  it('keeps the work open while a secret request of its calls waits, and folds it once done', () => {
    const waiting = { ...NO_INLINE_SECRET_REQUESTS, waitingReplyIds: new Set([replyId]) };
    render(reply('completed'), true, undefined, waiting);
    expect(text()).not.toContain('Worked');
    expect(text()).toContain('Now the file.');

    render(reply('completed'), true, undefined, NO_INLINE_SECRET_REQUESTS);
    expect(text()).toContain('Worked for 2m 13s');
  });

  it('leaves a done secret request of the folded work its row, but while the work shows its line', () => {
    const drawn = createDrawnSecretRequests();
    const call = {
      eventId: '$card',
      agentUserId: '@agent:example.org',
      request: {
        kind: 'temporary' as const,
        requestId: 'req-1',
        requesterId: '@alice:example.org',
        env: 'EXAMPLE_TOKEN',
        keep: { memory: 900 },
        kept: 'memory' as const,
        reason: 'To deploy the demo app',
        status: 'saved' as const,
        expiresAt: 0,
      },
    };
    const done = {
      ...NO_INLINE_SECRET_REQUESTS,
      byReply: new Map([[replyId, new Map([['call_2', call]])]]),
      drawn,
    };

    const asked = {
      ...reply('completed'),
      'io.mindroom.tool_trace': toolTrace('web_search', 'request_temporary_secret'),
    };
    render(asked, true, undefined, done);
    expect(text()).toContain('Worked for 2m 13s');
    expect(text()).not.toContain('secret line');
    expect([...drawn.getIds()]).toEqual([]);

    act(() => {
      workedRow().props.onClick();
    });
    expect(text()).toContain('secret line');
    expect([...drawn.getIds()]).toEqual(['$card']);

    act(() => {
      workedRow().props.onClick();
    });
    // The work folds back before it leaves.
    act(() => {
      const work = renderer!.root.findByProps({ 'data-motion': 'closing' });
      work.props.onAnimationEnd({ target: work, currentTarget: work });
    });
    expect(text()).not.toContain('secret line');
    expect([...drawn.getIds()]).toEqual([]);
  });

  it('folds a reply once it finishes on screen', () => {
    render(reply('streaming'));
    expect(text()).not.toContain('Worked');

    render(reply('completed'));
    expect(text()).toContain('Worked for 2m 13s');
    expect(text()).not.toContain('Let me look.');
  });

  it('folds a finished reply of one tool call and a short answer', () => {
    render({
      ...reply('completed', `<p>Let me look.</p>${marker('web_search', 1)}<p>Done.</p>`),
      'io.mindroom.tool_trace': toolTrace('web_search'),
    });
    expect(text()).toContain('Worked for 2m 13s');
    expect(text()).not.toContain('Let me look.');
    expect(text()).toContain('Done.');

    act(() => {
      workedRow().props.onClick();
    });
    expect(text()).toContain('Let me look.');
    expect(toolCalls()).toEqual(['web_search']);
  });

  it('renders the downloaded answer of a completed long-text reply', async () => {
    const url = 'mxc://example.org/completed-reply';
    sidecarHydrations.set(url, reply(undefined));
    await act(async () => {
      render({
        msgtype: 'm.file',
        body: 'Response preview',
        url,
        'io.mindroom.stream_status': 'completed',
        'io.mindroom.long_text': { version: 2, encoding: 'matrix_event_content_json' },
      });
    });
    expect(text()).toContain('The answer.');
  });

  it('folds the work while the cog hides the tool calls', () => {
    getDefaultStore().set(settingsAtom, { ...getSettings(), showToolCalls: false });
    render({
      ...reply('completed', `<p>Let me look.</p>${marker('web_search', 1)}<p>Done.</p>`),
      'io.mindroom.tool_trace': toolTrace('web_search'),
    });
    expect(text()).toContain('Worked for 2m 13s');
    expect(text()).not.toContain('Let me look.');
    expect(text()).toContain('Done.');
  });

  it('does not fold a reply that search highlights', () => {
    render(reply('completed'), true, /answer/gi);

    expect(text()).not.toContain('Worked');
    expect(text()).toContain('Let me look.');
  });

  it('keeps a reply that ends in a tool call in place when it finishes on screen', () => {
    const html = `<p>Let me look.</p>${marker('web_search', 1)}`;
    render(reply('streaming', html));
    const before = firstParagraph();

    render(reply('completed', html));
    expect(text()).not.toContain('Worked');
    expect(firstParagraph()).toBe(before);
  });

  it('keeps the reasoning and body in place as the first tool call streams in', () => {
    const streaming = (body: string, html?: string) => ({
      ...reply('streaming', html),
      body,
      ...(html === undefined ? { formatted_body: undefined, format: undefined } : {}),
      [LIVE_REASONING_KEY]: 'Considering the question.',
    });

    render(streaming(MINDROOM_THINKING_PLACEHOLDER_BODY));
    // The bulb starts closed; the reader opens it.
    act(() => {
      reasoningToggle().props.onClick();
    });
    expect(reasoningToggle().props['aria-expanded']).toBe(true);

    // Two blocks: the parser keys the blocks of a body with more than one, so the first block of
    // any reply mounts again as its second arrives.
    const blocks = '<p>Let me look.</p><p>Searching.</p>';
    render(streaming('Let me look. Searching.', blocks));
    expect(reasoningToggle().props['aria-expanded']).toBe(true);
    const before = firstParagraph();

    render(streaming('Let me look. Searching.', `${blocks}${marker('web_search', 1)}`));
    expect(reasoningToggle().props['aria-expanded']).toBe(true);
    // Compared as a boolean: a failed toBe would print the whole fiber tree.
    expect(firstParagraph() === before).toBe(true);
    expect(toolCalls()).toEqual(['web_search']);
  });

  it('keeps every reasoning segment inside the folded work, and none in the answer', () => {
    const first = 'Which source is newest?';
    const last = 'The file settles it.';
    render({
      ...reply('completed'),
      'io.mindroom.reasoning': {
        text: `${first}\n\n${last}`,
        duration_ms: 9000,
        segments: [
          { start: 0, after_tool: 0, duration_ms: 4000 },
          // After the last tool call, right before the answer.
          { start: first.length + 2, after_tool: 2, duration_ms: 5000 },
        ],
      },
    });
    expect(text()).not.toContain('Thought for');

    act(() => {
      workedRow().props.onClick();
    });
    const bulb = renderer!.root.find(
      (node) => node.type === 'button' && textOf(node) === 'Thought for 9 s'
    );
    expect(text()).not.toContain(first);
    act(() => {
      bulb.props.onClick();
    });

    // The row's own element holds the work; the answer follows it.
    const work = workedRow().parent!;
    const segments = renderer!.root.findAll(
      (node) => node.type === 'div' && node.props.className === 'Segment'
    );
    expect(segments.map((segment) => textOf(segment).replace(/\n/g, ''))).toEqual([
      `Thought for 4 s${first}Hide thinking`,
      `Thought for 5 s${last}Hide thinking`,
    ]);
    const inWork = (node: ReactTestInstance | null): boolean =>
      !!node && (node === work || inWork(node.parent));
    expect(segments.map((segment) => inWork(segment))).toEqual([true, true]);
    const answer = renderer!.root.find(
      (node) => node.type === 'p' && textOf(node).startsWith('The answer.')
    );
    expect(inWork(answer)).toBe(false);
    // In the order it happened: the last thought after the last tool call, before the answer.
    const order = [first, 'web_search', 'read_file', last, 'The answer.'].map((part) =>
      text().indexOf(part)
    );
    expect(order).not.toContain(-1);
    expect(order).toEqual([...order].sort((a, b) => a - b));
  });

  it('keeps thinking, tool run, and finished work open across sidecar, trailing text, question, completion, and remount', async () => {
    const toolRunButtons = () =>
      renderer!.root.findAll(
        (node) => node.type === 'button' && textOf(node).includes('web_search')
      );
    const baseStreaming = (extra: Record<string, unknown> = {}) => ({
      ...reply('streaming', `<p>Let me look.</p>${marker('web_search', 1)}`),
      'io.mindroom.tool_trace': toolTrace('web_search'),
      [LIVE_REASONING_KEY]: 'Checking the sources.',
      ...extra,
    });

    render(baseStreaming());
    act(() => {
      reasoningToggle().props.onClick();
      toolRunButtons()[0]!.props.onClick();
    });
    expect(reasoningToggle().props['aria-expanded']).toBe(true);
    expect(toolRunButtons()[0]!.props['aria-expanded']).toBe(true);

    // Transition to an m.file long-text sidecar checkpoint and hydrate it.
    const sidecarUrl = 'mxc://example.org/streaming-checkpoint-1';
    const hydratedSidecar = baseStreaming();
    sidecarHydrations.set(sidecarUrl, hydratedSidecar);
    await act(async () => {
      render({
        msgtype: 'm.file',
        body: 'Let me look.',
        url: sidecarUrl,
        'io.mindroom.ai_run': { version: 1, status: 'streaming' },
        'io.mindroom.long_text': { version: 2, encoding: 'matrix_event_content_json' },
        [LIVE_REASONING_KEY]: 'Checking the sources.',
      });
      await Promise.resolve();
    });
    expect(reasoningToggle().props['aria-expanded']).toBe(true);
    expect(toolRunButtons()[0]!.props['aria-expanded']).toBe(true);

    // Live frame returns over the sidecar with trailing text inside the marker paragraph.
    render(
      baseStreaming({
        formatted_body: '<p>Let me look.</p><p>🔧 <code>web_search</code> [1]<br/>After call</p>',
      })
    );
    expect(reasoningToggle().props['aria-expanded']).toBe(true);
    expect(toolRunButtons()[0]!.props['aria-expanded']).toBe(true);

    // Trailing text disappears and an interactive question appears on the reply.
    render(
      baseStreaming({
        'io.mindroom.interactive': {
          question_text: 'Continue?',
          options: { '✅': 'yes', '1': 'yes' },
          option_labels: { '✅': 'Yes', '1': 'Yes' },
        },
      })
    );
    expect(
      renderer!.root.findAll((node) => node.props['data-question-card'] === true)
    ).toHaveLength(1);
    expect(reasoningToggle().props['aria-expanded']).toBe(true);
    expect(toolRunButtons()[0]!.props['aria-expanded']).toBe(true);

    // Stream completes: Worked for X stays open with thinking and tool run still open.
    const completed = {
      ...reply('completed'),
      'io.mindroom.reasoning': {
        text: 'Checking the sources.',
        duration_ms: 4000,
        segments: [{ start: 0, after_tool: 0, duration_ms: 4000 }],
      },
    };
    render(completed);
    expect(workedRow().props['aria-expanded']).toBe(true);
    const thoughtToggle = () =>
      renderer!.root.find((node) => node.type === 'button' && textOf(node).startsWith('Thought'));
    expect(thoughtToggle().props['aria-expanded']).toBe(true);
    expect(toolRunButtons()[0]!.props['aria-expanded']).toBe(true);

    // Virtualization unmount + remount preserves all three open disclosures.
    act(() => renderer?.unmount());
    renderer = undefined;
    render(completed);
    expect(workedRow().props['aria-expanded']).toBe(true);
    expect(thoughtToggle().props['aria-expanded']).toBe(true);
    expect(toolRunButtons()[0]!.props['aria-expanded']).toBe(true);
  });

  it('still folds finished work when the reader opened and then closed thinking before completion', () => {
    render({
      ...reply('streaming'),
      [LIVE_REASONING_KEY]: 'Initial thought.',
    });
    act(() => {
      reasoningToggle().props.onClick();
    });
    expect(reasoningToggle().props['aria-expanded']).toBe(true);

    act(() => {
      reasoningToggle().props.onClick();
    });
    expect(reasoningToggle().props['aria-expanded']).toBe(false);

    render(reply('completed'));
    expect(workedRow().props['aria-expanded']).toBe(false);
    expect(text()).not.toContain('Let me look.');
  });

  it('keeps both halves of an open tool run open when opening thinking splits it', () => {
    const html = `${marker('web_search', 1)}${marker('read_file', 2)}`;
    render({
      ...reply('streaming', html),
      [LIVE_REASONING_KEY]: 'First thought.\n\nSecond thought.',
      [LIVE_REASONING_SEGMENTS_KEY]: [
        { start: 0, after_tool: 0 },
        { start: 16, after_tool: 1 },
      ],
    });
    const runButtons = () =>
      renderer!.root.findAll(
        (node) =>
          node.type === 'button' &&
          (textOf(node).includes('web_search') || textOf(node).includes('read_file'))
      );

    expect(runButtons()).toHaveLength(1);
    act(() => {
      runButtons()[0]!.props.onClick();
    });
    expect(runButtons()[0]!.props['aria-expanded']).toBe(true);

    // Opening thinking introduces splitAfter=1, splitting [1, 2] into [1] and [2].
    act(() => {
      reasoningToggle().props.onClick();
    });
    const splitRuns = runButtons();
    expect(splitRuns).toHaveLength(2);
    expect(splitRuns[0]!.props['aria-expanded']).toBe(true);
    expect(splitRuns[1]!.props['aria-expanded']).toBe(true);
  });

  it('keeps merged tool run open when only the second split call was expanded before closing thinking', () => {
    const html = `${marker('web_search', 1)}${marker('read_file', 2)}`;
    render({
      ...reply('streaming', html),
      [LIVE_REASONING_KEY]: 'First thought.\n\nSecond thought.',
      [LIVE_REASONING_SEGMENTS_KEY]: [
        { start: 0, after_tool: 0 },
        { start: 16, after_tool: 1 },
      ],
    });
    const runButtons = () =>
      renderer!.root.findAll(
        (node) =>
          node.type === 'button' &&
          (textOf(node).includes('web_search') || textOf(node).includes('read_file'))
      );

    // Open thinking first so [1] and [2] render as separate tool groups.
    act(() => {
      reasoningToggle().props.onClick();
    });
    const splitRuns = runButtons();
    expect(splitRuns).toHaveLength(2);
    expect(splitRuns[0]!.props['aria-expanded']).toBe(false);
    expect(splitRuns[1]!.props['aria-expanded']).toBe(false);

    // Expand only the second call, leaving the first closed.
    act(() => {
      splitRuns[1]!.props.onClick();
    });
    expect(runButtons()[0]!.props['aria-expanded']).toBe(false);
    expect(runButtons()[1]!.props['aria-expanded']).toBe(true);

    // Closing thinking merges [1] and [2] back onto tool 1's mounted ThreadActivity: it must stay open.
    act(() => {
      reasoningToggle().props.onClick();
    });
    const mergedRuns = runButtons();
    expect(mergedRuns).toHaveLength(1);
    expect(mergedRuns[0]!.props['aria-expanded']).toBe(true);
  });

  it('mounts FinishedWorkFold open when a reply finishes offscreen after thinking was opened, and respects explicit collapse', () => {
    const renderInThread = (content: Record<string, unknown>) =>
      render(content, true, undefined, NO_INLINE_SECRET_REQUESTS, false);

    renderInThread({
      ...reply('streaming'),
      [LIVE_REASONING_KEY]: 'Checking the sources.',
    });
    act(() => {
      reasoningToggle().props.onClick();
    });
    expect(reasoningToggle().props['aria-expanded']).toBe(true);

    // Unmount before completion (row scrolled offscreen in a virtualized thread with expandAllInit=false).
    act(() => renderer?.unmount());
    renderer = undefined;

    // Remount after the reply has completed offscreen.
    const completed = {
      ...reply('completed'),
      'io.mindroom.reasoning': {
        text: 'Checking the sources.',
        duration_ms: 4000,
        segments: [{ start: 0, after_tool: 0, duration_ms: 4000 }],
      },
    };
    renderInThread(completed);
    expect(workedRow().props['aria-expanded']).toBe(true);
    const thoughtToggle = () =>
      renderer!.root.find((node) => node.type === 'button' && textOf(node).startsWith('Thought'));
    expect(thoughtToggle().props['aria-expanded']).toBe(true);

    // Explicitly collapsing Worked for X is remembered across a subsequent unmount and remount.
    act(() => {
      workedRow().props.onClick();
    });
    expect(workedRow().props['aria-expanded']).toBe(false);

    act(() => renderer?.unmount());
    renderer = undefined;
    renderInThread(completed);
    expect(workedRow().props['aria-expanded']).toBe(false);
  });

  it('folds finished work when only a collapsed tool group has an expanded result, and remembers the result on reopen', () => {
    const traceWithResult = {
      version: 2,
      events: [
        {
          type: 'tool_call_completed',
          tool_name: 'web_search',
          tool_call_id: 'call_1',
          result_preview: 'Found 42 matches',
        },
        {
          type: 'tool_call_completed',
          tool_name: 'read_file',
          tool_call_id: 'call_2',
        },
      ],
    };
    const searchRunButton = () =>
      renderer!.root.find((node) => node.type === 'button' && textOf(node).includes('web_search'));
    const resultButton = () =>
      renderer!.root.find((node) => node.type === 'button' && textOf(node) === 'Found 42 matches');

    render({
      ...reply('streaming'),
      'io.mindroom.tool_trace': traceWithResult,
    });

    // Expand tool group 1, expand its result, then collapse tool group 1 so nothing is visibly open.
    act(() => {
      searchRunButton().props.onClick();
    });
    expect(searchRunButton().props['aria-expanded']).toBe(true);
    expect(resultButton().props['aria-expanded']).toBe(false);

    act(() => {
      resultButton().props.onClick();
    });
    expect(resultButton().props['aria-expanded']).toBe(true);

    act(() => {
      searchRunButton().props.onClick();
    });
    expect(searchRunButton().props['aria-expanded']).toBe(false);

    // Reply completes: FinishedWorkFold should fold closed because the result is hidden inside the closed tool group.
    render({
      ...reply('completed'),
      'io.mindroom.tool_trace': traceWithResult,
    });
    expect(workedRow().props['aria-expanded']).toBe(false);

    // Reopening Worked for X and the tool group still remembers the expanded tool result.
    act(() => {
      workedRow().props.onClick();
    });
    expect(workedRow().props['aria-expanded']).toBe(true);
    act(() => {
      searchRunButton().props.onClick();
    });
    expect(searchRunButton().props['aria-expanded']).toBe(true);
    expect(resultButton().props['aria-expanded']).toBe(true);
  });

  it('keeps a finished reply closed across remount after Collapse All even with open thinking and tools, and restores them on reopen', () => {
    const completed = {
      ...reply('completed'),
      'io.mindroom.reasoning': {
        text: 'Checking the sources.',
        duration_ms: 4000,
        segments: [{ start: 0, after_tool: 0, duration_ms: 4000 }],
      },
    };
    const renderWithExpandAll = (expandAllInit: boolean | undefined) =>
      render(completed, true, undefined, NO_INLINE_SECRET_REQUESTS, expandAllInit);
    const thoughtToggle = () =>
      renderer!.root.find((node) => node.type === 'button' && textOf(node).startsWith('Thought'));
    const searchRunButton = () =>
      renderer!.root.find((node) => node.type === 'button' && textOf(node).includes('web_search'));

    renderWithExpandAll(false);
    expect(workedRow().props['aria-expanded']).toBe(false);

    // Room Expand All opens the finished work; the reader opens thinking and a tool inside it.
    clearBulkExpansionOverrides(manualExpansionState);
    renderWithExpandAll(true);
    expect(workedRow().props['aria-expanded']).toBe(true);
    act(() => {
      thoughtToggle().props.onClick();
      searchRunButton().props.onClick();
    });
    expect(thoughtToggle().props['aria-expanded']).toBe(true);
    expect(searchRunButton().props['aria-expanded']).toBe(true);

    // Room Collapse All clears outer overrides and collapses the finished work.
    clearBulkExpansionOverrides(manualExpansionState);
    renderWithExpandAll(false);
    expect(workedRow().props['aria-expanded']).toBe(false);

    // Scrolling offscreen and back must keep Worked for X closed.
    act(() => renderer?.unmount());
    renderer = undefined;
    renderWithExpandAll(false);
    expect(workedRow().props['aria-expanded']).toBe(false);

    // Manually opening Worked for X restores the previously unfolded thinking and tool.
    act(() => {
      workedRow().props.onClick();
    });
    expect(workedRow().props['aria-expanded']).toBe(true);
    expect(thoughtToggle().props['aria-expanded']).toBe(true);
    expect(searchRunButton().props['aria-expanded']).toBe(true);
  });

  it('folds finished work when the reader scrolled out and back while streaming and then closed thinking before completion', () => {
    const renderInThread = (content: Record<string, unknown>) =>
      render(content, true, undefined, NO_INLINE_SECRET_REQUESTS, false);
    const streaming = {
      ...reply('streaming'),
      [LIVE_REASONING_KEY]: 'Checking the sources.',
    };

    renderInThread(streaming);
    act(() => {
      reasoningToggle().props.onClick();
    });
    expect(reasoningToggle().props['aria-expanded']).toBe(true);

    // Scroll offscreen while streaming (snapshots open disclosure), then scroll back still streaming.
    act(() => renderer?.unmount());
    renderer = undefined;
    renderInThread(streaming);
    expect(reasoningToggle().props['aria-expanded']).toBe(true);

    // Reader closes thinking before the reply finishes.
    act(() => {
      reasoningToggle().props.onClick();
    });
    expect(reasoningToggle().props['aria-expanded']).toBe(false);

    renderInThread(reply('completed'));
    expect(workedRow().props['aria-expanded']).toBe(false);
  });
});
