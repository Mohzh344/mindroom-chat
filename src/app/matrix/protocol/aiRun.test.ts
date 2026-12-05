import { describe, expect, it } from 'vitest';
import {
  getAiRunInfo,
  parseAiRunError,
  hasTerminalStreamMetadata,
  isAiRunStreaming,
  isFinishedAgentReply,
  readOwnStreamStatus,
  readReplyPhase,
  withoutAiRunCost,
} from './aiRun';
import { STREAM_STATUS_TS_KEY } from './editMetadata';

describe('reply lifecycle metadata', () => {
  // Each row crosses a stream status with a running, terminal, status-less and absent run.
  const runs = [
    { version: 1, status: 'running' },
    { version: 1, status: 'cached' },
    { version: 1 },
    undefined,
  ];

  it.each([
    ['own active', 'streaming', false, ['live', 'live', 'live', 'live']],
    ['own terminal', 'completed', false, ['ended', 'ended', 'ended', 'ended']],
    ['own pause', 'approval_pending', false, ['paused', 'paused', 'paused', 'paused']],
    ['borrowed active', 'streaming', true, ['live', 'ended', 'live', 'live']],
    ['borrowed terminal', 'completed', true, ['live', 'ended', 'ended', 'ended']],
    ['borrowed pause', 'approval_pending', true, ['live', 'ended', 'paused', 'paused']],
    ['record active', { state: 'streaming' }, false, ['live', 'live', 'live', 'live']],
    ['record terminal', { status: 'cancelled' }, false, ['ended', 'ended', 'ended', 'ended']],
    [
      'record pause',
      { status: 'approval_pending' },
      false,
      ['paused', 'paused', 'paused', 'paused'],
    ],
    ['no stream status', undefined, false, ['live', 'ended', undefined, undefined]],
    ['unknown stream status', 'future', false, ['live', 'ended', undefined, undefined]],
  ] as const)('reads the phase with %s', (_, status, borrowed, expected) => {
    const contents = runs.map((run) => ({
      'io.mindroom.ai_run': run,
      'io.mindroom.stream_status': status,
      ...(borrowed ? { [STREAM_STATUS_TS_KEY]: 2000 } : {}),
    }));
    expect(contents.map(readReplyPhase)).toEqual(expected);
  });

  it('uses a status-less run alone for the reply spinner, not for the live overlay', () => {
    const content = { 'io.mindroom.ai_run': { version: 1 } };
    expect(isAiRunStreaming(content)).toBe(true);
    expect(readReplyPhase(content)).toBeUndefined();
  });

  it('keeps the live overlay without calling a conflicting terminal run active or successful', () => {
    const content = {
      'io.mindroom.ai_run': { version: 1, status: 'completed' },
      'io.mindroom.stream_status': 'streaming',
    };
    expect(readReplyPhase(content)).toBe('live');
    expect(isAiRunStreaming(content)).toBe(false);
    expect(isFinishedAgentReply(content)).toBe(false);
  });
});

describe('getAiRunInfo', () => {
  it.each(['steer', 'queued', 1])(
    'reads only the steer ending (%j) without changing completion',
    (ended_for) => {
      const content = { 'io.mindroom.ai_run': { version: 1, status: 'completed', ended_for } };
      expect(getAiRunInfo(content)?.endedFor).toBe(ended_for === 'steer' ? 'steer' : undefined);
      expect(isFinishedAgentReply(content)).toBe(true);
    }
  );

  it('extracts metadata from top-level message content', () => {
    const info = getAiRunInfo({
      'io.mindroom.ai_run': {
        version: 1,
        status: 'completed',
        run_id: 'run-1',
        session_id: 'session-1',
        model: {
          config: 'default',
          display_name: '  GPT Mini  ',
          id: 'gpt-4.1-mini',
          provider: 'openai',
        },
        usage: {
          input_tokens: 100,
          output_tokens: 25,
          total_tokens: 125,
          cache_read_tokens: 20,
          cache_write_tokens: 5,
          time_to_first_token: 0.42,
        },
        context: {
          input_tokens: 125,
          window_tokens: 4000,
          cache_read_input_tokens: 20,
          cache_write_input_tokens: 5,
          uncached_input_tokens: 105,
        },
        tools: { count: 2 },
      },
    });

    expect(info).toEqual({
      status: 'completed',
      runId: 'run-1',
      sessionId: 'session-1',
      modelConfig: 'default',
      modelDisplayName: 'GPT Mini',
      modelId: 'gpt-4.1-mini',
      modelProvider: 'openai',
      inputTokens: 100,
      outputTokens: 25,
      cacheReadTokens: 20,
      cacheWriteTokens: 5,
      timeToFirstToken: 0.42,
      contextInputTokens: 125,
      contextWindowTokens: 4000,
      contextCacheReadInputTokens: 20,
      contextUncachedInputTokens: 105,
      toolCount: 2,
    });
  });

  it('reads metadata from m.new_content wrapper payloads', () => {
    const info = getAiRunInfo({
      'io.mindroom.ai_run': {
        version: 1,
        model: { config: 'old', display_name: 'Old Model' },
      },
      'm.new_content': {
        body: 'edited',
        'io.mindroom.ai_run': {
          version: 1,
          status: 'cached',
          model: { config: 'new', display_name: 'New Model' },
          usage: { output_tokens: 50 },
        },
      },
    });

    expect(info?.status).toBe('cached');
    expect(info?.outputTokens).toBe(50);
    expect(info?.modelConfig).toBe('new');
    expect(info?.modelDisplayName).toBe('New Model');
  });

  it.each([
    ['68.4', 68.4],
    [68.4, 68.4],
    [0, undefined],
    ['0', undefined],
    [-1, undefined],
    ['-1', undefined],
    ['fast', undefined],
    ['0x10', undefined],
    ['1e309', undefined],
    [NaN, undefined],
    [Infinity, undefined],
  ])('reads %s as a positive finite output rate only', (rate, expected) => {
    const info = getAiRunInfo({
      'io.mindroom.ai_run': {
        version: 1,
        status: 'completed',
        usage: { output_tokens_per_second: rate },
      },
    });
    expect(info?.outputTokensPerSecond).toBe(expected);
  });

  it.each([undefined, null, '', '   ', 42, {}, []])(
    'ignores missing or invalid model display name %j while preserving the alias',
    (displayName) => {
      const info = getAiRunInfo({
        'io.mindroom.ai_run': {
          version: 1,
          model: { config: 'friendly_alias', display_name: displayName },
        },
      });

      expect(info?.modelDisplayName).toBeUndefined();
      expect(info?.modelConfig).toBe('friendly_alias');
    }
  );

  it('returns undefined when metadata is absent or invalid', () => {
    expect(getAiRunInfo({})).toBeUndefined();
    expect(getAiRunInfo({ 'io.mindroom.ai_run': { version: 1, usage: 'bad' } })).toBeUndefined();
    expect(getAiRunInfo({ 'io.mindroom.ai_run': { version: 3 } })).toBeUndefined();
  });
});

describe('isAiRunStreaming', () => {
  it('returns false when no ai_run metadata is present', () => {
    expect(isAiRunStreaming({})).toBe(false);
    expect(isAiRunStreaming({ 'io.mindroom.ai_run': { version: 2 } })).toBe(false);
  });

  it('returns false for terminal statuses', () => {
    const terminalStatuses = ['completed', 'cached', 'error', 'cancelled', 'interrupted'];
    for (const status of terminalStatuses) {
      expect(isAiRunStreaming({ 'io.mindroom.ai_run': { version: 1, status } })).toBe(false);
      expect(hasTerminalStreamMetadata({ 'io.mindroom.ai_run': { version: 1, status } })).toBe(
        true
      );
    }
  });

  it('returns true for non-terminal statuses', () => {
    const activeStatuses = ['streaming', 'running', 'active', 'thinking'];
    for (const status of activeStatuses) {
      expect(isAiRunStreaming({ 'io.mindroom.ai_run': { version: 1, status } })).toBe(true);
    }
  });

  it('returns true when metadata exists but status is absent', () => {
    expect(isAiRunStreaming({ 'io.mindroom.ai_run': { version: 1 } })).toBe(true);
  });

  it('reads metadata from m.new_content wrapper', () => {
    expect(
      isAiRunStreaming({
        'm.new_content': {
          body: 'partial',
          'io.mindroom.ai_run': { version: 1, status: 'running' },
        },
      })
    ).toBe(true);

    expect(
      isAiRunStreaming({
        'm.new_content': {
          body: 'done',
          'io.mindroom.ai_run': { version: 1, status: 'completed' },
        },
      })
    ).toBe(false);
  });

  it('returns true when io.mindroom.stream_status is active (no ai_run metadata)', () => {
    const activeStatuses = ['pending', 'streaming', 'running', 'active'];
    for (const status of activeStatuses) {
      expect(isAiRunStreaming({ 'io.mindroom.stream_status': status })).toBe(true);
    }
  });

  it('returns false when io.mindroom.stream_status is terminal (no ai_run metadata)', () => {
    const terminalStatuses = [
      'completed',
      'complete',
      'done',
      'error',
      'failed',
      'stopped',
      'cancelled',
    ];
    for (const status of terminalStatuses) {
      expect(isAiRunStreaming({ 'io.mindroom.stream_status': status })).toBe(false);
    }
  });

  it('returns false when io.mindroom.stream_status is unrecognized (no ai_run metadata)', () => {
    expect(isAiRunStreaming({ 'io.mindroom.stream_status': 'unknown' })).toBe(false);
  });

  it('reads stream_status from m.new_content wrapper', () => {
    expect(
      isAiRunStreaming({
        'm.new_content': {
          body: 'partial response',
          'io.mindroom.stream_status': 'streaming',
        },
      })
    ).toBe(true);

    expect(
      isAiRunStreaming({
        'm.new_content': {
          body: 'final response',
          'io.mindroom.stream_status': 'completed',
        },
      })
    ).toBe(false);
  });

  it('is case-insensitive for stream_status', () => {
    expect(isAiRunStreaming({ 'io.mindroom.stream_status': 'STREAMING' })).toBe(true);
    expect(isAiRunStreaming({ 'io.mindroom.stream_status': 'Completed' })).toBe(false);
  });

  it('always treats terminal metadata as not streaming when both ai_run and stream_status are present', () => {
    // ai_run says completed, stream_status says streaming → not streaming
    expect(
      isAiRunStreaming({
        'io.mindroom.ai_run': { version: 1, status: 'completed' },
        'io.mindroom.stream_status': 'streaming',
      })
    ).toBe(false);

    // ai_run says running, stream_status says completed → not streaming (terminal stream_status wins)
    expect(
      isAiRunStreaming({
        'io.mindroom.ai_run': { version: 1, status: 'running' },
        'io.mindroom.stream_status': 'completed',
      })
    ).toBe(false);

    // record-form terminal stream_status also terminates even with active ai_run
    expect(
      isAiRunStreaming({
        'io.mindroom.ai_run': { version: 1, status: 'streaming' },
        'io.mindroom.stream_status': { status: 'cancelled' },
      })
    ).toBe(false);
    // hasTerminalStreamMetadata reads the string form only. An edit counts by it as the one that
    // finished its reply, for good, so a record-form status must not make it one.
    expect(
      hasTerminalStreamMetadata({
        'io.mindroom.ai_run': { version: 1, status: 'streaming' },
        'io.mindroom.stream_status': { status: 'cancelled' },
      })
    ).toBe(false);
  });

  it('handles early status-less ai_run metadata alongside stream_status lifecycle', () => {
    const earlyRun = {
      version: 1,
      model: {
        config: 'gemini4_neon',
        display_name: 'Gemini 4 Neon',
        id: 'google/gemini-4-neon',
        provider: 'openrouter',
      },
    };

    expect(
      isAiRunStreaming({
        'io.mindroom.ai_run': earlyRun,
        'io.mindroom.stream_status': 'pending',
      })
    ).toBe(true);
    expect(
      isAiRunStreaming({
        'io.mindroom.ai_run': earlyRun,
        'io.mindroom.stream_status': 'streaming',
      })
    ).toBe(true);
    expect(
      isAiRunStreaming({
        'io.mindroom.ai_run': earlyRun,
        'io.mindroom.stream_status': 'approval_pending',
      })
    ).toBe(false);
    expect(
      isAiRunStreaming({
        'io.mindroom.ai_run': { ...earlyRun, status: 'streaming' },
        'io.mindroom.stream_status': 'approval_pending',
      })
    ).toBe(false);

    for (const terminal of ['completed', 'cancelled', 'error', 'interrupted']) {
      expect(
        isAiRunStreaming({
          'io.mindroom.ai_run': earlyRun,
          'io.mindroom.stream_status': terminal,
        })
      ).toBe(false);
    }

    expect(
      isAiRunStreaming({
        'io.mindroom.ai_run': earlyRun,
        'io.mindroom.stream_status': 'unknown',
      })
    ).toBe(false);

    // Backward compat: status-less ai_run without stream_status stays streaming
    expect(isAiRunStreaming({ 'io.mindroom.ai_run': earlyRun })).toBe(true);
  });

  // A regenerated reply's first edit carries only its run status, and shows the stream status of
  // the run before it, borrowed (`getEditedEvent`): the reply showed no streaming indicator.
  it('lets a run status that goes on outweigh a borrowed stream status, not one of its own', () => {
    const streamingRun = { 'io.mindroom.ai_run': { version: 1, status: 'streaming' } };
    const earlyRun = { 'io.mindroom.ai_run': { version: 1, model: { config: 'gemini4_neon' } } };
    const borrowed = (status: string) => ({
      'io.mindroom.stream_status': status,
      [STREAM_STATUS_TS_KEY]: 2000,
    });

    for (const status of ['completed', 'cancelled', 'error', 'approval_pending']) {
      expect(readOwnStreamStatus(borrowed(status))).toBeUndefined();
      expect(readOwnStreamStatus({ 'io.mindroom.stream_status': status })).toBe(status);

      // A retry, as shown content and as the edit that wraps it.
      expect(isAiRunStreaming({ ...streamingRun, ...borrowed(status) })).toBe(true);
      expect(isAiRunStreaming({ 'm.new_content': { ...streamingRun, ...borrowed(status) } })).toBe(
        true
      );
      // A stop note, a finish or a pause with the streaming run of the edit before it.
      expect(isAiRunStreaming({ ...streamingRun, 'io.mindroom.stream_status': status })).toBe(
        false
      );
      // A correction of the text, which states no run status: the borrowed status stands.
      expect(isAiRunStreaming({ ...earlyRun, ...borrowed(status) })).toBe(false);
      expect(isAiRunStreaming(borrowed(status))).toBe(false);
    }

    expect(isAiRunStreaming({ ...earlyRun, ...borrowed('streaming') })).toBe(true);
    expect(
      isAiRunStreaming({
        'io.mindroom.ai_run': { version: 1, status: 'completed' },
        ...borrowed('streaming'),
      })
    ).toBe(false);
  });
});

describe('readReplyPhase', () => {
  it.each([
    ['running', 'live'],
    ['active', 'live'],
    ['thinking', 'live'],
    ['completed', 'ended'],
  ])('reads the run status %s ahead of a borrowed stream status', (status, expected) => {
    expect(
      readReplyPhase({
        'm.new_content': {
          'io.mindroom.ai_run': { version: 1, status },
          'io.mindroom.stream_status': 'error',
          [STREAM_STATUS_TS_KEY]: 2000,
        },
      })
    ).toBe(expected);
  });
});

describe('getAiRunInfo reply cost', () => {
  const withRun = (run: Record<string, unknown>) => ({
    'io.mindroom.ai_run': { version: 1, status: 'completed', ...run },
  });

  it('parses cost.usd decimal strings', () => {
    expect(getAiRunInfo(withRun({ cost: { usd: '0.0421' } }))?.costUsd).toBe(0.0421);
  });

  it('accepts a numeric cost', () => {
    expect(getAiRunInfo(withRun({ cost: { usd: 1.5 } }))?.costUsd).toBe(1.5);
  });

  it('rejects malformed cost values', () => {
    ['abc', '-1', 'NaN', 'Infinity', '', ' 1', '1e309', -1, Number.NaN, {}, null].forEach((usd) => {
      expect(getAiRunInfo(withRun({ cost: { usd } }))?.costUsd).toBeUndefined();
    });
    expect(getAiRunInfo(withRun({ cost: '0.5' }))?.costUsd).toBeUndefined();
  });

  it('parses the subagents cost beside the reply cost', () => {
    const info = getAiRunInfo(withRun({ cost: { usd: '0.0125', subagents_usd: '0.375' } }));
    expect(info?.costUsd).toBe(0.0125);
    expect(info?.subagentsCostUsd).toBe(0.375);
    expect(getAiRunInfo(withRun({ cost: { subagents_usd: 2 } }))?.subagentsCostUsd).toBe(2);
  });

  it('leaves the subagents cost out when it is absent or malformed', () => {
    expect(getAiRunInfo(withRun({ cost: { usd: '0.0125' } }))?.subagentsCostUsd).toBeUndefined();
    ['abc', '-1', '', '1e309', -1, {}, null].forEach((subagents) => {
      const info = getAiRunInfo(withRun({ cost: { usd: '0.0125', subagents_usd: subagents } }));
      expect(info?.subagentsCostUsd).toBeUndefined();
      expect(info?.costUsd).toBe(0.0125);
    });
  });

  it('drops both costs for a sender whose cost does not count', () => {
    const info = getAiRunInfo(withRun({ cost: { usd: '0.0125', subagents_usd: '0.375' } }))!;
    const untrusted = withoutAiRunCost(info);
    expect(untrusted.costUsd).toBeUndefined();
    expect(untrusted.subagentsCostUsd).toBeUndefined();
    expect(untrusted.status).toBe('completed');
  });

  it('parses time_to_first_token strings the backend sends', () => {
    expect(
      getAiRunInfo(withRun({ usage: { time_to_first_token: '0.512' } }))?.timeToFirstToken
    ).toBe(0.512);
  });
});

describe('getAiRunInfo uncached input', () => {
  it('reads the uncached input the backend splits from cache reads', () => {
    expect(
      getAiRunInfo({
        'io.mindroom.ai_run': {
          version: 1,
          usage: { input_tokens: 1674, uncached_input_tokens: 266 },
        },
      })?.uncachedInputTokens
    ).toBe(266);
  });
});

describe('getAiRunInfo error payload', () => {
  it('parses a complete io.mindroom.ai_run.error object', () => {
    const info = getAiRunInfo({
      'io.mindroom.ai_run': {
        version: 1,
        status: 'error',
        model: { id: 'google/gemini-4-neon', display_name: 'Neon', provider: 'openrouter' },
        error: {
          kind: 'stream_stalled',
          title: '  Neon stopped responding  ',
          summary: 'OpenRouter sent no data for 5 min.',
          detail: 'Timed out waiting for SSE chunk after 300s',
          code: 'stream_stalled',
          status_code: 504,
          provider: 'OpenRouter',
          retryable: true,
          action: 'continue',
          fallback: '  ⚠️ Neon stopped responding — OpenRouter sent no data for 5 min.  ',
        },
      },
    });

    expect(info?.status).toBe('error');
    expect(info?.error).toEqual({
      kind: 'stream_stalled',
      title: 'Neon stopped responding',
      summary: 'OpenRouter sent no data for 5 min.',
      detail: 'Timed out waiting for SSE chunk after 300s',
      code: 'stream_stalled',
      statusCode: 504,
      provider: 'OpenRouter',
      retryable: true,
      action: 'continue',
      fallback: '⚠️ Neon stopped responding — OpenRouter sent no data for 5 min.',
    });
  });

  it('parses optional fallback and omits empty, whitespace, or non-string values', () => {
    const base = {
      kind: 'runtime_error',
      title: 'Reply failed',
      summary: 'setup failed',
    };

    expect(
      parseAiRunError({
        ...base,
        fallback: '  **[Response interrupted by an error: setup failed]**  ',
      })
    ).toEqual({
      ...base,
      retryable: false,
      fallback: '**[Response interrupted by an error: setup failed]**',
    });

    for (const ignored of ['', '   \n\t  ', 123, null, true, ['x'], { text: 'x' }]) {
      const parsed = parseAiRunError({ ...base, fallback: ignored });
      expect(parsed).toEqual({ ...base, retryable: false });
      expect(parsed).not.toHaveProperty('fallback');
    }
  });

  it('reads error metadata from m.new_content and supports error-only ai_run payloads', () => {
    const info = getAiRunInfo({
      'm.new_content': {
        'io.mindroom.ai_run': {
          version: 1,
          error: {
            kind: 'future_error_kind',
            title: 'Run paused',
            summary: 'Something unexpected happened.',
          },
        },
      },
    });

    expect(info).toEqual({
      error: {
        kind: 'future_error_kind',
        title: 'Run paused',
        summary: 'Something unexpected happened.',
        retryable: false,
      },
    });
  });

  it('drops invalid optional fields without rejecting valid errors', () => {
    expect(
      parseAiRunError({
        kind: 'rate_limited',
        title: 'Rate limit reached',
        summary: 'Too many requests.',
        status_code: '429',
        action: 'switch_model',
        detail: '   ',
        code: 500,
        provider: null,
        retryable: 'yes',
      })
    ).toEqual({
      kind: 'rate_limited',
      title: 'Rate limit reached',
      summary: 'Too many requests.',
      retryable: false,
    });

    expect(
      parseAiRunError({
        kind: 'timeout',
        title: 'Timed out',
        summary: 'Request timed out.',
        status_code: -1,
      })?.statusCode
    ).toBeUndefined();

    expect(
      parseAiRunError({
        kind: 'timeout',
        title: 'Timed out',
        summary: 'Request timed out.',
        status_code: 504.5,
      })?.statusCode
    ).toBeUndefined();
  });

  it.each([
    undefined,
    null,
    'boom',
    42,
    [],
    {},
    { kind: 'timeout', title: 'Timed out' },
    { kind: 'timeout', summary: 'Summary' },
    { title: 'Title', summary: 'Summary' },
    { kind: '  ', title: 'Title', summary: 'Summary' },
    { kind: 'timeout', title: '', summary: 'Summary' },
    { kind: 'timeout', title: 'Title', summary: '   ' },
    { kind: 123, title: 'Title', summary: 'Summary' },
  ])('ignores malformed error payload %j without breaking other run metadata', (badError) => {
    const info = getAiRunInfo({
      'io.mindroom.ai_run': {
        version: 1,
        status: 'error',
        run_id: 'run-bad-err',
        error: badError,
      },
    });

    expect(info?.status).toBe('error');
    expect(info?.runId).toBe('run-bad-err');
    expect(info?.error).toBeUndefined();
  });
});
