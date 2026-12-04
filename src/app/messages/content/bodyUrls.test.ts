import { afterEach, describe, expect, it, vi } from 'vitest';
import { NATIVE_APP_WEB_ORIGIN } from '../../native/nativeAppOrigin';
import * as htmlParser from '../../rich-text/parseHtml';

const find = vi.hoisted(() => vi.fn());
vi.mock('linkifyjs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('linkifyjs')>();
  find.mockImplementation(actual.find);
  return { ...actual, find };
});

const { getBodyUrls, getMessageBodyUrls } = await import('./bodyUrls');

afterEach(() => {
  find.mockClear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('getBodyUrls', () => {
  it('lists each http(s) URL once, in order, and skips other links', () => {
    expect(
      getBodyUrls(
        'See https://a.example/x and http://b.example, mailto:me@example.org, then https://a.example/x again'
      )
    ).toEqual(['https://a.example/x', 'http://b.example']);
  });

  it('skips bare domains but defaults www links to HTTPS', () => {
    expect(getBodyUrls('http://b.example then example.org')).toEqual(['http://b.example']);
    expect(getBodyUrls('www.example.org')).toEqual(['https://www.example.org']);
  });

  it('skips Matrix identifier server names while keeping explicit links', () => {
    expect(getBodyUrls('@alice:example.org #lobby:example.net !room:example.com')).toEqual([]);
    expect(getBodyUrls('ping @a:example.org and https://example.org/page')).toEqual([
      'https://example.org/page',
    ]);
  });

  it('does not mistake filenames for links', () => {
    expect(getBodyUrls('see README.md and main.rs, run deploy.sh, edit config.py')).toEqual([]);
  });

  it('applies the same rule in CJK prose without guessing at mentions', () => {
    expect(getBodyUrls('@alice，先看「example.org」，10:30聊。')).toEqual([]);
    expect(getBodyUrls('@alice，先看 https://example.org ，10:30聊。')).toEqual([
      'https://example.org',
    ]);
  });

  it('uses rendered HTML instead of the plain fallback and skips code and hidden subtrees', () => {
    const html = [
      'prefix<code>https://inline.example/</code>https://visible.example/',
      '<pre><code><a href="https://fenced.example/">example</a></code></pre>',
      '<mx-reply><a href="https://reply.example/">quoted link</a></mx-reply>',
      '<span data-mx-maths="x">https://math.example/</span>',
      '<div data-mx-maths=""><a href="https://math-block.example/">example</a></div>',
    ].join('');
    expect(getBodyUrls('https://fallback.example/', html)).toEqual(['https://visible.example/']);
  });

  it.each([
    '<span data-mx-spoiler>https://secret.example/</span>',
    '<span data-mx-spoiler><a href="https://secret.example/">secret</a></span>',
    '<a href="https://secret.example/"><span data-mx-spoiler>The ending</span></a>',
  ])('does not preview a spoiler URL in %s', (html) => {
    expect(getBodyUrls('https://secret.example/', html)).toEqual([]);
  });

  it.each([
    [
      '<details><summary>See <a href="https://visible.example/">info</a></summary>' +
        '<p><a href="https://hidden.example/">hidden</a></p></details>',
      ['https://visible.example/'],
    ],
    ['<details><p>https://hidden.example/</p></details>', []],
    [
      '<details open><summary>Info</summary><p><a href="https://visible.example/">shown</a></p></details>',
      ['https://visible.example/'],
    ],
  ])('previews only visible disclosure links in %s', (html, urls) => {
    expect(getBodyUrls('', html)).toEqual(urls);
  });

  it.each(['style', 'script', 'textarea', 'option', 'noscript', 'iframe', 'template'])(
    'skips the contents of %s',
    (tag) => {
      expect(
        getBodyUrls('', `before<${tag}>https://hidden.example/</${tag}>https://kept.example/`)
      ).toEqual(['https://kept.example/']);
    }
  );

  it('finds text and anchor destinations in order, without using link labels', () => {
    const html = [
      '<p>https://first.example/<a href=" https://real.example/?a=1&amp;b=2 ">',
      '<code>https://label.example/</code></a>https://next.example/</p>',
      '<div><a href="https://target.example/">https://fake.example/</a></div>',
      '<p><a>www.inline.example.org</a><br>https://first.example/</p>',
    ].join('');
    expect(getBodyUrls('', html)).toEqual([
      'https://first.example/',
      'https://real.example/?a=1&b=2',
      'https://next.example/',
      'https://target.example/',
      'https://www.inline.example.org',
    ]);
  });

  it('does not turn non-HTTP or malformed hrefs or their labels into previews', () => {
    const hrefs = [
      'mailto:example.org',
      'ftp://example.org',
      'javascript:void(0)',
      '/local',
      '//example.org',
      'www.example.org',
      'https://',
    ];
    const html = hrefs.map((href) => `<a href="${href}">https://label.example/</a>`).join('');
    expect(getBodyUrls('', html)).toEqual([]);
  });

  it.each([
    [
      '<p>Chart:</p><p><img alt="Chart" src="https://charts.example/sales.png"></p>',
      ['https://charts.example/sales.png'],
    ],
    [
      '<a href="https://page.example/"><img src="https://charts.example/thumb.png"></a>',
      ['https://page.example/'],
    ],
    ['<img src="mxc://example.org/abc">', []],
    ['<span data-mx-spoiler><img src="https://charts.example/secret.png"></span>', []],
  ])('returns the preview candidates for %s', (html, urls) => {
    expect(getBodyUrls('', html)).toEqual(urls);
  });

  it.each(['user:pass', 'user'])(
    'rejects embedded credentials (%s) in text and HTML',
    (userInfo) => {
      const url = `https://${userInfo}@example.org/dashboard`;
      expect(getBodyUrls(`Dashboard: ${url}`)).toEqual([]);
      expect(getBodyUrls('', `<a href="${url}">Dashboard</a>`)).toEqual([]);
      expect(getBodyUrls('', `<img src="${url}">`)).toEqual([]);
    }
  );

  it('does not scan the plain fallback when the HTML parser throws', () => {
    const html = '<svg><template></template></svg>';
    const parse = vi.spyOn(htmlParser, 'parseHtmlToDom').mockImplementationOnce(() => {
      throw new TypeError('Invalid template element');
    });
    expect(
      getMessageBodyUrls({
        body: 'https://secret.example/',
        format: 'org.matrix.custom.html',
        formatted_body: html,
      })
    ).toEqual([]);
    expect(parse).toHaveBeenCalledExactlyOnceWith(html);
    expect(find).not.toHaveBeenCalled();
  });

  it('separates block text but supports text split by inline markup', () => {
    expect(getBodyUrls('', '<p>word</p><p>https://exa<b>mple</b>.org/</p>tail')).toEqual([
      'https://example.org/',
    ]);
  });

  it('keeps plain and formatted cache entries separate for the same input', () => {
    const input = '<code> https://cached.example/ </code>';
    expect(getBodyUrls(input)).toEqual(['https://cached.example/']);
    expect(getBodyUrls(input, input)).toEqual([]);
    expect(getBodyUrls(input, '')).toEqual(['https://cached.example/']);
    expect(find).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['org.matrix.custom.html', ''],
    ['org.matrix.custom.html', 42],
    ['other', '<code>https://kept.example/</code>'],
  ])('uses the plain body with format %s and formatted_body %s', (format, formatted_body) => {
    expect(
      getMessageBodyUrls({
        body: '> <@reader:example.org> https://quoted.example/\n\n` https://kept.example/ `',
        format,
        formatted_body,
      })
    ).toEqual(['https://kept.example/']);
  });

  it.each([
    'https://matrix.to/#/!room:example.org/$event1?via=example.org',
    'https://matrix.to/#/@alice:example.org',
    'http://matrix.to/#/!room:example.org',
    'www.matrix.to/#/!room:example.org',
    'https://matrix.to/',
    `${NATIVE_APP_WEB_ORIGIN}/!room:example.org`,
    `${NATIVE_APP_WEB_ORIGIN}/!room:example.org/$event1?threadId=$root`,
  ])('skips the preview for %s', (url) => {
    expect(getBodyUrls(url)).toEqual([]);
  });

  it('keeps other URLs in body order when a Matrix permalink is mixed in', () => {
    expect(
      getBodyUrls(
        'https://matrix.org/docs/ https://matrix.to/#/!room:example.org https://example.org/article'
      )
    ).toEqual(['https://matrix.org/docs/', 'https://example.org/article']);
  });

  it('tokenizes a body once but filters app permalinks against the current origin each time', () => {
    const body = 'https://chat.example.org/!room:example.org/$event1?focusEvent=1';
    vi.stubGlobal('window', { location: { origin: 'https://chat.example.org' } });
    expect(getBodyUrls(body)).toEqual([]);

    vi.stubGlobal('window', { location: { origin: 'https://chat.example.net' } });
    expect(getBodyUrls(body)).toEqual([body]);
    expect(find).toHaveBeenCalledTimes(1);
  });
});
