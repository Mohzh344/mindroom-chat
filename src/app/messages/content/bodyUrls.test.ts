import { afterEach, describe, expect, it, vi } from 'vitest';

const find = vi.hoisted(() => vi.fn());
vi.mock('linkifyjs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('linkifyjs')>();
  find.mockImplementation(actual.find);
  return { ...actual, find };
});

const { getBodyUrls } = await import('./bodyUrls');

afterEach(() => find.mockClear());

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

  it('tokenizes a body once, however often its message renders', () => {
    const body = `A reply that renders on every row update ${Math.random()} https://c.example`;
    const first = getBodyUrls(body);
    expect(getBodyUrls(body)).toBe(first);
    expect(getBodyUrls(body)).toEqual(['https://c.example']);
    expect(find).toHaveBeenCalledTimes(1);
  });
});
