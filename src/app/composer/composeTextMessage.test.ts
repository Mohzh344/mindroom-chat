import { MsgType } from 'matrix-js-sdk';
import { createEditor, Transforms, type Descendant } from 'slate';
import { describe, expect, it } from 'vitest';
import { MESSAGE_COMMANDS } from '../editor/messageCommand';
import { createMentionElement, createParagraphElement, withInlineElements } from '../editor/utils';
import { createComposerEditor } from '../editor/Editor';
import { Command } from './commands/useCommands';
import { composeTextMessage, holdsNoText, withMention } from './composeTextMessage';
import { htmlToEditorInput } from '../editor/input';
import { getMessageBodyUrls } from '../messages/content/bodyUrls';

import parity from '../messages/live/__fixtures__/live-markdown-parity-v1.json';
import { customHtmlEqualsPlainText } from '../editor/output';
import { sanitizeComposedHtml } from '../rich-text/sanitize';
import { createPasteMarker } from '../matrix/protocol/pasteAttachmentMarker';

const ME = '@me:example.org';

/** A real Slate editor holding `document`. */
const editorWith = (document: Descendant[]) => {
  const editor = withInlineElements(createEditor());
  editor.children = document;
  return editor;
};

const line = (...children: unknown[]) => ({ type: 'paragraph', children }) as Descendant;

const compose = (document: Descendant[], markdown = true) =>
  composeTextMessage(editorWith(document), markdown, ME);

const pasteAndSend = (markdown: string) => {
  const editor = createComposerEditor();
  editor.children = [createParagraphElement('')];
  Transforms.select(editor, { path: [0, 0], offset: 0 });
  editor.insertData({ getData: (type) => (type === 'text/plain' ? markdown : '') } as DataTransfer);
  return composeTextMessage(editor, true, ME);
};

describe('composeTextMessage', () => {
  it('sends plain text as m.text without HTML that only repeats it', () => {
    expect(compose([line({ text: 'Hello there' })])).toEqual({
      msgtype: MsgType.Text,
      body: 'Hello there',
      'm.mentions': {},
    });
  });

  it('renders typed spoilers inside toolbar marks, but leaves toolbar code literal', () => {
    const composed = compose([
      line(
        { text: '||surprise||', bold: true },
        { text: ' ' },
        { text: '||literal||', code: true }
      ),
    ]);
    expect(composed?.formatted_body).toBe(
      '<p><strong><span data-mx-spoiler>surprise</span></strong> <code>||literal||</code></p>'
    );
  });

  it('does not split a toolbar mark to complete a typed spoiler delimiter', () => {
    const sent = compose([line({ text: '|', bold: true }, { text: '|surprise||' })]);
    expect(sent?.formatted_body).toBe('<p><strong>|</strong>|surprise||</p>');
  });

  it.each([
    [
      '![Architecture diagram](https://example.org/architecture.png)',
      '<a href="https://example.org/architecture.png">Architecture diagram</a>',
    ],
    [
      '![](https://example.org/pic.png)',
      '<a href="https://example.org/pic.png">https://example.org/pic.png</a>',
    ],
    ['![alt](javascript:alert(1))', 'alt'],
    ['![sticker](mxc://example.org/abc)', '<img src="mxc://example.org/abc" alt="sticker" />'],
    [
      '[![alt](https://example.org/pic.png)](https://example.org)',
      '<a href="https://example.org">alt</a>',
    ],
  ])('sends an image as media only for MXC: %s', (source, expected) => {
    expect(compose([line({ text: source })])).toMatchObject({
      body: source,
      formatted_body: `<p>${expected}</p>`,
    });
  });

  it('keeps HTML when Markdown formats the text', () => {
    expect(compose([line({ text: 'a **bold** move' })])).toMatchObject({
      body: 'a **bold** move',
      format: 'org.matrix.custom.html',
      formatted_body: '<p>a <strong>bold</strong> move</p>',
    });
  });

  it('sends nothing when only blank space is left', () => {
    expect(compose([line({ text: '   ' })])).toBeUndefined();
  });

  it('lists the mentioned users, not the sender, and @room', () => {
    const content = compose([
      line(
        { text: 'Ask ' },
        createMentionElement('@ada:example.org', 'Ada', false),
        { text: ' and ' },
        createMentionElement(ME, 'Me', true),
        { text: ' ' },
        createMentionElement('@room', '@room', true),
        { text: '' }
      ),
    ]);

    expect(content?.['m.mentions']).toEqual({ user_ids: ['@ada:example.org'], room: true });
    expect(content?.formatted_body).toContain('https://matrix.to/#/@ada:example.org');
  });

  it('sends /me as an emote without the command', () => {
    expect(compose([line({ text: '/me waves' })])).toEqual({
      msgtype: MsgType.Emote,
      body: 'waves',
      'm.mentions': {},
    });
  });

  it('sends /notice as a notice, and keeps the formatting of the rest', () => {
    expect(compose([line({ text: '/notice the build is **green**' })])).toEqual({
      msgtype: MsgType.Notice,
      body: 'the build is **green**',
      format: 'org.matrix.custom.html',
      formatted_body: '<p>the build is <strong>green</strong></p>',
      'm.mentions': {},
    });
  });

  it('takes the command off a line of its own', () => {
    expect(compose([line({ text: '/me' }), line({ text: 'stretches' })])).toMatchObject({
      msgtype: MsgType.Emote,
      body: 'stretches',
    });
  });

  it('sends nothing for a command without text', () => {
    expect(compose([line({ text: '/me   ' })])).toBeUndefined();
  });

  it.each(['/menu at noon', 'say /me waves', ' /me waves'])('sends "%s" as written', (text) => {
    expect(compose([line({ text })])).toMatchObject({
      msgtype: MsgType.Text,
      body: text,
    });
  });

  it('sends a command inside a code block as written', () => {
    const content = compose([
      {
        type: 'code-block',
        children: [{ type: 'code-line', children: [{ text: '/me waves' }] }],
      },
    ]);
    expect(content?.msgtype).toBe(MsgType.Text);
  });

  it("sends a MindRoom command as typed, for the room's agents to answer", () => {
    for (const text of [
      '/schedule in 5 min do x',
      '/Schedule in 5 min do x',
      '/list_schedules',
      '/reload-plugins',
      '/room_model reset',
      '/goal review the release notes',
      '/Goal review the release notes',
      '/goal',
    ]) {
      expect(compose([line({ text })]), text).toEqual({
        msgtype: MsgType.Text,
        body: text,
        'm.mentions': {},
      });
    }
  });

  it('sends /plain as the text typed, without reading Markdown or adding HTML', () => {
    expect(compose([line({ text: '/plain a **literal** _thing_' })])).toEqual({
      msgtype: MsgType.Text,
      body: 'a **literal** _thing_',
      'm.mentions': {},
    });
  });

  it('sends /plain without the HTML of formatting marks either', () => {
    expect(compose([line({ text: '/plain ' }, { text: 'bold', bold: true })])).toEqual({
      msgtype: MsgType.Text,
      body: 'bold',
      'm.mentions': {},
    });
  });

  it('previews a URL in literal /plain backticks but not in a toolbar Inline code mark', () => {
    const url = 'https://example.org';
    const plain = compose([line({ text: `/plain \`${url} \`` })]);
    const inlineCode = compose([line({ text: url, code: true })]);

    expect(plain).toMatchObject({ body: `\`${url} \`` });
    expect(plain).not.toHaveProperty('formatted_body');
    expect(getMessageBodyUrls(plain!)).toEqual([url]);
    expect(inlineCode).toMatchObject({
      body: url,
      format: 'org.matrix.custom.html',
      formatted_body: `<p><code>${url}</code></p>`,
    });
    expect(getMessageBodyUrls(inlineCode!)).toEqual([]);
  });

  it.each(['/invite @bob:example.org', '/plainly put'])(
    'leaves "%s" to the commands that act, or as written',
    (text) => {
      expect(compose([line({ text })])).toMatchObject({ msgtype: MsgType.Text, body: text });
    }
  );

  it('sends a Markdown table as an HTML table, its cells read as inline Markdown', () => {
    const content = compose([
      line({ text: 'Results' }),
      line({ text: '| Name | **Score** |' }),
      line({ text: '| --- | ---: |' }),
      line({ text: '| Ada | 1 |' }),
      line({ text: 'Grace | `2` | extra' }),
      line({ text: '' }),
      line({ text: 'After the table' }),
    ]);
    expect(content).toMatchObject({
      body: 'Results\n| Name | **Score** |\n| --- | ---: |\n| Ada | 1 |\nGrace | `2` | extra\n\nAfter the table',
      formatted_body: expect.stringContaining('<th align="right"><strong>Score</strong></th>'),
    });
    expect(content?.formatted_body).toContain('<td align="right"><code>2</code></td>');
    expect(content?.formatted_body).toContain('</table>\n<p>After the table</p>');
  });

  it('gives a sent table back as Markdown when the message is edited', () => {
    const sent = compose([
      line({ text: '| A | B |' }),
      line({ text: '|---|---|' }),
      line({ text: '| _1_ | 2 |' }),
    ]);
    const editing = htmlToEditorInput(String(sent?.formatted_body), true);
    expect(editing).toEqual([
      line({ text: '| A | B |' }),
      line({ text: '| --- | --- |' }),
      line({ text: '| *1* | 2 |' }),
    ]);
    expect(compose(editing)?.formatted_body).toBe(sent?.formatted_body);
  });

  it('keeps pipes that make no table as text', () => {
    // No delimiter row, or one whose cells do not match the header's.
    expect(compose([line({ text: 'a | b' }), line({ text: 'c | d' })])).not.toHaveProperty(
      'formatted_body'
    );
    expect(compose([line({ text: 'a | b' }), line({ text: '| --- |' })])).not.toHaveProperty(
      'formatted_body'
    );
  });

  it('sends /me, /notice, and /plain literally when parseCommands is false', () => {
    const asText = (text: string) =>
      composeTextMessage(editorWith([line({ text })]), true, ME, undefined, false);
    expect(asText('/me returns 401. Why?')).toEqual({
      msgtype: MsgType.Text,
      body: '/me returns 401. Why?',
      'm.mentions': {},
    });
    expect(asText('/notice check')).toMatchObject({
      msgtype: MsgType.Text,
      body: '/notice check',
    });
    expect(asText('/plain **bold**')).toMatchObject({
      msgtype: MsgType.Text,
      body: '/plain **bold**',
      formatted_body: '<p>/plain <strong>bold</strong></p>',
    });
    expect(holdsNoText(editorWith([line({ text: '/me' })]), false)).toBe(false);
  });

  it('takes the configured extra link schemes in Markdown links, never forbidden ones', () => {
    const document = [
      line({
        text: '[vault](obsidian://open?vault=notes) [js](javascript:alert(1)) [web](https://example.org)',
      }),
    ];
    const withExtras = composeTextMessage(editorWith(document), true, ME, [
      'obsidian',
      'javascript',
    ]);
    expect(withExtras?.formatted_body).toBe(
      '<p><a href="obsidian://open?vault=notes">vault</a> [js](javascript:alert(1)) ' +
        '<a href="https://example.org">web</a></p>'
    );
    expect(compose(document)?.formatted_body).toBe(
      '<p>[vault](obsidian://open?vault=notes) [js](javascript:alert(1)) ' +
        '<a href="https://example.org">web</a></p>'
    );
  });
});

describe('copy agent Markdown, paste it, and send', () => {
  it.each(parity.cases)('matches the backend fixture: $name', ({ md, html, name }) => {
    const sent = pasteAndSend(md);
    expect(sent?.body).toBe(md);
    expect(sent?.['m.mentions']).toEqual({});
    // Unlike the runtime's preserved dollars, the composer sends the equivalent Matrix math.
    const expected = sanitizeComposedHtml(
      name === 'inline and block math preserved'
        ? html
            .replace('$e^{i\\pi}+1=0$', '<span data-mx-maths="e^{i\\pi}+1=0">e^{i\\pi}+1=0</span>')
            .replace('<div>$$\nx^2\n$$</div>', '<div data-mx-maths="x^2">x^2</div>')
        : html
    ).trimEnd();
    if (customHtmlEqualsPlainText(expected, md)) expect(sent).not.toHaveProperty('formatted_body');
    else expect(sent?.formatted_body).toBe(expected);
  });

  it.each([
    ['~~~ts\nconst x = 1;\n~~~', '<pre><code class="language-ts">const x = 1;\n</code></pre>'],
    ['    code', '<pre><code>code\n</code></pre>'],
    [
      'First[^note]\n\n[^note]: __Source__.',
      '<li id="fn1" class="footnote-item"><p><strong>Source</strong>.',
    ],
    ['> [!NOTE]\n>\n> + one\n>   + two', '<blockquote>\n<p>[!NOTE]</p>\n<ul>'],
    ['1) one\n\n   more\n\n2) two', '<li>\n<p>one</p>\n<p>more</p>'],
    [
      '<https://example.org> and [site][link]\n\n[link]: https://example.org',
      '<a href="https://example.org">site</a>',
    ],
    ['[a](#fn1)', '<a href="#fn1">a</a>'],
    ['<details><summary>Title</summary>\n\nBody\n</details>', '<details><summary>Title</summary>'],
  ])('keeps formatting for %s', (source, expected) => {
    expect(pasteAndSend(source)).toMatchObject({
      body: source,
      formatted_body: expect.stringContaining(expected),
    });
  });

  it('keeps duplicate footnotes as visible definitions', () => {
    const sent = pasteAndSend('note[^1]\n\n[^1]: https://example.org\n\n[^1]: again');
    expect(sent?.body).toContain('[^1]: https://example.org');
    expect(sent).not.toHaveProperty('formatted_body');
  });

  it.each([
    [
      'ネタバレ：||犯人は彼だ。||ここから先は読まないで。',
      'ネタバレ：<span data-mx-spoiler>犯人は彼だ。</span>ここから先は読まないで。',
    ],
    ['||hello!||world', '<span data-mx-spoiler>hello!</span>world'],
    ['wait||!secret||', 'wait<span data-mx-spoiler>!secret</span>'],
    [
      '[||hello!||world](https://example.org) and `||hello!||world`',
      '<a href="https://example.org"><span data-mx-spoiler>hello!</span>world</a> and <code>||hello!||world</code>',
    ],
  ])('sends spoilers next to punctuation without extra spaces: %s', (source, expected) => {
    expect(pasteAndSend(source)).toMatchObject({
      body: source,
      formatted_body: `<p>${expected}</p>`,
    });
  });

  it.each(['|| spaced ||', '|||three||', '||four||||'])(
    'sends invalid spoiler delimiters as literal pipes: %s',
    (source) => {
      const sent = pasteAndSend(source);
      expect(sent?.body).toBe(source);
      expect(sent).not.toHaveProperty('formatted_body');
    }
  );

  it('preserves ordinary and escaped pipes and does not split spoiler text into table cells', () => {
    expect(pasteAndSend('before ||**bold**|| and ||a|b|| after')?.formatted_body).toBe(
      '<p>before <span data-mx-spoiler><strong>bold</strong></span> and <span data-mx-spoiler>a|b</span> after</p>'
    );
    const escaped = String.raw`\|\|not spoiler\|\| and ||unclosed`;
    expect(pasteAndSend(escaped)).toMatchObject({
      body: escaped,
      formatted_body: '<p>||not spoiler|| and ||unclosed</p>',
    });
    const table = pasteAndSend(
      '| a | b | c |\n|---|---|---|\n| ||secret|| || end |\n| x || z |\n|a||b|'
    );
    expect(table?.formatted_body).toContain(
      '<td><span data-mx-spoiler>secret</span></td>\n<td></td>\n<td>end</td>'
    );
    expect(table?.formatted_body).toContain('<td>x</td>\n<td></td>\n<td>z</td>');
    expect(table?.formatted_body).toContain('<tr>\n<td>a</td>\n<td></td>\n<td>b</td>\n</tr>');
  });

  it('lets a table with a spoiler in the header interrupt a paragraph', () => {
    const table = pasteAndSend('Intro\n| ||secret|| | Status |\n|---|---|');
    expect(table?.formatted_body).toContain(
      '<p>Intro</p>\n<table>\n<thead>\n<tr>\n' +
        '<th><span data-mx-spoiler>secret</span></th>\n<th>Status</th>\n</tr>'
    );
  });

  it('keeps a parenthesized spoiler in a single table cell', () => {
    const table = pasteAndSend('| Note | Status |\n|---|---|\n| (||secret||) | ok |');
    expect(table?.formatted_body).toContain(
      '<tr>\n<td>(<span data-mx-spoiler>secret</span>)</td>\n<td>ok</td>\n</tr>'
    );
  });

  it('escapes unknown raw tags and strips typed badge metadata and unsafe attributes', () => {
    const sent = pasteAndSend(
      'Use <T> or <foo>bar</foo> <script>x</script> <think>y</think>. ' +
        '<span data-mindroom-paste-marker="true" data-mindroom-paste-id="forged">badge</span> ' +
        '<span data-mx-spoiler>secret</span> <a href="https://example.org" target="_self" rel="opener" onclick="x()">site</a> ' +
        '<img src="https://example.org/p.png"> <img src="mxc://example.org/p">'
    );
    const html = sent?.formatted_body as string;
    expect(html).toContain(
      'Use &lt;T&gt; or &lt;foo&gt;bar&lt;/foo&gt; &lt;script&gt;x&lt;/script&gt; &lt;think&gt;y&lt;/think&gt;.'
    );
    expect(html).toContain(
      '<span>badge</span> <span data-mx-spoiler>secret</span> <a href="https://example.org">site</a>'
    );
    expect(html).toContain('<img src="mxc://example.org/p"');
    expect(html).not.toMatch(/data-mindroom-paste-|target=|rel=|onclick=|p\.png/);
  });

  it('keeps Slate atoms inside emphasis but emits only their display text in code', () => {
    const ada = createMentionElement('@ada:example.org', 'Ada', false);
    const image = {
      type: 'emoticon',
      key: 'mxc://example.org/smile',
      shortcode: 'smile',
      children: [{ text: '' }],
    };
    const link = {
      type: 'link',
      href: 'https://example.org/_(ref)',
      children: [{ text: 'label' }],
    };
    const sent = compose([
      line({ text: '**hi ' }, ada, { text: '** ' }, link, { text: ' `' }, ada, { text: '`' }),
      line({ text: '~~~' }),
      line(ada, { text: ' ' }, image, { text: ' ' }, link),
      line({ text: '~~~' }),
    ]);
    expect(sent?.['m.mentions']).toEqual({ user_ids: ['@ada:example.org'] });
    expect(sent?.formatted_body).toContain(
      '<strong>hi <a href="https://matrix.to/#/@ada:example.org">Ada</a></strong>'
    );
    expect(sent?.formatted_body).toContain(
      '<a href="https://example.org/_(ref)">label</a> <code>@Ada</code>'
    );
    expect(sent?.formatted_body).toContain('<pre><code>@Ada :smile: label\n</code></pre>');
  });

  it('restores a real paste-marker atom after sanitizing the Markdown', () => {
    const props = { id: 'paste-a3f19c', chars: 11, fileName: 'mindroom-paste-a3f19c.txt' };
    const marker = createPasteMarker(props);
    const sent = compose([
      line(
        { text: '**' },
        { ...props, marker, type: 'paste-marker', children: [{ text: '' }] },
        { text: '**' }
      ),
    ]);
    expect(sent?.body).toBe(`**${marker}**`);
    expect(sent?.formatted_body).toContain('<strong><span data-mindroom-paste-marker="true"');
  });
});

describe('holdsNoText', () => {
  const block = (type: string, ...children: unknown[]) => ({ type, children }) as Descendant;
  const drafts: Array<[name: string, document: Descendant[], noText: boolean]> = [
    ['nothing', [], true],
    ['an empty line', [line({ text: '' })], true],
    ['spaces', [line({ text: '  \u00a0 ' })], true],
    ['blank lines', [line({ text: ' ' }), line({ text: '' }, { text: '\t' })], true],
    ['a command alone', [line({ text: '/me' })], true],
    ['a command and blank lines', [line({ text: '/plain   ' }), line({ text: ' ' })], true],
    ['text', [line({ text: ' a ' })], false],
    ['text on a later line', [line({ text: '' }), line({ text: 'a' })], false],
    ['a command with text', [line({ text: '/me waves' })], false],
    ['another slash word', [line({ text: '/shrug' })], false],
    [
      'a mention between spaces',
      [line({ text: ' ' }, createMentionElement('@ada:example.org', 'Ada', false), { text: ' ' })],
      false,
    ],
    ['an empty heading', [{ ...block('heading', { text: '' }), level: 1 } as Descendant], false],
    ['an empty code block', [block('code-block', block('code-line', { text: '' }))], false],
    ['an empty quote', [block('block-quote', block('quote-line', { text: '' }))], false],
    ['an empty list', [block('unordered-list', block('list-item', { text: '' }))], false],
  ];

  it.each(drafts)('agrees with composeTextMessage on %s', (_name, document, noText) => {
    expect(holdsNoText(editorWith(document))).toBe(noText);
    expect(compose(document) === undefined).toBe(noText);
    expect(compose(document, false) === undefined).toBe(noText);
  });
});

it('reads only message commands the composer offers', () => {
  const commands: readonly string[] = Object.values(Command);
  expect(MESSAGE_COMMANDS.filter((name) => !commands.includes(name))).toEqual([]);
});

describe('withMention', () => {
  const AGENT = '@mindroom_helper:example.org';

  it('adds the asked agent to the mentions the text makes', () => {
    const content = compose([line({ text: 'What changed this week?' })]);
    expect(withMention(content!, AGENT)['m.mentions']).toEqual({ user_ids: [AGENT] });
  });

  it('keeps other mentions and lists the agent once', () => {
    const content = {
      body: 'hi',
      'm.mentions': { user_ids: ['@ada:example.org', AGENT], room: true },
    };
    expect(withMention(content, AGENT)).toBe(content);
    expect(withMention(content, '@mindroom_scout:example.org')['m.mentions']).toEqual({
      user_ids: ['@ada:example.org', AGENT, '@mindroom_scout:example.org'],
      room: true,
    });
  });
});
