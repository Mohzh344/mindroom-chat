import { MsgType } from 'matrix-js-sdk';
import { createEditor, type Descendant } from 'slate';
import { describe, expect, it } from 'vitest';
import { MESSAGE_COMMANDS } from '../editor/messageCommand';
import { createMentionElement, withInlineElements } from '../editor/utils';
import { Command } from './commands/useCommands';
import { composeTextMessage, holdsNoText, withMention } from './composeTextMessage';
import { htmlToEditorInput } from '../editor/input';
import { getMessageBodyUrls } from '../messages/content/bodyUrls';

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

describe('composeTextMessage', () => {
  it('sends plain text as m.text without HTML that only repeats it', () => {
    expect(compose([line({ text: 'Hello there' })])).toEqual({
      msgtype: MsgType.Text,
      body: 'Hello there',
      'm.mentions': {},
    });
  });

  it('keeps HTML when Markdown formats the text', () => {
    expect(compose([line({ text: 'a **bold** move' })])).toMatchObject({
      body: 'a **bold** move',
      format: 'org.matrix.custom.html',
      formatted_body: 'a <strong data-md="**">bold</strong> move',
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
      formatted_body: 'the build is <strong data-md="**">green</strong>',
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
      body: text.trim(),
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
    [
      '/schedule in 5 min do x',
      '/Schedule in 5 min do x',
      '/list_schedules',
      '/reload-plugins',
      '/room_model reset',
    ].forEach((text) =>
      expect(compose([line({ text })]), text).toEqual({
        msgtype: MsgType.Text,
        body: text,
        'm.mentions': {},
      })
    );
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
      formatted_body: `<code>${url}</code>`,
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
      line({ text: 'After the table' }),
    ]);
    expect(content).toMatchObject({
      body: 'Results\n| Name | **Score** |\n| --- | ---: |\n| Ada | 1 |\nGrace | `2` | extra\nAfter the table',
      formatted_body:
        'Results<br/><table data-md="|"><thead><tr><th>Name</th><th><strong data-md="**">Score</strong></th></tr></thead>' +
        '<tbody><tr><td>Ada</td><td>1</td></tr><tr><td>Grace</td><td><code data-md="`">2</code></td></tr></tbody></table>' +
        'After the table',
    });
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
      line({ text: '| _1_ | 2 |' }),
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
    expect(asText('/notice check')).toMatchObject({ msgtype: MsgType.Text, body: '/notice check' });
    expect(asText('/plain **bold**')).toMatchObject({
      msgtype: MsgType.Text,
      body: '/plain **bold**',
      formatted_body: '/plain <strong data-md="**">bold</strong>',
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
      '<a data-md href="obsidian://open?vault=notes">vault</a> [js](javascript:alert(1)) ' +
        '<a data-md href="https://example.org">web</a>'
    );
    expect(compose(document)?.formatted_body).toBe(
      '[vault](obsidian://open?vault=notes) [js](javascript:alert(1)) ' +
        '<a data-md href="https://example.org">web</a>'
    );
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
