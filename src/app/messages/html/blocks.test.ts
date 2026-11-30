import MarkdownIt from 'markdown-it';
import { describe, expect, it } from 'vitest';
import {
  MINDROOM_TOOL_REF_HTML_REG_G,
  formatMarkdownTextBodyAsHtml,
  formatMessageTextBodyAsHtml,
  parseToolRefHtml,
  parseToolRefText,
} from './blocks';

const PASTE_MARKER =
  '[[mindroom-paste:{"v":1,"id":"paste-a3f19c","chars":11,"file":"mindroom-paste-a3f19c.txt"}]]';

describe('MINDROOM_TOOL_REF_HTML_REG_G', () => {
  it('matches the formatted_body marker contract', () => {
    MINDROOM_TOOL_REF_HTML_REG_G.lastIndex = 0;
    const match = MINDROOM_TOOL_REF_HTML_REG_G.exec('🔧 <code>search_web</code> [12] ⏳');

    expect(match?.[1]).toBe('search_web');
    expect(match?.[2]).toBe('12');
    expect(match?.[3]).toBe(' ⏳');
  });
});

describe('parseToolRefHtml', () => {
  it('parses a pending HTML tool ref marker', () => {
    expect(parseToolRefHtml('🔧 <code>search_web</code> [1] ⏳')).toEqual({
      toolName: 'search_web',
      index: 1,
      pending: true,
    });
  });

  it('parses a completed HTML tool ref marker', () => {
    expect(parseToolRefHtml('🔧 <code>read_file</code> [2]')).toEqual({
      toolName: 'read_file',
      index: 2,
      pending: false,
    });
  });

  it('requires the full marker string to match', () => {
    expect(parseToolRefHtml('prefix 🔧 <code>search_web</code> [1] suffix')).toBeUndefined();
  });
});

describe('parseToolRefText', () => {
  it('parses the plain text body marker contract', () => {
    expect(parseToolRefText('🔧 `shell` [3]')).toEqual({
      toolName: 'shell',
      index: 3,
      pending: false,
    });
  });

  it('returns undefined for non-marker text', () => {
    expect(parseToolRefText('normal response text')).toBeUndefined();
  });
});

describe('formatMessageTextBodyAsHtml', () => {
  it('converts plain text tool marker lines to the formatted marker contract', () => {
    expect(
      formatMessageTextBodyAsHtml(
        [
          'Before <unsafe>',
          '',
          '🔧 `run_shell_command` [1]',
          '',
          'After & done',
          'same paragraph',
          '🔧 `edit_file` [2] ⏳',
        ].join('\n')
      )
    ).toBe(
      [
        '<p>Before &lt;unsafe&gt;</p>',
        '<p>🔧 <code>run_shell_command</code> [1]</p>',
        '<p>After &amp; done<br/>same paragraph</p>',
        '<p>🔧 <code>edit_file</code> [2] ⏳</p>',
      ].join('')
    );
  });

  it('formats paste markers and keeps tool refs parseable', () => {
    expect(
      formatMessageTextBodyAsHtml(
        [`Before ${PASTE_MARKER} after`, '', '🔧 `run_shell_command` [1]'].join('\n')
      )
    ).toBe(
      [
        '<p>Before ',
        '<span data-mindroom-paste-marker="true" data-mindroom-paste-id="paste-a3f19c" data-mindroom-paste-chars="11" data-mindroom-paste-file="mindroom-paste-a3f19c.txt">',
        '[[mindroom-paste:{&quot;v&quot;:1,&quot;id&quot;:&quot;paste-a3f19c&quot;,&quot;chars&quot;:11,&quot;file&quot;:&quot;mindroom-paste-a3f19c.txt&quot;}]]',
        '</span>',
        ' after</p>',
        '<p>🔧 <code>run_shell_command</code> [1]</p>',
      ].join('')
    );
  });

  it('returns undefined without special MindRoom markers', () => {
    expect(formatMessageTextBodyAsHtml('plain response')).toBeUndefined();
  });
});

describe('formatMarkdownTextBodyAsHtml tables', () => {
  const table = '| Fruit | Crates |\n| --- | --- |\n| Pear | 2 |';
  const markdownIt = new MarkdownIt();
  // Compare structure and cells, not editor metadata or markdown-it's alignment styles.
  const tableStructure = (html: string) =>
    html.replace(/ (?:data-md|style)="[^"]*"/g, '').replaceAll('\n', '');

  it.each([
    ['outer pipes', table],
    ['no outer pipes', 'Fruit | Crates\n--- | ---\nPear | 2'],
    ['piped single-dash delimiter', '| Fruit | Crates |\n| - | - |\n| Pear | 2 |'],
    [
      'alignments and uneven rows',
      '| Fruit | Crates |\n| :---: | ---: |\n| Pear |\n| Plum | 2 | Extra |',
    ],
    ['header only', '| Fruit | Crates |\n| --- | --- |'],
    [
      'inline formatting, escaped pipes, and HTML characters',
      '| **Fruit** | Crates |\n| --- | --- |\n| Pear \\| Plum | `2` <>& |',
    ],
  ])('matches markdown-it table structure and cells: %s', (_name, markdown) => {
    const expected = markdownIt.render(markdown);
    expect(expected).toContain('<table>');
    expect(tableStructure(formatMarkdownTextBodyAsHtml(markdown))).toBe(tableStructure(expected));
  });

  it('treats an unpiped single-dash delimiter as a list item, not a table', () => {
    expect(formatMarkdownTextBodyAsHtml('Fruit | Crates\n- | -\nPear | 2')).toBe(
      'Fruit | Crates<br/><ul data-md="*"><li>| -</li></ul>Pear | 2'
    );
  });

  it('preserves the entire list item with code pipes immediately after a table', () => {
    const markdown = `${table}\n- Count: \`sort records | uniq | wc -l\``;
    const expected = markdownIt.render(markdown);

    expect(expected).toContain('<li>Count: <code>sort records | uniq | wc -l</code></li>');
    expect(tableStructure(formatMarkdownTextBodyAsHtml(markdown))).toBe(tableStructure(expected));
  });

  it('escapes inline math in table cells once', () => {
    expect(
      formatMarkdownTextBodyAsHtml('| Fruit | Crates |\n| --- | --- |\n| Pear | $a < b & c$ |')
    ).toContain('<td><span data-mx-maths="a &lt; b &amp; c">a &lt; b &amp; c</span></td>');
  });

  it.each([
    ['```', '<pre'],
    ['$$', 'data-mx-maths='],
  ])('keeps tables literal inside %s blocks', (fence, blockHtml) => {
    const html = formatMarkdownTextBodyAsHtml(`${fence}\n${table}\n${fence}`);
    expect(html).toContain(blockHtml);
    expect(html).toContain(table);
    expect(html).not.toContain('<table');
  });

  it('keeps the table outside paragraphs beside tool markers and separators', () => {
    const html = formatMarkdownTextBodyAsHtml(
      ['Before.', '🔧 `count_crates` [1]', table, '---', 'After.'].join('\n\n')
    );
    expect(html).toBe(
      '<p>Before.</p><p>🔧 <code>count_crates</code> [1]</p>' +
        formatMarkdownTextBodyAsHtml(table) +
        '<hr/><p>After.</p>'
    );
  });

  it('falls back when a table exceeds the inline marker budget', () => {
    expect(formatMarkdownTextBodyAsHtml(`${table}\n${'|'.repeat(513)}`)).toBe('');
  });
});

describe('formatMarkdownTextBodyAsHtml', () => {
  it('renders bold text containing inline code before the sidecar arrives', () => {
    const html = formatMarkdownTextBodyAsHtml('**2. Pointed `config.yaml` at it** (line 50):');

    expect(html).toBe(
      '<strong data-md="**">2. Pointed <code data-md="`">config.yaml</code> at it</strong> (line 50):'
    );
  });

  it('renders standalone separators while preserving separators in code examples', () => {
    const html = formatMarkdownTextBodyAsHtml(
      ['Before', '', '---', '', 'After', '', '```text', '---', '```'].join('\n')
    );

    expect(html).toContain('<hr');
    expect(html).toContain('<pre data-md="```"><code class="language-text">---\n</code></pre>');
  });

  it.each(['---', '***', '___', '-----'])('renders a standalone %s separator', (separator) => {
    expect(formatMarkdownTextBodyAsHtml(separator)).toBe('<hr/>');
  });

  it.each([
    ['```', 'x', '```', '---', '', 'After'],
    ['Before', '', '---', '```', 'x', '```'],
    ['$$', 'x', '$$', '---', '', 'After'],
  ])('treats recognized code and math blocks as separator boundaries', (...lines) => {
    expect(formatMarkdownTextBodyAsHtml(lines.join('\n'))).toContain('<hr/>');
  });

  it.each(['\\---', '    ---', '> ---', '`---`', 'Heading\n---', '---\nText', '~~~\n\n---\n\n~~~'])(
    'keeps non-standalone or ambiguous separators literal: %s',
    (body) => {
      expect(formatMarkdownTextBodyAsHtml(body)).not.toContain('<hr');
    }
  );

  it('renders safe Markdown and root tool references', () => {
    expect(
      formatMarkdownTextBodyAsHtml(
        ['# Preview <unsafe>', '', 'Ready **now**.', '', '🔧 `run_shell_command` [1]'].join('\n')
      )
    ).toBe(
      [
        '<h1 data-md="#">Preview &lt;unsafe&gt;</h1>',
        '<p><br/>Ready <strong data-md="**">now</strong>.</p>',
        '<p>🔧 <code>run_shell_command</code> [1]</p>',
      ].join('')
    );
  });

  it('keeps fenced markers literal while promoting tool calls outside the fence', () => {
    const formattedBody = formatMarkdownTextBodyAsHtml(
      ['```', '🔧 `run_shell_command` [1]', PASTE_MARKER, '```', '', '🔧 `outside_tool` [2]'].join(
        '\n'
      )
    );

    expect(formattedBody).toContain('<pre data-md="```"><code>🔧 `run_shell_command` [1]\n');
    expect(formattedBody).toContain('[[mindroom-paste:{&quot;v&quot;:1');
    expect(formattedBody).not.toContain('data-mindroom-paste-marker');
    expect(formattedBody).toContain('<p>🔧 <code>outside_tool</code> [2]</p>');
    expect(formattedBody).toContain('outside_tool');
  });

  it('groups root tool markers despite unrelated inline code, strike, and math', () => {
    const formattedBody = formatMarkdownTextBodyAsHtml(
      [
        'Update `notes.md`, ~~old~~, and $x$.',
        '',
        '🔧 `read_file` [1]',
        '',
        '🔧 `edit_file` [2]',
      ].join('\n')
    );

    expect(formattedBody).toContain('<code data-md="`">notes.md</code>');
    expect(formattedBody).toContain(
      '<p>🔧 <code>read_file</code> [1]</p><p>🔧 <code>edit_file</code> [2]</p>'
    );
  });

  it('uses the parser code-fence grammar when preserving dash text', () => {
    const infoBacktick = formatMarkdownTextBodyAsHtml(['```foo`bar', '- item', '```'].join('\n'));
    const exactClose = formatMarkdownTextBodyAsHtml(
      ['```', '- inside one', '````', '- inside two', '```'].join('\n')
    );

    expect(infoBacktick).toContain('<code class="language-foo`bar">- item\n');
    expect(infoBacktick).not.toContain('* item');
    expect(exactClose).toContain('- inside one\n````\n- inside two\n');
    expect(exactClose).not.toContain('* inside');
  });

  it('keeps ambiguous fences guarded across parser-recognized blocks', () => {
    const formattedBody = formatMarkdownTextBodyAsHtml(
      ['~~~', '```', 'example', '```', '🔧 `example_tool` [1]'].join('\n')
    );

    expect(formattedBody).not.toContain('<p>🔧 <code>example_tool</code> [1]</p>');
    expect(formattedBody).toContain('example_tool');
  });

  it('does not add Markdown escapes to list-shaped tool text inside code fences', () => {
    const formattedBody = formatMarkdownTextBodyAsHtml(
      ['```', '- 🔧 `tool_name` [1]', '```'].join('\n')
    );

    expect(formattedBody).toContain('- 🔧 `tool_name` [1]');
    expect(formattedBody).not.toContain('\\`tool\\_name\\`');
  });

  it('normalizes dash lists outside parser-recognized code and math blocks', () => {
    const bodies = [
      ['~~~', '- item', '~~~'].join('\n'),
      ['   ```', '- item', '   ```'].join('\n'),
      ['$$', '- item'].join('\n'),
    ];

    bodies.forEach((body) => {
      const formattedBody = formatMarkdownTextBodyAsHtml(body);

      expect(formattedBody).toContain('<ul data-md="*">');
      expect(formattedBody).not.toContain('<ol');
    });
  });

  it('uses the parser display-math grammar when preserving dash text', () => {
    const sameLineDelimiters = formatMarkdownTextBodyAsHtml(['$$a', '- b', 'c$$'].join('\n'));
    const contentLineClose = formatMarkdownTextBodyAsHtml(
      ['$$', '- a', 'b$$', '- outside'].join('\n')
    );

    expect(sameLineDelimiters).toContain('data-mx-maths="a\n- b\nc"');
    expect(sameLineDelimiters).not.toContain('* b');
    expect(contentLineClose).toContain('data-mx-maths="- a\nb"');
    expect(contentLineClose).toContain('<ul data-md="*">');
    expect(contentLineClose).not.toContain('<ol');
  });

  it('promotes root markers when earlier inline syntax is escaped', () => {
    const formattedBody = formatMarkdownTextBodyAsHtml(
      ['Use \\`literal` and \\~~also literal~~.', '', '🔧 `tool` [1]'].join('\n')
    );

    expect(formattedBody).toContain('<p>🔧 <code>tool</code> [1]</p>');
  });

  it('drops blank separators between consecutive tool references', () => {
    expect(
      formatMarkdownTextBodyAsHtml(
        [
          '🔧 `run_shell_command` [1]',
          '',
          '',
          '🔧 `run_shell_command` [2]',
          '',
          '',
          '🔧 `run_shell_command` [3]',
        ].join('\n')
      )
    ).toBe(
      [
        '<p>🔧 <code>run_shell_command</code> [1]</p>',
        '<p>🔧 <code>run_shell_command</code> [2]</p>',
        '<p>🔧 <code>run_shell_command</code> [3]</p>',
      ].join('')
    );
  });

  // MindRoom writes each marker with a blank line on both sides; the formatted body makes those
  // lines paragraph boundaries, so the text beside a marker is a paragraph and no line is empty.
  it('turns the blank lines around tool markers into paragraph boundaries', () => {
    const marker = (name: string, index: number) => `<p>🔧 <code>${name}</code> [${index}]</p>`;

    expect(
      formatMarkdownTextBodyAsHtml(
        ['🔧 `add_memory` [1]', '', '🔧 `send_voice_message` [2]', '', 'Done.'].join('\n')
      )
    ).toBe(`${marker('add_memory', 1)}${marker('send_voice_message', 2)}<p>Done.</p>`);
    expect(
      formatMarkdownTextBodyAsHtml(
        [
          'Let me **check**.',
          '',
          '🔧 `read_file` [1]',
          '',
          '',
          'Found it.',
          '',
          'Second paragraph.',
          '',
          '🔧 `edit_file` [2] ⏳',
          '',
        ].join('\n')
      )
    ).toBe(
      [
        '<p>Let me <strong data-md="**">check</strong>.</p>',
        marker('read_file', 1),
        // A blank line inside the reply text stays.
        '<p>Found it.<br/><br/>Second paragraph.</p>',
        '<p>🔧 <code>edit_file</code> [2] ⏳</p>',
      ].join('')
    );
  });

  it('makes paragraphs only of the text beside a marker when blocks follow it', () => {
    expect(
      formatMarkdownTextBodyAsHtml(
        ['🔧 `search` [1]', '', 'Found:', '- one', '', 'Thanks.', '', '🔧 `save` [2]'].join('\n')
      )
    ).toBe(
      [
        '<p>🔧 <code>search</code> [1]</p>',
        '<p>Found:<br/></p><ul data-md="*"><li>one</li></ul><p><br/>Thanks.</p>',
        '<p>🔧 <code>save</code> [2]</p>',
      ].join('')
    );
    // Text without markers keeps the parser's lines.
    expect(formatMarkdownTextBodyAsHtml('One\n\nTwo')).toBe('One<br/><br/>Two');
  });

  it('keeps a literal marker beside a real one out of a paragraph', () => {
    expect(
      formatMarkdownTextBodyAsHtml(
        ['🔧 `read_file` [1]', '', '  🔧 `quoted_tool` [2]', '', '🔧 `edit_file` [3]'].join('\n')
      )
    ).toBe(
      [
        '<p>🔧 <code>read_file</code> [1]</p>',
        '  🔧 <code data-md="`">quoted_tool</code> [2]',
        '<p>🔧 <code>edit_file</code> [3]</p>',
      ].join('')
    );
  });

  it('renders standalone paste markers between Markdown chunks', () => {
    const formattedBody = formatMarkdownTextBodyAsHtml(
      ['Before **bold**', '', PASTE_MARKER, '', 'After *italic*'].join('\n')
    );

    expect(formattedBody).toContain('<strong data-md="**">bold</strong>');
    expect(formattedBody).toContain('data-mindroom-paste-marker="true"');
    expect(formattedBody).toContain('<i data-md="*">italic</i>');
  });

  it('keeps ambiguous inline, container, and tilde-fence markers literal', () => {
    const inlinePaste = formatMarkdownTextBodyAsHtml(`Before **bold** ${PASTE_MARKER} after`);
    const multilineCode = formatMarkdownTextBodyAsHtml(`\`\`before\n${PASTE_MARKER}\nafter\`\``);
    const listFence = formatMarkdownTextBodyAsHtml(
      ['- ~~~', '  🔧 `run_shell_command` [1]', '  ~~~'].join('\n')
    );
    const tildeFence = formatMarkdownTextBodyAsHtml(
      ['~~~', '🔧 `run_shell_command` [1]', '~~~'].join('\n')
    );

    [inlinePaste, multilineCode, listFence, tildeFence].forEach((formattedBody) => {
      expect(formattedBody).not.toContain('data-mindroom-paste-marker');
      expect(formattedBody).not.toContain('<p>🔧 <code>run_shell_command</code> [1]</p>');
    });
    expect(inlinePaste).toContain('[[mindroom-paste:');
    expect(multilineCode).toContain('[[mindroom-paste:');
  });

  it('keeps indented markers literal without suppressing root tool calls elsewhere', () => {
    const formattedBody = formatMarkdownTextBodyAsHtml(
      [
        '    🔧 `example_tool` [1]',
        '',
        '- A list item',
        '    with continuation text',
        '',
        '🔧 `read_file` [2]',
      ].join('\n')
    );

    expect(formattedBody).not.toContain('<p>🔧 <code>example_tool</code> [1]</p>');
    expect(formattedBody).toContain('example_tool');
    expect(formattedBody).toContain('<p>🔧 <code>read_file</code> [2]</p>');
  });

  it('preserves safe blockquotes, unordered dash lists, and display-math dashes', () => {
    const formattedBody = formatMarkdownTextBodyAsHtml(
      ['> Safe <unsafe> and **quoted**', '', '- alpha', '-  beta'].join('\n')
    );
    const mathBody = formatMarkdownTextBodyAsHtml(['$$', '- a + b', '$$'].join('\n'));

    expect(formattedBody).toContain('<blockquote data-md=">">');
    expect(formattedBody).toContain('&lt;unsafe&gt;');
    expect(formattedBody).toContain('<strong data-md="**">quoted</strong>');
    expect(formattedBody).toContain('<ul data-md="*">');
    expect(formattedBody).not.toContain('<ol');
    expect(mathBody).toContain('data-mx-maths="- a + b"');
  });

  it('preserves inline Markdown in ordinary wrench list prose', () => {
    const formattedBody = formatMarkdownTextBodyAsHtml(
      [
        '- prose 🔧 ordinary **bold** text',
        '- 🔧 ordinary **strong** text',
        '- 🔧 `tool` [0] **invalid** marker',
        '- 🔧 `tool<name` [1] **entity** marker',
      ].join('\n')
    );

    expect(formattedBody).toContain('<strong data-md="**">bold</strong>');
    expect(formattedBody).toContain('<strong data-md="**">strong</strong>');
    expect(formattedBody).toContain('<strong data-md="**">invalid</strong>');
    expect(formattedBody).toContain('<strong data-md="**">entity</strong>');
  });

  it('sanitizes display math exactly once', () => {
    const formattedBody = formatMarkdownTextBodyAsHtml(
      ['$$', String.raw`\begin{aligned}a & b\end{aligned}`, '$$'].join('\n')
    );

    expect(formattedBody).toContain(
      String.raw`data-mx-maths="\begin{aligned}a &amp; b\end{aligned}"`
    );
    expect(formattedBody).not.toContain('&amp;amp;');
  });

  it('sanitizes inline math exactly once', () => {
    const formattedBody = formatMarkdownTextBodyAsHtml(String.raw`When $a < b & c$, continue.`);

    expect(formattedBody).toContain(
      String.raw`<span data-mx-maths="a &lt; b &amp; c">a &lt; b &amp; c</span>`
    );
    expect(formattedBody).not.toContain('&amp;lt;');
    expect(formattedBody).not.toContain('&amp;amp;');
  });

  it('keeps dash lists unordered when later text contains inline code', () => {
    const formattedBody = formatMarkdownTextBodyAsHtml(
      ['- first', '- second', '', 'Use `x`'].join('\n')
    );

    expect(formattedBody).toContain('<ul data-md="*">');
    expect(formattedBody).not.toContain('<ol');
    expect(formattedBody).toContain('<code data-md="`">x</code>');
  });

  it('keeps root dash lists unordered with wide marker spacing', () => {
    const formattedBody = formatMarkdownTextBodyAsHtml(['-     first', '-     second'].join('\n'));

    expect(formattedBody).toContain('<ul data-md="*">');
    expect(formattedBody).not.toContain('<ol');
  });

  it('keeps nested dash lists unordered', () => {
    const formattedBody = formatMarkdownTextBodyAsHtml(['- parent', '    - child'].join('\n'));

    expect(formattedBody.match(/<ul data-md="\*">/g)).toHaveLength(2);
    expect(formattedBody).not.toContain('<ol');
  });

  it('leaves tab-indented dash text literal', () => {
    expect(formatMarkdownTextBodyAsHtml('\t- item')).toBe('\t- item');
  });

  it('keeps parser-accepted dash items unordered when content starts with whitespace', () => {
    ['-  ', '- \titem'].forEach((body) => {
      const formattedBody = formatMarkdownTextBodyAsHtml(body);

      expect(formattedBody).toContain('<ul data-md="*">');
      expect(formattedBody).not.toContain('<ol');
    });
  });

  it('falls back before recursive block or inline input reaches the parser', () => {
    const blockHeavy = Array.from({ length: 4_000 }, (_, index) => `# heading ${index}`).join('\n');
    const inlineHeavy = String.raw`\*`.repeat(513);

    expect(() => formatMarkdownTextBodyAsHtml(blockHeavy)).not.toThrow();
    expect(formatMarkdownTextBodyAsHtml(blockHeavy)).toBe('');
    expect(formatMarkdownTextBodyAsHtml(inlineHeavy)).toBe('');
  });

  it('does not count standalone tool markers against the parser budget', () => {
    const markers = Array.from(
      { length: 120 },
      (_, index) => `🔧 \`matrix_matrix_read_room_recent\` [${index + 1}]`
    );
    const formattedBody = formatMarkdownTextBodyAsHtml(
      [...markers, '', 'Done: **sent**.'].join('\n\n')
    );

    expect(
      formattedBody.match(/<p>🔧 <code>matrix_matrix_read_room_recent<\/code> \[\d+\]<\/p>/g)
    ).toHaveLength(120);
    expect(formattedBody).toContain('<strong data-md="**">sent</strong>');
    // An ambiguous `` line sends the markers through the parser, so they count again.
    expect(formatMarkdownTextBodyAsHtml([...markers, 'a `` b'].join('\n\n'))).toBe('');
  });
});
