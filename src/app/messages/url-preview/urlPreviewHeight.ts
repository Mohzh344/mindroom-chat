import type { IPreviewUrlResponse } from 'matrix-js-sdk';
import { normalizePreview, type PreviewPost } from './normalizePreview';

// UrlPreview and SocialPostCard use Folds S100/200/300 spacings and B300/T200/T300 text.
const PREVIEW = { gap: 4, margin: 8, paddingX: 24, paddingY: 16, border: 2, minimum: 96 } as const;
const TEXT = { B300: [16, 6], T200: [18, 7], T300: [20, 7] } as const;
const previewTextPx = (text: string, width: number, size: keyof typeof TEXT, clamp = Infinity) => {
  const [linePx, charPx] = TEXT[size];
  const wrap = Math.max(1, Math.floor(width / charPx));
  const lines = text.split('\n').reduce((n, line) => n + Math.ceil(line.trim().length / wrap), 0);
  return Math.min(clamp, lines) * linePx;
};
const stackPx = (gap: number, ...items: number[]) =>
  items.filter((px) => px > 0).reduce((total, px, i) => total + px + (i ? gap : 0), 0);

const postMediaPx = (media: PreviewPost['media'], width: number): number => {
  const [first] = media;
  if (!first) return 0;
  if (media.length > 1) return (width * (media.length === 2 ? 6 : 10)) / 16;
  const ratio =
    first.kind === 'image' && first.width && first.height
      ? Math.min(2.4, Math.max(1, first.width / first.height))
      : 16 / 9;
  return Math.min(320, width / ratio);
};

const postBodyPx = (post: PreviewPost, host: string, inner: number, compact: boolean) => {
  const { quote, text, media } = post;
  const compactQuote = compact && !text ? quote : undefined;
  const body = compactQuote
    ? `${compactQuote.author.handle ? `@${compactQuote.author.handle}` : compactQuote.author.name}: ${compactQuote.text}`
    : text;
  const wrap = Math.max(1, Math.floor(inner / TEXT.T300[1]));
  const bodyLines = body
    ? body.split('\n').reduce((n, line) => n + Math.max(1, Math.ceil(line.length / wrap)), 0)
    : 0;
  const long = text.length > 380 || text.split('\n', 9).length > 8;
  let quotePx = 0;
  if (!compact && quote) {
    const quoteWidth = inner - 18 - (quote.thumbnail ? 48 + PREVIEW.margin : 0);
    quotePx =
      18 +
      Math.max(
        quote.thumbnail ? 48 : 0,
        stackPx(
          PREVIEW.gap,
          34,
          previewTextPx(quote.text, quoteWidth, 'T200', 4),
          quote.host ? previewTextPx(quote.host, quoteWidth, 'B300') : 0
        )
      );
  }
  return stackPx(
    compact ? PREVIEW.gap : PREVIEW.margin,
    compact ? 34 : 36,
    Math.min(compact ? 3 : 8, bodyLines) * TEXT.T300[0],
    !compact && long ? 28 : 0,
    compact ? 0 : postMediaPx(media, inner),
    quotePx,
    Math.max(18, previewTextPx(host, inner, 'B300'))
  );
};

const estimateUrlPreviewCardPx = (
  raw: IPreviewUrlResponse,
  url: string,
  width: number,
  compact: boolean
) => {
  const {
    isEmpty,
    url: destinationUrl,
    host,
    post,
    variant,
    title,
    description,
    siteName,
    imageWidth,
    imageHeight,
    embedUrl,
  } = normalizePreview(raw, url, { compact });
  if (isEmpty || !destinationUrl || !host) return 0;
  const rich =
    !compact && (post || variant === 'youtube' || variant === 'video' || variant === 'banner');
  const cardWidth = rich ? width : Math.min(448, width);
  const chrome = PREVIEW.paddingY + PREVIEW.border;
  const square = post
    ? compact &&
      (post.quote?.thumbnail || post.media.some((m) => m.kind === 'image' || m.thumbnail))
    : !rich && (variant === 'compact' || embedUrl);
  const squarePx = square ? PREVIEW.minimum : 0;
  const inner = cardWidth - PREVIEW.paddingX - PREVIEW.border - squarePx;
  if (post) return Math.max(squarePx, chrome + postBodyPx(post, host, inner, compact));
  const destination =
    siteName && siteName.toLowerCase() !== host.toLowerCase() ? `${host} · ${siteName}` : host;
  const lines = compact || variant === 'compact' ? 2 : 4;
  const bodyPx = stackPx(
    PREVIEW.gap,
    previewTextPx(destination, inner, 'B300'),
    previewTextPx(title ?? destinationUrl, inner, 'T300', 2),
    description ? previewTextPx(description, inner, 'T200', lines) : 0,
    embedUrl && !compact ? TEXT.B300[0] : 0
  );
  const ratio =
    variant === 'banner' && imageWidth && imageHeight
      ? Math.min(2.4, Math.max(1.25, imageWidth / imageHeight))
      : 16 / 9;
  return Math.max(squarePx, chrome + bodyPx + (rich ? (cardWidth - PREVIEW.border) / ratio : 0));
};

/** Cards share one horizontal row, so only the tallest warm card contributes height. */
export const estimateUrlPreviewRowPx = (
  urls: readonly string[],
  previews: readonly (IPreviewUrlResponse | undefined)[],
  contentWidth: number
): number => {
  if (previews.length === 0) return 0;
  const width = Math.min(480, Math.max(192, contentWidth));
  const compact = urls.length > 1;
  const tallest = urls.reduce((height, url, i) => {
    const raw = previews[i];
    return raw ? Math.max(height, estimateUrlPreviewCardPx(raw, url, width, compact)) : height;
  }, 0);
  return tallest ? PREVIEW.margin + Math.round(tallest) : 0;
};
