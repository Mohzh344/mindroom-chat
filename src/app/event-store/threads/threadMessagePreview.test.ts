import type { TFunction } from 'i18next';
import { describe, expect, it, vi } from 'vitest';
import { hasLikelyIncompleteStreamingBody } from './threadEditBackfill';
import {
  getThreadMessagePreviewText,
  getThreadPreviewLocalization,
  localizeThreadPreview,
  resolveThreadBodyPreview,
  stripPreviewMarkdown,
  VOICE_MESSAGE_PREVIEW_TEXT,
} from './threadMessagePreview';
import { cpuNow } from '../../../test/utils/cpuNow';

const textContent = (body: string): Record<string, unknown> => ({
  msgtype: 'm.text',
  body,
});

describe('resolveThreadBodyPreview', () => {
  it('counts tool calls and drops Markdown as the preview does, keeping the lines', () => {
    const body = '🔧 `shell` [1]\n🔧 `read_file` [2] ⏳\nAll **green**.\nNext: `deploy`.';
    const prose = 'All green.\nNext: deploy.';
    expect(resolveThreadBodyPreview(textContent(body))).toEqual({
      text: `🔧 2 tools · ${prose}`,
      localization: { kind: 'tools', count: 2, prose },
    });
    expect(getThreadMessagePreviewText(textContent(body))).toBe(
      '🔧 2 tools · All green. Next: deploy.'
    );
  });

  it('keeps one blank line between paragraphs, and drops the reply quote', () => {
    const body = '> <@a:x> Asked\n\nOne\n\n\n\n  Two  ';
    expect(resolveThreadBodyPreview(textContent(body))).toEqual({
      text: 'One\n\nTwo',
      localization: undefined,
    });
  });

  it('gives the badge alone for a body of tool calls, and nothing for an empty body', () => {
    expect(resolveThreadBodyPreview(textContent('🔧 `shell` [1]'))).toEqual({
      text: '🔧 1 tool',
      localization: { kind: 'tools', count: 1, prose: '' },
    });
    expect(resolveThreadBodyPreview(textContent(' \n ')).text).toBeUndefined();
  });
});

describe('stripPreviewMarkdown', () => {
  it('preserves fence-like lines that are code content rather than closing boundaries', () => {
    expect(stripPreviewMarkdown('```text\n```literal text\nvalue\n```\nAfter')).toContain(
      '```literal text'
    );
  });
  it('strips inline emphasis, code, and strikethrough markers', () => {
    expect(stripPreviewMarkdown('**bold** and *italic* and ~~gone~~ and `code`')).toBe(
      'bold and italic and gone and code'
    );
  });

  it('strips link and image syntax down to their labels', () => {
    expect(
      stripPreviewMarkdown('see [the docs](https://example.com) and ![diagram](mxc://x)')
    ).toBe('see the docs and diagram');
  });

  it('strips links whose destinations contain balanced parentheses', () => {
    expect(stripPreviewMarkdown('read [docs](https://example.com/a(b)c) now')).toBe(
      'read docs now'
    );
    expect(stripPreviewMarkdown('see ![chart](https://en.wikipedia.org/wiki/Foo_(bar)) here')).toBe(
      'see chart here'
    );
  });

  it('strips heading, blockquote, and list markers at line starts', () => {
    expect(stripPreviewMarkdown('## Title\n> quoted\n- item one\n2. item two')).toBe(
      'Title\nquoted\nitem one\nitem two'
    );
  });

  it('drops code fence lines but keeps fenced content', () => {
    expect(stripPreviewMarkdown('```ts\nconst x = 1;\n```')).toContain('const x = 1;');
    expect(stripPreviewMarkdown('```ts\nconst x = 1;\n```')).not.toContain('```');
  });

  it('leaves underscore identifiers untouched', () => {
    expect(stripPreviewMarkdown('call __init__ on snake_case_name')).toBe(
      'call __init__ on snake_case_name'
    );
  });

  it('does not treat multiplication or bullet asterisks as emphasis', () => {
    expect(stripPreviewMarkdown('2 * 3 * 4')).toBe('2 * 3 * 4');
    expect(stripPreviewMarkdown('* bullet item')).toBe('bullet item');
  });

  it('does not pair ** exponentiation operators as bold', () => {
    expect(stripPreviewMarkdown('x**2 + y**2')).toBe('x**2 + y**2');
    expect(stripPreviewMarkdown('compute `x**2 + y**2` now')).toBe('compute x**2 + y**2 now');
  });

  it('does not pair glob asterisks across spaces as emphasis', () => {
    expect(stripPreviewMarkdown('delete *.log and *.tmp files')).toBe(
      'delete *.log and *.tmp files'
    );
    expect(stripPreviewMarkdown('run `ls *.txt` and `rm *.old` now')).toBe(
      'run ls *.txt and rm *.old now'
    );
  });

  it('does not strip four-digit numbers as ordered list markers', () => {
    expect(stripPreviewMarkdown('2026. A good year')).toBe('2026. A good year');
  });

  it('reads a table as its cells, without pipes or the delimiter row', () => {
    const table = '| Rule | Vantrell | Kessler |\n|---|:---:|---|\n| Hotels | $250 | €180 |';
    expect(stripPreviewMarkdown(`Three rules differ:\n\n${table}\n\nWhich one wins?`)).toBe(
      'Three rules differ:\n\nRule · Vantrell · Kessler\n \n· Hotels · $250 · €180\n\nWhich one wins?'
    );
  });

  it('leaves pipes in prose and fenced tables alone', () => {
    expect(stripPreviewMarkdown('pick a | b')).toBe('pick a | b');
    expect(stripPreviewMarkdown('```\n| a | b |\n```')).toContain('| a | b |');
  });

  it('strips prose thematic breaks without mangling spaced rules or fenced code', () => {
    expect(stripPreviewMarkdown('Before\n\n* * *\n\n- - -\n\n---\n\nAfter')).toBe(
      'Before\n\n \n\n \n\n \n\nAfter'
    );
    expect(stripPreviewMarkdown('```\n---\n* * *\n```')).toContain('---\n* * *');
  });
});

describe('getThreadMessagePreviewText', () => {
  it('previews an agent reply with a table as its cells', () => {
    const body =
      '🔧 `google_drive_search_files` [1]\n\nThree rules differ:\n\n' +
      '| Rule | Vantrell | Kessler |\n|---|---|---|\n| Hotels | $250 | €180 |\n| Meals | $75 | €60 |';
    expect(getThreadMessagePreviewText(textContent(body))).toBe(
      '🔧 1 tool · Three rules differ: Rule · Vantrell · Kessler · Hotels · $250 · €180 · Meals · $75 · €60'
    );
  });

  it('localizes only actual tool calls when code examples are present', () => {
    const content = textContent('```\n🔧 `example` [1]\n```\n\n🔧 `read_file` [2]');
    expect(getThreadPreviewLocalization(content, getThreadMessagePreviewText(content))).toEqual({
      kind: 'tools',
      count: 1,
      prose: '🔧 example [1]',
    });
  });
  it.each([
    ['``` literal text\n🔧 `read_file` [1]\n```', '🔧 1 tool · ``` literal text'],
    ['```\n````\n🔧 `example` [1]\n```\n\n🔧 `read_file` [2]', '🔧 1 tool · ```` 🔧 example [1]'],
    ['```foo`bar\n🔧 `example` [1]\n```\n\n🔧 `read_file` [2]', '🔧 1 tool · 🔧 example [1]'],
    ['```\n🔧 `example` [1]\n```', '🔧 example [1]'],
    ['~~~text\n🔧 `example` [1]\n~~~', '🔧 example [1]'],
    ['    🔧 `example` [1]', '🔧 example [1]'],
    ['> ```\n> 🔧 `example` [1]\n> ```', '🔧 example [1]'],
    ['- ```\n  🔧 `example` [1]\n  ```', '🔧 example [1]'],
    ['```\n🔧 `example` [1]\n```\n\n🔧 `read_file` [2]', '🔧 1 tool · 🔧 example [1]'],
  ])('preserves literal tool examples in %s', (body, preview) => {
    expect(getThreadMessagePreviewText(textContent(body))).toBe(preview);
  });
  it('returns plain prose unchanged', () => {
    expect(getThreadMessagePreviewText(textContent('hello there'))).toBe('hello there');
  });

  it('strips markdown from the body preview', () => {
    expect(
      getThreadMessagePreviewText(textContent('**Nightly run for 2026-07-02** ✅ — 3 meetings'))
    ).toBe('Nightly run for 2026-07-02 ✅ — 3 meetings');
  });

  it('collapses whitespace across lines', () => {
    expect(getThreadMessagePreviewText(textContent('# Report\n\nAll good'))).toBe(
      'Report All good'
    );
  });

  it('summarizes a tool-call-only body as a tool badge', () => {
    expect(
      getThreadMessagePreviewText(
        textContent(
          '🔧 `get_skill_instructions` [1]\n🔧 `get_skill_instructions` [2]\n🔧 `get_skill_reference` [3]'
        )
      )
    ).toBe('🔧 3 tools');
  });

  it('uses singular wording for a single tool call', () => {
    expect(getThreadMessagePreviewText(textContent('🔧 `run_shell_command` [1]'))).toBe(
      '🔧 1 tool'
    );
  });

  it('prefixes the tool badge to remaining prose', () => {
    expect(
      getThreadMessagePreviewText(
        textContent('🔧 `delegate_task` [1]\n🔧 `delegate_task` [2]\nAll subtasks finished.')
      )
    ).toBe('🔧 2 tools · All subtasks finished.');
  });

  it('cleans up orphan separators left at prose edges after marker removal', () => {
    expect(getThreadMessagePreviewText(textContent('Running the build:\n\n🔧 `build` [1]'))).toBe(
      '🔧 1 tool · Running the build'
    );
  });

  it('only collapses whole-line indexed markers, matching timeline rendering', () => {
    // blocks.ts (MINDROOM_TOOL_REF_TEXT_REG) renders only the standalone
    // indexed form as a tool ref; anything else stays prose here too.
    expect(getThreadMessagePreviewText(textContent('🔧 `tool_name`'))).toBe('🔧 tool_name');
    expect(getThreadMessagePreviewText(textContent('Done. 🔧 `a` [1]'))).toBe('Done. 🔧 a [1]');
    expect(
      getThreadMessagePreviewText(textContent('tighten it with a 🔧 `M5 bolt` works well'))
    ).toBe('tighten it with a 🔧 M5 bolt works well');
  });

  it('consumes the pending ⏳ suffix on still-running tool markers', () => {
    expect(getThreadMessagePreviewText(textContent('🔧 `run_shell_command` [1] ⏳'))).toBe(
      '🔧 1 tool'
    );
    expect(
      getThreadMessagePreviewText(textContent('🔧 `a` [1]\n\n🔧 `b` [2] ⏳\n\nPartial output'))
    ).toBe('🔧 2 tools · Partial output');
  });

  it('collapses an emoji-only remainder to just the tool badge', () => {
    expect(getThreadMessagePreviewText(textContent('🔧 `a` [1]\n\n🎉'))).toBe('🔧 1 tool');
  });

  it('handles the real serialization shape: blank-line wrapped markers with separators', () => {
    expect(
      getThreadMessagePreviewText(
        textContent('🔧 `search` [1]\n\n---\n\n🔧 `read_file` [2]\n\n---\n\nHere is the answer.')
      )
    ).toBe('🔧 2 tools · Here is the answer.');
  });

  it('passes streaming placeholders through unbadged so edit-backfill checks still fire', () => {
    expect(getThreadMessagePreviewText(textContent('🔧 `a` [1]\nThinking...'))).toBe('Thinking...');
  });

  it('does not treat a bare wrench emoji in prose as a tool call', () => {
    expect(getThreadMessagePreviewText(textContent('we need a 🔧 for this'))).toBe(
      'we need a 🔧 for this'
    );
  });

  it('keeps emoji-only messages', () => {
    expect(getThreadMessagePreviewText(textContent('🎉'))).toBe('🎉');
  });

  it('prefers m.new_content over the fallback body', () => {
    expect(
      getThreadMessagePreviewText({
        msgtype: 'm.text',
        body: '* old **body**',
        'm.new_content': { msgtype: 'm.text', body: '**new** body' },
      })
    ).toBe('new body');
  });

  it('names a canvas by its title, not the fallback for other clients', () => {
    const canvasNotice = (title: string) => ({
      msgtype: 'm.notice',
      body: `Interactive panel: ${title}. Open it in MindRoom Chat to respond.`,
      'io.mindroom.ui_action': {
        version: 1,
        action: 'show_canvas',
        canvas: { title, html: '<p></p>' },
      },
    });
    expect(getThreadMessagePreviewText(canvasNotice('Pick a time'))).toBe('Pick a time');
    // A title is plain text, not Markdown.
    expect(getThreadMessagePreviewText(canvasNotice('1. Pick a time'))).toBe('1. Pick a time');
    expect(getThreadMessagePreviewText(canvasNotice('---'))).toBe('---');
    // An update in place is previewed by its new title.
    expect(
      getThreadMessagePreviewText({
        ...canvasNotice('Pick a time'),
        body: '* Interactive panel: Plan the days. Open it in MindRoom Chat to respond.',
        'm.new_content': canvasNotice('Plan the days'),
      })
    ).toBe('Plan the days');
  });

  it('trims reply fallback before stripping', () => {
    expect(
      getThreadMessagePreviewText(textContent('> <@user:hs> quoted **text**\n\n**actual** reply'))
    ).toBe('actual reply');
  });

  it('keeps media fallbacks intact', () => {
    expect(getThreadMessagePreviewText({ msgtype: 'm.image', body: '' })).toBe('Image');
    expect(getThreadMessagePreviewText({ msgtype: 'm.file', body: '' })).toBe('File');
  });

  it('keeps the voice message preview', () => {
    expect(
      getThreadMessagePreviewText({
        msgtype: 'm.audio',
        body: 'voice.ogg',
        'org.matrix.msc3245.voice': {},
        'org.matrix.msc1767.audio': {},
      })
    ).toBe(VOICE_MESSAGE_PREVIEW_TEXT);
  });

  it('returns undefined for empty or non-string bodies', () => {
    expect(getThreadMessagePreviewText(textContent('   '))).toBeUndefined();
    expect(getThreadMessagePreviewText({ msgtype: 'm.text', body: 42 })).toBeUndefined();
    expect(getThreadMessagePreviewText(undefined)).toBeUndefined();
  });

  it('bounds giant bodies before markdown stripping', () => {
    const preview = getThreadMessagePreviewText(textContent(`**lead** ${'x'.repeat(50_000)}`));
    expect(preview?.startsWith('lead x')).toBe(true);
    expect(preview!.length).toBeLessThanOrEqual(2000);
  });

  it('stays fast on pathological markdown floods', () => {
    const start = cpuNow();
    expect(getThreadMessagePreviewText(textContent('['.repeat(60_000)))).toBeDefined();
    expect(getThreadMessagePreviewText(textContent(' **a'.repeat(15_000)))).toBeDefined();
    expect(cpuNow() - start).toBeLessThan(500);
  });
});

describe('agent restart previews', () => {
  const restartText = '[Response interrupted by service restart]';
  const marker = `**${restartText}**`;
  const streaming = { 'io.mindroom.stream_status': 'streaming' };
  const sidecar = {
    msgtype: 'm.file',
    url: 'mxc://example.org/parcel-reply',
    'io.mindroom.long_text': { version: 2, encoding: 'matrix_event_content_json' },
  };
  const aiRun = (count: number, status = 'streaming') => ({
    'io.mindroom.ai_run': { version: 1, status, tools: { count } },
  });

  it('uses and localizes the inline tool count when a restart moved the trace to a sidecar', () => {
    const content = { body: marker, ...sidecar, ...streaming, ...aiRun(10) };
    const preview = getThreadMessagePreviewText(content);
    const localization = getThreadPreviewLocalization(content, preview);
    const translate = vi.fn(() => '10 outils');
    expect(preview).toBe('🔧 10 tools');
    expect(localization).toEqual({ kind: 'tools', count: 10, prose: '' });
    expect(localizeThreadPreview(preview, localization, translate as unknown as TFunction)).toBe(
      '🔧 10 outils'
    );
    expect(translate).toHaveBeenCalledWith('sharedUi.threadPreviews.tools', { count: 10 });
  });

  it('uses singular wording for a config-change restart with one tool', () => {
    const body = ' ** [Response interrupted: agent restarted to apply a config change] ** ';
    expect(getThreadMessagePreviewText({ ...textContent(body), ...streaming, ...aiRun(1) })).toBe(
      '🔧 1 tool'
    );
  });

  it.each([
    ['', '🔧 2 tools'],
    ['\nParcel sorted.', '🔧 2 tools · Parcel sorted.'],
  ])('omits restart markers beside inline tools (tail: %s)', (tail, expected) => {
    const body = `🔧 \`sort_parcel\` [1]\n${marker}\n🔧 \`read_stamp\` [2]\n${restartText}${tail}`;
    expect(getThreadMessagePreviewText({ ...textContent(body), ...streaming })).toBe(expected);
  });

  it.each([
    ['', '🔧 1 tool'],
    ['\nFinal answer.', 'Final answer.'],
  ])(
    'does not treat a restart seam as a finished post-tool answer (tail: %s)',
    (tail, expected) => {
      const body = `🔧 \`sort_parcel\` [1]\n\n${marker}${tail}`;
      expect(getThreadMessagePreviewText({ ...textContent(body), ...aiRun(1, 'completed') })).toBe(
        expected
      );
    }
  );

  it.each(['', `${marker}\n`])(
    'does not add a badge to a finished sidecar excerpt with prose (prefix: %s)',
    (prefix) => {
      const content = { body: `${prefix}Parcel sorted.`, ...sidecar, ...aiRun(10, 'completed') };
      expect(getThreadMessagePreviewText(content)).toBe('Parcel sorted.');
    }
  );

  it('keeps pre-tool prose and the tool badge in the full-body preview of a completed reply', () => {
    const body = `Checking the parcel.\n\n🔧 \`sort_parcel\` [1]\n\n${marker}\n\nParcel sorted.`;
    const content = { ...textContent(body), ...aiRun(1, 'completed') };
    const prose = 'Checking the parcel.\n\nParcel sorted.';
    expect(getThreadMessagePreviewText(content)).toBe('Parcel sorted.');
    expect(resolveThreadBodyPreview(content)).toEqual({
      text: `🔧 1 tool · ${prose}`,
      localization: { kind: 'tools', count: 1, prose },
    });
  });

  it('uses the localized thinking placeholder for a streaming restart without tools', () => {
    const content = { ...textContent(marker), ...streaming };
    const preview = getThreadMessagePreviewText(content);
    const localization = getThreadPreviewLocalization(content, preview);
    const translate = vi.fn(() => 'Réflexion…');
    expect(preview).toBe('Thinking…');
    expect(localization).toEqual({ kind: 'thinking' });
    expect(localizeThreadPreview(preview, localization, translate as unknown as TFunction)).toBe(
      'Réflexion…'
    );
    expect(translate).toHaveBeenCalledWith(
      'mindroomUi.messages.mindroomThinkingPlaceholder.thinking'
    );
    expect(hasLikelyIncompleteStreamingBody(preview)).toBe(true);
  });

  it.each([
    { ...textContent(marker), ...aiRun(0, 'error'), 'io.mindroom.stream_status': 'error' },
    { body: marker, ...sidecar, 'io.mindroom.stream_status': 'interrupted' },
  ])('keeps the terminal restart notice without prose or tools ($msgtype)', (content) => {
    expect(getThreadMessagePreviewText(content)).toBe(restartText);
  });

  it('uses the inline tool count for a terminal restart sidecar with no prose', () => {
    const content = { body: marker, ...sidecar, ...aiRun(4, 'error') };
    expect(getThreadMessagePreviewText(content)).toBe('🔧 4 tools');
  });

  it('keeps ordinary thinking sidecars eligible for edit backfill', () => {
    const content = { body: 'Thinking...', ...sidecar, ...streaming, ...aiRun(6) };
    const preview = getThreadMessagePreviewText(content);
    expect(preview).toBe('Thinking...');
    expect(hasLikelyIncompleteStreamingBody(preview)).toBe(true);
  });

  it('does not reuse the cached agent analysis for an identical human message', () => {
    const human = textContent(`  ${marker}  `);
    const agent = { ...human, ...streaming };
    expect(getThreadMessagePreviewText(human)).toBe(restartText);
    expect(getThreadMessagePreviewText(agent)).toBe('Thinking…');
    expect(getThreadMessagePreviewText(human)).toBe(restartText);
    expect(resolveThreadBodyPreview(textContent(marker)).text).toBe(restartText);
  });

  it.each([
    [`\`\`\`text\n${marker}\n\`\`\``, restartText],
    ['**[Response cancelled by user]**', '[Response cancelled by user]'],
    [
      '**[Response interrupted by an error: timeout]**',
      '[Response interrupted by an error: timeout]',
    ],
  ])('preserves literals and other notices: %s', (body, expected) => {
    expect(getThreadMessagePreviewText({ ...textContent(body), ...streaming })).toBe(expected);
  });
});

describe('folded-work post-tool answer previews', () => {
  const finishedContent = (
    body: string,
    aiStatus = 'completed',
    streamStatus?: string
  ): Record<string, unknown> => ({
    msgtype: 'm.text',
    body,
    'io.mindroom.ai_run': { version: 1, status: aiStatus },
    ...(streamStatus !== undefined ? { 'io.mindroom.stream_status': streamStatus } : {}),
  });

  const sampleBody = 'Checking logs first.\n\n🔧 `read_file` [1]\n\n**All checks passed.**';

  it.each([
    ['completed', undefined],
    ['COMPLETED', 'completed'],
    ['completed', 'complete'],
    ['cached', 'done'],
  ])(
    'shows only the post-tool answer without a tool badge for finished (%s, %s) replies',
    (aiStatus, streamStatus) => {
      const content = finishedContent(sampleBody, aiStatus, streamStatus);
      const preview = getThreadMessagePreviewText(content);
      expect(preview).toBe('All checks passed.');
      expect(getThreadPreviewLocalization(content, preview)).toBeUndefined();
    }
  );

  it.each([
    ['streaming ai_run', finishedContent(sampleBody, 'streaming', 'streaming')],
    ['pending ai_run', finishedContent(sampleBody, 'pending', 'pending')],
    ['failed ai_run', finishedContent(sampleBody, 'error', 'failed')],
    ['stopped stream', finishedContent(sampleBody, 'completed', 'stopped')],
    ['cancelled ai_run', finishedContent(sampleBody, 'cancelled', 'cancelled')],
    ['regenerated streaming', finishedContent(sampleBody, 'completed', 'streaming')],
    ['non-agent', textContent(sampleBody)],
  ])('keeps the full badged preview for %s replies', (_label, content) => {
    const preview = getThreadMessagePreviewText(content);
    expect(preview).toBe('🔧 1 tool · Checking logs first. All checks passed.');
    expect(getThreadPreviewLocalization(content, preview)).toEqual({
      kind: 'tools',
      count: 1,
      prose: 'Checking logs first. All checks passed.',
    });
  });

  it('extracts the post-tool answer even after >2000 chars of pre-tool work', () => {
    const longWork = 'w'.repeat(2_600);
    const body = `${longWork}\n\n🔧 \`search\` [1]\n\nFinal summary ready.`;
    expect(getThreadMessagePreviewText(finishedContent(body))).toBe('Final summary ready.');
  });

  it.each([
    ['empty tail', 'Running the build:\n\n🔧 `build` [1]', '🔧 1 tool · Running the build'],
    [
      'whitespace tail',
      'Running the build:\n\n🔧 `build` [1]\n   \n',
      '🔧 1 tool · Running the build',
    ],
    [
      'rule-only tail',
      'Running the build:\n\n🔧 `build` [1]\n\n---',
      '🔧 1 tool · Running the build',
    ],
    [
      'spaced asterisk rule tail',
      'Running the build:\n\n🔧 `build` [1]\n\n* * *',
      '🔧 1 tool · Running the build',
    ],
    [
      'spaced hyphen rule tail',
      'Running the build:\n\n🔧 `build` [1]\n\n- - -',
      '🔧 1 tool · Running the build',
    ],
    ['pending hourglass tail', '🔧 `build` [1]\n\n⏳', '🔧 1 tool'],
    ['zero-width tail', '🔧 `build` [1]\n\n\u200B\uFEFF\uFE0F', '🔧 1 tool'],
  ])(
    'falls back to the full preview when post-tool content is non-visible (%s)',
    (_label, body, expected) => {
      const content = finishedContent(body);
      const preview = getThreadMessagePreviewText(content);
      expect(preview).toBe(expected);
      expect(getThreadPreviewLocalization(content, preview)?.kind).toBe('tools');
    }
  );

  it('treats an emoji-only post-tool answer as visible', () => {
    const content = finishedContent('Checking status.\n\n🔧 `check` [1]\n\n✅');
    expect(getThreadMessagePreviewText(content)).toBe('✅');
    expect(getThreadPreviewLocalization(content, '✅')).toBeUndefined();
  });

  it('does not split on fenced or indented tool markers', () => {
    const fencedOnly = 'Before.\n\n```\n🔧 `demo` [1]\n```\n\nAfter.';
    expect(getThreadMessagePreviewText(finishedContent(fencedOnly))).toBe(
      'Before. 🔧 demo [1] After.'
    );
    const indentedOnly = 'Before.\n    🔧 `demo` [1]\nAfter.';
    expect(getThreadMessagePreviewText(finishedContent(indentedOnly))).toBe(
      'Before. 🔧 demo [1] After.'
    );
    const fencedAfterReal = 'Step 1.\n\n🔧 `run` [1]\n\nUse:\n```\n🔧 `demo` [2]\n```';
    expect(getThreadMessagePreviewText(finishedContent(fencedAfterReal))).toBe('Use: 🔧 demo [2]');
  });

  it('does not re-cut an unresolved io.mindroom.long_text sidecar excerpt', () => {
    const sidecar = {
      ...finishedContent('Checking files.\n\n🔧 `read_file` [1]\n\nExcerpt only...'),
      msgtype: 'm.file',
      url: 'mxc://example.org/sidecar',
      'io.mindroom.long_text': { version: 2, encoding: 'json' },
    };
    expect(getThreadMessagePreviewText(sidecar)).toBe(
      '🔧 1 tool · Checking files. Excerpt only...'
    );
  });

  it('reads outer-only ai_run and stream_status on m.new_content edit wrappers', () => {
    const wrapper = {
      msgtype: 'm.text',
      body: '* old fallback',
      'io.mindroom.ai_run': { version: 1, status: 'completed' },
      'io.mindroom.stream_status': 'completed',
      'm.new_content': { msgtype: 'm.text', body: sampleBody },
    };
    expect(getThreadMessagePreviewText(wrapper)).toBe('All checks passed.');
    expect(getThreadPreviewLocalization(wrapper, 'All checks passed.')).toBeUndefined();
  });

  it('preserves leading punctuation like ::1 in extracted post-tool answers', () => {
    const content = finishedContent(
      'Checking interfaces.\n\n🔧 `shell` [1]\n\n::1 is the IPv6 loopback address.'
    );
    expect(getThreadMessagePreviewText(content)).toBe('::1 is the IPv6 loopback address.');
    expect(
      getThreadPreviewLocalization(content, '::1 is the IPv6 loopback address.')
    ).toBeUndefined();
  });
});
