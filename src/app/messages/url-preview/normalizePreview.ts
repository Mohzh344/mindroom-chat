import type { IPreviewUrlResponse } from 'matrix-js-sdk';
import { isRecord } from '../../lib/isRecord';

export type PreviewAuthor = { name: string; handle?: string; avatar?: string; verified: boolean };
export type PreviewMedia = {
  kind: 'image' | 'video';
  url: string;
  thumbnail?: string;
  width?: number;
  height?: number;
  alt?: string;
  mimeType?: string;
};
export type PreviewQuote = {
  author: PreviewAuthor;
  text: string;
  createdAt?: string;
  url?: string;
  host?: string;
  thumbnail?: string;
};
export type PreviewPost = Omit<PreviewQuote, 'url' | 'host' | 'thumbnail'> & {
  platform: 'x' | 'bluesky';
  media: PreviewMedia[];
  quote?: PreviewQuote;
};

const text = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim() ? value : undefined;
const mxc = (value: unknown): string | undefined =>
  typeof value === 'string' && /^mxc:\/\/[^\s/?#@\\]+\/[^\s/?#\\]+$/.test(value)
    ? value
    : undefined;
const dimension = (value: unknown): number | undefined => {
  const n = typeof value === 'number' || typeof value === 'string' ? Number(value) : NaN;
  return Number.isSafeInteger(n) && n > 0 ? n : undefined;
};
const httpUrl = (value: unknown): URL | undefined => {
  if (typeof value !== 'string' || !/^https?:\/\/[^/\\]/i.test(value)) return undefined;
  try {
    const url = new URL(value);
    return url.username || url.password ? undefined : url;
  } catch {
    return undefined;
  }
};

const watchHosts = new Set([
  'youtube.com',
  'www.youtube.com',
  'm.youtube.com',
  'music.youtube.com',
]);
const startSeconds = (value: string): number => {
  if (/^\d+$/.test(value)) return Number(value);
  const match = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/.exec(value);
  if (!match) return 0;
  const [, h = '0', m = '0', s = '0'] = match;
  return Number(h) * 3600 + Number(m) * 60 + Number(s);
};

export function extractYouTubeEmbed(originalUrl: string): string | undefined {
  const url = httpUrl(originalUrl);
  if (!url || url.port) return undefined;
  const { hostname, pathname, searchParams } = url;
  let id: string | null | undefined;
  if (watchHosts.has(hostname) && pathname === '/watch') id = searchParams.get('v');
  else if (hostname === 'youtu.be') id = pathname.slice(1);
  else if (hostname === 'youtube.com' || hostname === 'www.youtube.com') {
    id = /^\/(?:shorts|live)\/([^/]+)$/.exec(pathname)?.[1];
  }
  if (!id || !/^[A-Za-z0-9_-]{11}$/.test(id)) return undefined;
  const start = startSeconds(searchParams.get('t') ?? searchParams.get('start') ?? '');
  return `https://www.youtube-nocookie.com/embed/${id}?autoplay=1&rel=0${
    Number.isSafeInteger(start) && start > 0 ? `&start=${start}` : ''
  }`;
}

const postBody = (raw: unknown) => {
  if (
    !isRecord(raw) ||
    !isRecord(raw.author) ||
    (raw.text !== undefined && typeof raw.text !== 'string')
  )
    return undefined;
  const handle = text(raw.author.handle)?.trim().replace(/^@+/, '') || undefined;
  const name = text(raw.author.name) ?? handle;
  if (!name) return undefined;
  return {
    author: {
      name,
      handle,
      avatar: mxc(raw.author.avatar),
      verified: raw.author.verified === true,
    },
    text: text(raw.text) ?? '',
    createdAt: text(raw.created_at),
  };
};

const readQuote = (raw: unknown): PreviewQuote | undefined => {
  if (!isRecord(raw)) return undefined;
  const body = postBody(raw);
  const url = httpUrl(raw.url);
  const thumbnail = mxc(raw.media_thumbnail);
  if (!body || (!body.text && !thumbnail) || (raw.url !== undefined && !url)) return undefined;
  // Copy only the wire fields for a quote, never recursively parse another post.
  return { ...body, url: url?.href, host: url?.host, thumbnail };
};

const readPost = (raw: unknown): PreviewPost | undefined => {
  if (
    !isRecord(raw) ||
    raw.version !== 1 ||
    raw.kind !== 'post' ||
    (raw.platform !== 'x' && raw.platform !== 'bluesky')
  )
    return undefined;
  const body = postBody(raw);
  if (!body || (raw.media !== undefined && !Array.isArray(raw.media))) return undefined;
  const media: PreviewMedia[] = [];
  for (const item of (raw.media ?? []).slice(0, 4) as unknown[]) {
    if (
      !isRecord(item) ||
      (item.kind !== 'image' && item.kind !== 'video') ||
      typeof item.url !== 'string'
    ) {
      return undefined;
    }
    const url = mxc(item.url);
    if (url)
      media.push({
        kind: item.kind,
        url,
        thumbnail: mxc(item.thumbnail),
        width: dimension(item.width),
        height: dimension(item.height),
        alt: text(item.alt),
        mimeType: text(item.mime_type),
      });
  }
  const quote = readQuote(raw.quote);
  if (!body.text && media.length === 0 && !quote) return undefined;
  return { ...body, platform: raw.platform, media, quote };
};

type Layout = 'youtube' | 'video' | 'banner' | 'compact' | 'text';
const layout = (
  compact: boolean,
  embedUrl: string | undefined,
  videoMxc: string | undefined,
  imageMxc: string | undefined,
  wide: boolean
): Layout => {
  if (embedUrl) return 'youtube';
  if (videoMxc && !compact) return 'video';
  if (!imageMxc) return 'text';
  return !compact && wide ? 'banner' : 'compact';
};

export function normalizePreview(
  raw: IPreviewUrlResponse,
  originalUrl: string,
  { compact = false }: { compact?: boolean } = {}
) {
  const data: Record<string, unknown> = isRecord(raw) ? raw : {};
  const original = httpUrl(originalUrl);
  const url = original?.href;
  const post = url ? readPost(data['io.mindroom.preview']) : undefined;
  const title = text(data['og:title']);
  const description = text(data['og:description']);
  const imageMxc = mxc(data['og:image']);
  const imageWidth = dimension(data['og:image:width']);
  const imageHeight = dimension(data['og:image:height']);
  const videoType = text(data['og:video:type']);
  const videoMxc =
    data['og:video:type'] === undefined || videoType?.toLowerCase().startsWith('video/')
      ? mxc(data['og:video'])
      : undefined;
  const embedUrl = url && extractYouTubeEmbed(url);
  const hasContent = Boolean(
    post || description || imageMxc || (videoMxc && !compact) || (embedUrl && title)
  );
  const wide =
    data['twitter:card'] === 'summary_large_image' ||
    (!!imageWidth && !!imageHeight && imageWidth >= 400 && imageWidth / imageHeight >= 1.25);
  return {
    url,
    host: original?.host,
    post,
    title,
    description,
    imageMxc,
    imageWidth,
    imageHeight,
    siteName: text(data['og:site_name'])?.trim(),
    imageAlt: text(data['og:image:alt']),
    videoMxc,
    videoType,
    embedUrl,
    variant: layout(compact, embedUrl, videoMxc, imageMxc, wide),
    isEmpty: !url || !hasContent,
  };
}
