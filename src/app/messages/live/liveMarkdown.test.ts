import { describe, expect, it } from 'vitest';
import parity from './__fixtures__/live-markdown-parity-v1.json';
import { renderLiveMarkdown } from './liveMarkdown';
import { sanitizeCustomHtml } from '../../rich-text/sanitize';
import { cpuNow } from '../../../test/utils/cpuNow';

describe('live reply Markdown', () => {
  it.each(parity.cases.map((testCase) => [testCase.name, testCase] as const))(
    'renders like the runtime: %s',
    (_name, { md, html }) => {
      expect(renderLiveMarkdown(md)).toBe(html);
    }
  );

  it.each([
    ['a processing instruction', '<?php echo 1; ?>', '<p>&lt;?php echo 1; ?&gt;</p>\n'],
    ['a declaration', '<!DOCTYPE html>', '<p>&lt;!DOCTYPE html&gt;</p>\n'],
    [
      'an indented disallowed tag',
      '  <iframe src="x">',
      '<p>&lt;iframe src=&quot;x&quot;&gt;</p>\n',
    ],
  ])('escapes %s that opens a line', (_name, md, html) => {
    expect(renderLiveMarkdown(md)).toBe(html);
  });

  // Not in the parity fixture: the runtime's sanitizer also escapes the comment and the `<` in the value.
  it.each([
    [
      'a comment',
      'Before <!-- <title --> **after**',
      '<p>Before <!-- <title --> <strong>after</strong></p>\n',
    ],
    [
      'a quoted attribute value',
      'See <img src="mxc://example.org/image" alt="<title excerpt"> then **bold**',
      '<p>See <img src="mxc://example.org/image" alt="<title excerpt"> then <strong>bold</strong></p>\n',
    ],
    [
      "a quoted value of an attribute markdown-it's grammar rejects",
      `<p><img 1=2 src="mxc://example.org/image" alt="<title name='&amp;'>"></p>`,
      `<p><img 1=2 src="mxc://example.org/image" alt="<title name='&amp;'>"></p>`,
    ],
  ])('leaves a <title inside %s as it is', (_name, md, html) => {
    expect(renderLiveMarkdown(md)).toBe(html);
  });

  it('keeps HTML openers inside fenced code as code', () => {
    expect(renderLiveMarkdown('```\n<!-- note -->\n<script>\n```')).toBe(
      '<pre><code>&lt;!-- note --&gt;\n&lt;script&gt;\n</code></pre>\n'
    );
  });

  it('separates a complete block HTML line from the Markdown after it', () => {
    expect(renderLiveMarkdown('<div>box</div>\n**after**')).toBe(
      '<div>box</div>\n<p><strong>after</strong></p>\n'
    );
    expect(renderLiveMarkdown('<hr>\n```\ncode\n```')).toBe(
      '<hr>\n<pre><code>code\n</code></pre>\n'
    );
  });

  it('checks the raw line before a fence, but the escaped line between prose lines', () => {
    expect(renderLiveMarkdown('<div>\n<div-extra>box</div>\n**after**')).toBe(
      '<div>\n&lt;div-extra&gt;box&lt;/div&gt;\n**after**'
    );
    expect(renderLiveMarkdown('<div>\r\n<div-extra>box</div>\r\n~~~html\r<!-- note -->')).toBe(
      '<div>\n&lt;div-extra&gt;box&lt;/div&gt;\n<pre><code class="language-html">&lt;!-- note --&gt;</code></pre>\n'
    );
  });

  it('keeps math openers left unclosed in a quote apart from the math block after it', () => {
    expect(renderLiveMarkdown('> $$a\n\n$$b\nc$$')).toBe(
      '<blockquote>\n<p>$$a</p>\n</blockquote>\n<div>$$\nb\nc\n$$</div>\n'
    );
  });

  it('stays fast on a long whitespace run and on many unclosed math openers', () => {
    const start = cpuNow();
    expect(renderLiveMarkdown(`${' '.repeat(64_000)}x\ny`)).toBe(
      `<pre><code>${' '.repeat(63_996)}x\n</code></pre>\n<p>y</p>\n`
    );
    expect(renderLiveMarkdown('$$a\n\n'.repeat(20_000))).toBe('<p>$$a</p>\n'.repeat(20_000));
    expect(cpuNow() - start).toBeLessThan(1000);
  });

  it('reads dollars next to digits and spaces as text, like currency', () => {
    expect(renderLiveMarkdown('Costs 5$ or $ 6 and $7')).toBe('<p>Costs 5$ or $ 6 and $7</p>\n');
    expect(renderLiveMarkdown('$a*b*c$ but *d*')).toBe('<p>$a*b*c$ but <em>d</em></p>\n');
  });

  it('renders Markdown footnotes matching the backend wire format including repeated refs', () => {
    expect(renderLiveMarkdown('Note[^1] and again[^1].\n\n[^1]: Detail.')).toBe(
      [
        '<p>Note<sup class="footnote-ref"><a href="#fn1" id="fnref1">[1]</a></sup> and again<sup class="footnote-ref"><a href="#fn1" id="fnref1:1">[1:1]</a></sup>.</p>',
        '<hr class="footnotes-sep">',
        '<section class="footnotes">',
        '<ol class="footnotes-list">',
        '<li id="fn1" class="footnote-item"><p>Detail. <a href="#fnref1" class="footnote-backref">↩︎</a> <a href="#fnref1:1" class="footnote-backref">↩︎</a></p>',
        '</li>',
        '</ol>',
        '</section>',
        '',
      ].join('\n')
    );
  });

  it('keeps inline footnote syntax ^[a-z] and undefined streaming [^1] refs as literal text', () => {
    expect(renderLiveMarkdown('Regex ^[a-z]+ matches letters.')).toBe(
      '<p>Regex ^[a-z]+ matches letters.</p>\n'
    );
    expect(renderLiveMarkdown('Claim[^1] before definition arrives.')).toBe(
      '<p>Claim[^1] before definition arrives.</p>\n'
    );
  });

  it('numbers named footnotes by first reference and allows section blocks', () => {
    const html = renderLiveMarkdown('First[^alpha], second[^beta].\n\n[^beta]: B.\n[^alpha]: A.');
    expect(html).toContain('<a href="#fn1" id="fnref1">[1]</a>');
    expect(html).toContain('<a href="#fn2" id="fnref2">[2]</a>');
    expect(html).toContain('<li id="fn1" class="footnote-item"><p>A.');
    expect(html).toContain('<li id="fn2" class="footnote-item"><p>B.');
    expect(renderLiveMarkdown('<section>box</section>\n**after**')).toBe(
      '<section>box</section>\n<p><strong>after</strong></p>\n'
    );
  });

  it('falls back to literal text on duplicate footnote definitions without losing URL-only sources', () => {
    const duplicateProse = renderLiveMarkdown(
      'First[^1].\n\n[^1]: First source.\n\nSecond[^1].\n\n[^1]: Second source.'
    );
    expect(duplicateProse).not.toContain('class="footnote-ref"');
    expect(duplicateProse).toContain('[^1]: First source.');
    expect(duplicateProse).toContain('[^1]: Second source.');

    const duplicateUrls = renderLiveMarkdown(
      [
        'Alpha[^1].',
        '',
        '[^1]: https://example.com',
        '',
        'Beta[^1] and [docs].',
        '',
        '[^1]: https://example.org',
        '',
        '[docs]: https://docs.example.com',
      ].join('\n')
    );
    expect(duplicateUrls).not.toContain('class="footnote-ref"');
    expect(duplicateUrls).toContain('<p>[^1]: https://example.com</p>');
    expect(duplicateUrls).toContain('<p>[^1]: https://example.org</p>');
    expect(duplicateUrls).toContain('<a href="https://docs.example.com">docs</a>');
  });

  it('counts nested definitions, falling back only when their labels repeat', () => {
    expect(renderLiveMarkdown('Note[^a] and [^b].\n\n[^a]: Outer.\n\n    [^b]: Inner.')).toContain(
      '<li id="fn2" class="footnote-item"><p>Inner.'
    );
    expect(renderLiveMarkdown('[^a]: Outer.\n\n    [^a]: Inner.')).toBe(
      '<p>[^a]: Outer.</p>\n<pre><code>[^a]: Inner.\n</code></pre>\n'
    );
  });

  it('does not false-flag a paragraph-interrupting or code-fenced single footnote definition', () => {
    const interrupting = renderLiveMarkdown('Note[^1]\n[^1]: Detail.');
    expect(interrupting).toContain(
      '<sup class="footnote-ref"><a href="#fn1" id="fnref1">[1]</a></sup>'
    );
    expect(interrupting).toContain(
      '<li id="fn1" class="footnote-item"><p>Detail. <a href="#fnref1" class="footnote-backref">↩︎</a></p>'
    );

    const withCodeBlock = renderLiveMarkdown(
      'Note[^1].\n\n```\n[^1]: Not a definition.\n```\n\n[^1]: Real detail.'
    );
    expect(withCodeBlock).toContain(
      '<sup class="footnote-ref"><a href="#fn1" id="fnref1">[1]</a></sup>'
    );
    expect(withCodeBlock).toContain('<li id="fn1" class="footnote-item"><p>Real detail.');
    expect(withCodeBlock).toContain('<code>[^1]: Not a definition.\n</code>');
  });

  it('keeps HTML comments and blocks unescaped for CommonMark parsing only when commonMarkHtml is true', () => {
    expect(renderLiveMarkdown('<!-- note -->\n**after**')).toBe(
      '<p>&lt;!-- note --&gt;<br>\n<strong>after</strong></p>\n'
    );
    expect(renderLiveMarkdown('<!-- note -->\n**after**', { commonMarkHtml: true })).toBe(
      '<!-- note -->\n<p><strong>after</strong></p>\n'
    );
    expect(
      renderLiveMarkdown('<!-- <script>alert(1)</script> -->\n**after**', {
        commonMarkHtml: true,
      })
    ).toBe('<!-- <script>alert(1)</script> -->\n<p><strong>after</strong></p>\n');
    expect(
      renderLiveMarkdown('<!-- note --><script>alert(1)</script>', { commonMarkHtml: true })
    ).toBe('<!-- note -->&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(
      renderLiveMarkdown('<script>alert(1)</script>\n\n**after**', { commonMarkHtml: true })
    ).toBe('&lt;script&gt;alert(1)&lt;/script&gt;\n<p><strong>after</strong></p>\n');

    const doctype = renderLiveMarkdown('<!DOCTYPE html>\n**after**', { commonMarkHtml: true });
    expect(doctype).toBe('<!DOCTYPE html>\n<p><strong>after</strong></p>\n');
    expect(sanitizeCustomHtml(doctype ?? '').trim()).toBe('<p><strong>after</strong></p>');

    const processingInstruction = renderLiveMarkdown('<?php echo 1; ?>\n**after**', {
      commonMarkHtml: true,
    });
    expect(processingInstruction).toBe('<?php echo 1; ?>\n<p><strong>after</strong></p>\n');
    expect(sanitizeCustomHtml(processingInstruction ?? '').trim()).toBe(
      '<p><strong>after</strong></p>'
    );
  });

  it('parses multiline HTML comments across disallowed tags, fenced code, and list items', () => {
    const pictureComment = renderLiveMarkdown('<!-- <picture>\n</picture> -->\n\n## Setup', {
      commonMarkHtml: true,
    });
    expect(pictureComment).toBe('<!-- <picture>\n</picture> -->\n<h2>Setup</h2>\n');
    expect(sanitizeCustomHtml(pictureComment ?? '').trim()).toBe('<h2>Setup</h2>');

    const scriptComment = renderLiveMarkdown('<!-- note\n<script>x</script>\n-->\n\n## After', {
      commonMarkHtml: true,
    });
    expect(scriptComment).toBe('<!-- note\n<script>x</script>\n-->\n<h2>After</h2>\n');
    expect(sanitizeCustomHtml(scriptComment ?? '').trim()).toBe('<h2>After</h2>');

    const fencedInComment = renderLiveMarkdown(
      ['<!-- <figure>', '```sh', 'npm test', '```', '</figure> -->', '', '## Install'].join('\n'),
      { commonMarkHtml: true }
    );
    expect(fencedInComment).toBe(
      '<!-- <figure>\n```sh\nnpm test\n```\n</figure> -->\n<h2>Install</h2>\n'
    );
    const sanitizedFencedInComment = sanitizeCustomHtml(fencedInComment ?? '').trim();
    expect(sanitizedFencedInComment).toBe('<h2>Install</h2>');
    expect(sanitizedFencedInComment).not.toContain('<!--');

    const listComment = renderLiveMarkdown(
      ['- <!-- <picture>', '  </picture> -->', '', '## Setup'].join('\n'),
      { commonMarkHtml: true }
    );
    expect(listComment).toBe(
      '<ul>\n<li>\n<!-- <picture>\n</picture> -->\n</li>\n</ul>\n<h2>Setup</h2>\n'
    );
    const sanitizedListComment = sanitizeCustomHtml(listComment ?? '');
    expect(sanitizedListComment).toContain('<h2>Setup</h2>');
    expect(sanitizedListComment).not.toContain('<!--');
    expect(sanitizedListComment).not.toContain('picture');

    const afterPictureComment = renderLiveMarkdown(
      '<!-- <picture>\n</picture> -->\n<picture>after</picture>',
      { commonMarkHtml: true }
    );
    expect(afterPictureComment).toBe(
      '<!-- <picture>\n</picture> -->\n<p><picture>after</picture></p>\n'
    );
    expect(sanitizeCustomHtml(afterPictureComment ?? '').trim()).toBe('<p>after</p>');

    expect(renderLiveMarkdown('<!-->\n**after**', { commonMarkHtml: true })).toBe(
      '<!-->\n<p><strong>after</strong></p>\n'
    );
    expect(renderLiveMarkdown('<!--->\n**after**', { commonMarkHtml: true })).toBe(
      '<!--->\n<p><strong>after</strong></p>\n'
    );
  });

  it.each([
    ['fenced code', '```\n<!-- slot -->\n```', '<pre><code>&lt;!-- slot --&gt;\n</code></pre>\n'],
    [
      'list-indented fences',
      '- Example:\n    ~~~html\n    <!-- slot -->\n    ~~~',
      '<ul>\n<li>Example:<pre><code class="language-html">&lt;!-- slot --&gt;\n</code></pre>\n</li>\n</ul>\n',
    ],
    [
      'list-marker fences',
      '- ```html\n  <!-- slot -->\n  ```',
      '<ul>\n<li>\n<pre><code class="language-html">&lt;!-- slot --&gt;\n</code></pre>\n</li>\n</ul>\n',
    ],
    [
      'blockquote indented code',
      '>     <!-- slot -->',
      '<blockquote>\n<pre><code>&lt;!-- slot --&gt;\n</code></pre>\n</blockquote>\n',
    ],
    [
      'inline code spans',
      'Use `<!-- slot -->` here',
      '<p>Use <code>&lt;!-- slot --&gt;</code> here</p>\n',
    ],
  ])('preserves comments inside %s when commonMarkHtml is true', (_name, md, html) => {
    expect(renderLiveMarkdown(md, { commonMarkHtml: true })).toBe(html);
  });
});
