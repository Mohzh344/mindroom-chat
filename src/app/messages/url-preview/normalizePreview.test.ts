import type { IPreviewUrlResponse } from 'matrix-js-sdk';
import { describe, expect, it } from 'vitest';
import { extractYouTubeEmbed, normalizePreview } from './normalizePreview';

const article = 'https://journal.example/notes';
const youtube = 'https://youtu.be/ExAmplE_0-1';
const embed = 'https://www.youtube-nocookie.com/embed/ExAmplE_0-1?autoplay=1&rel=0';
const image = 'mxc://media.example/cover';
const video = 'mxc://media.example/clip';
const photo = { kind: 'image', url: image };
const author = { name: 'Sample Naturalist', handle: 'sample.test' };
const post = { version: 1, kind: 'post', platform: 'x', author, text: 'A pocket field guide.' };
// The SDK's Open Graph type is narrower than the JSON the homeserver sends.
const normalizeWire = (raw: unknown, url: string, options?: { compact?: boolean }) =>
  normalizePreview(raw as IPreviewUrlResponse, url, options);

describe('extractYouTubeEmbed', () => {
  it.each([
    youtube,
    'https://youtube.com/watch?v=ExAmplE_0-1',
    'https://www.youtube.com/watch?list=playlist&v=ExAmplE_0-1',
    'https://m.youtube.com/watch?v=ExAmplE_0-1',
    'https://music.youtube.com/watch?v=ExAmplE_0-1',
    'http://youtube.com/shorts/ExAmplE_0-1',
    'https://www.youtube.com/shorts/ExAmplE_0-1',
    'https://youtube.com/live/ExAmplE_0-1',
    'https://www.youtube.com/live/ExAmplE_0-1',
  ])('builds an embed from %s', (url) => {
    expect(extractYouTubeEmbed(url)).toBe(embed);
  });

  it.each([
    ['t=1m30s', 90],
    ['t=90', 90],
    ['start=90', 90],
    ['t=1h2m3s', 3723],
    ['t=0', 0],
    ['t=-90', 0],
    ['t=1.5', 0],
    ['t=90oops', 0],
    ['t=1m-30s', 0],
    ['t=9007199254740992', 0],
    ['start=9e4', 0],
    ['t=90%26rel%3D1', 0],
  ])('handles timestamp %s without letting it alter the embed URL', (query, seconds) => {
    expect(extractYouTubeEmbed(`${youtube}?${query}`)).toBe(
      seconds ? `${embed}&start=${seconds}` : embed
    );
  });

  it.each([
    'https://youtube.com/watch?v=short',
    'https://youtube.com/watch?v=ExAmplE_0-1x',
    'https://youtube.com/watch?v=ExAmplE_0.%40',
    'https://youtube.com/watch?v=ExAmplE_0-1%0A',
    'https://youtu.be/ExAmplE_0-1/extra',
    'https://youtube.com/embed/ExAmplE_0-1',
    'https://youtu.be.example/ExAmplE_0-1',
    'https://youtube.com@not-youtube.example/watch?v=ExAmplE_0-1',
    'https://pretender.example@youtube.com/watch?v=ExAmplE_0-1',
    'https://youtube.com:1234/watch?v=ExAmplE_0-1',
    'https://m.youtube.com/shorts/ExAmplE_0-1',
    '//youtu.be/ExAmplE_0-1',
    'javascript:https://youtu.be/ExAmplE_0-1',
  ])('does not embed %s', (url) => {
    expect(extractYouTubeEmbed(url)).toBeUndefined();
  });
});

describe('normalizePreview', () => {
  it('uses the original destination and hostname even when a publisher spoofs og:url', () => {
    expect(
      normalizeWire({ 'og:url': youtube, 'og:description': 'Field guide' }, article)
    ).toMatchObject({
      url: article,
      host: 'journal.example',
      siteName: undefined,
      variant: 'text',
      isEmpty: false,
    });
  });

  it.each([{ 'og:title': 'Atlas' }, { 'og:title': 'Atlas', 'og:site_name': 'Journal' }])(
    'treats %j as empty without a description or media',
    (raw) => {
      expect(normalizeWire(raw, article)).toMatchObject({ isEmpty: true });
    }
  );

  it.each(['javascript:alert(1)', 'file:///guide', '//journal.example', 'about:blank', 'https://'])(
    'rejects unsafe original URL %s even with a safe og:url',
    (url) => {
      expect(normalizeWire({ 'og:title': 'Hi', 'og:url': article }, url)).toMatchObject({
        url: undefined,
        isEmpty: true,
      });
    }
  );

  it('only treats renderable fields as content and silently ignores non-MXC URLs', () => {
    expect(
      normalizeWire(
        {
          'og:site_name': 'Journal',
          'og:title': ' ',
          'og:image': 'https://media.example/cover',
          'og:video': 'https://media.example/clip',
          'og:video:type': 'video/webm',
        },
        article
      )
    ).toMatchObject({
      isEmpty: true,
      imageMxc: undefined,
      videoMxc: undefined,
    });
    expect(normalizeWire({}, youtube)).toMatchObject({ variant: 'youtube', isEmpty: true });
  });

  it('only counts a video without an image when the player is shown', () => {
    const raw = { 'og:title': 'Clip', 'og:video': video };
    expect(normalizeWire(raw, article, { compact: true }).isEmpty).toBe(true);
    expect(normalizeWire(raw, article, { compact: false }).isEmpty).toBe(false);
  });

  it.each([
    [{ 'og:description': 'Field guide' }, article, false, 'text'],
    [{ 'og:image': image }, article, false, 'compact'],
    [
      { 'og:image': image, 'og:image:width': 399, 'og:image:height': 200 },
      article,
      false,
      'compact',
    ],
    [
      { 'og:image': image, 'og:image:width': 600, 'og:image:height': 600 },
      article,
      false,
      'compact',
    ],
    [
      { 'og:image': image, 'og:image:width': 400, 'og:image:height': 320 },
      article,
      false,
      'banner',
    ],
    [
      { 'og:image': image, 'og:image:width': '960', 'og:image:height': '540' },
      article,
      false,
      'banner',
    ],
    [{ 'og:image': image, 'twitter:card': 'summary_large_image' }, article, false, 'banner'],
    [{ 'og:image': image, 'twitter:card': 'summary_large_image' }, article, true, 'compact'],
    [{ 'og:video': video }, article, false, 'video'],
    [{ 'og:video': video, 'og:video:type': 'video/webm' }, article, false, 'video'],
    [
      { 'og:video': video, 'og:video:type': 'text/html', 'og:image': image },
      article,
      false,
      'compact',
    ],
    [{ 'og:video': video, 'og:image': image }, article, true, 'compact'],
    [{ 'og:title': 'Film', 'og:video': video }, youtube, false, 'youtube'],
    [{ 'og:title': 'Film' }, youtube, true, 'youtube'],
  ] as const)(
    'selects the variant for %j (source: %s, compact: %s)',
    (raw, url, compact, variant) => {
      expect(normalizeWire(raw, url, { compact })).toMatchObject({ variant, isEmpty: false });
    }
  );

  it('reads both platforms and a typed, bounded, one-level post', () => {
    const raw = {
      'io.mindroom.preview': {
        ...post,
        platform: 'bluesky',
        text: '',
        author: { ...author, avatar: image, verified: true },
        created_at: '2026-06-01T12:00:00Z',
        media: [
          {
            kind: 'video',
            url: video,
            thumbnail: image,
            width: 960,
            height: 540,
            alt: 'Stream',
            mime_type: 'video/webm',
          },
          photo,
          photo,
          photo,
          photo,
        ],
        quote: {
          author: { handle: '@quoted.test' },
          text: 'The first edition.',
          url: article,
          media_thumbnail: image,
          quote: post,
        },
      },
    };
    const result = normalizeWire(raw, article);
    expect(result.isEmpty).toBe(false);
    expect(result.post).toMatchObject({
      platform: 'bluesky',
      createdAt: '2026-06-01T12:00:00Z',
      author: { ...author, avatar: image, verified: true },
      quote: {
        author: { name: 'quoted.test', handle: 'quoted.test' },
        url: article,
        host: 'journal.example',
        thumbnail: image,
      },
    });
    expect(result.post?.quote).not.toHaveProperty('quote');
    expect(result.post?.media).toHaveLength(4);
    expect(result.post?.media[0]).toEqual({
      kind: 'video',
      url: video,
      thumbnail: image,
      width: 960,
      height: 540,
      alt: 'Stream',
      mimeType: 'video/webm',
    });
    expect(normalizeWire({ 'io.mindroom.preview': post }, article).post?.platform).toBe('x');
  });

  it('drops remote URLs out of an otherwise valid structured post', () => {
    const remote = 'https://publisher.example/track';
    const { post: result } = normalizeWire(
      {
        'io.mindroom.preview': {
          ...post,
          author: { ...author, avatar: remote },
          media: [
            { kind: 'image', url: remote },
            { ...photo, thumbnail: remote },
          ],
          quote: { author, text: 'A quote', media_thumbnail: remote },
        },
      },
      article
    );
    expect(result?.author.avatar).toBeUndefined();
    expect(result?.quote?.thumbnail).toBeUndefined();
    expect(result?.media).toMatchObject([{ url: image, thumbnail: undefined }]);
  });

  it.each(['', undefined])('keeps a quote-only post when the parent text is %j', (parentText) => {
    const quote = { author, text: 'The first edition.', url: 'https://quoted.example:8443/notes' };
    const preview = normalizeWire(
      { 'io.mindroom.preview': { ...post, text: parentText, media: [], quote } },
      article
    );
    expect(preview.isEmpty).toBe(false);
    expect(preview.post).toMatchObject({
      text: '',
      quote: { ...quote, host: 'quoted.example:8443' },
    });
  });

  it.each([
    null,
    'not an object',
    { author: {}, text: 'Quote' },
    { author, text: ' ' },
    { author, text: 'Quote', url: 'javascript:alert(1)' },
  ])('drops optional malformed quote %j but keeps a renderable parent', (quote) => {
    expect(
      normalizeWire({ 'io.mindroom.preview': { ...post, quote } }, article).post
    ).toMatchObject({
      text: post.text,
      quote: undefined,
    });
    expect(
      normalizeWire({ 'io.mindroom.preview': { ...post, text: '', quote } }, article).isEmpty
    ).toBe(true);
  });

  it.each([
    null,
    'serialised not structured',
    { ...post, version: '1' },
    { ...post, version: 2 },
    { ...post, platform: 'external' },
    { ...post, kind: 'profile' },
    { ...post, author: {} },
    { ...post, text: 1 },
    { ...post, text: ' ', media: [{ ...photo, url: 'https://elsewhere.example/photo' }] },
    { ...post, media: {} },
    { ...post, media: [{ ...photo, kind: 'file' }] },
  ])('falls back to a card for malformed social data %j', (invalid) => {
    expect(
      normalizeWire(
        {
          'io.mindroom.preview': invalid,
          'og:title': 'Fallback',
          'og:description': 'A trail map.',
        },
        article
      )
    ).toMatchObject({
      post: undefined,
      title: 'Fallback',
      variant: 'text',
      isEmpty: false,
    });
  });
});
