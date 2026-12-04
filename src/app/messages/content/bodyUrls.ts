import { find as findLinks } from 'linkifyjs';
import { isExplicitWebUrl } from '../../lib/regex';

// Finding links tokenizes the whole body, which costs far more than rendering a short message.
// A message renders again on every update of its row and mounts again each time it scrolls back
// into a virtualized list, with the same body, so the answer is kept for recent bodies.
const MAX_CACHED_BODIES = 500;
const cache = new Map<string, string[]>();

/** Preview candidates, once each in body order. Like rendered links, `www.` links default to HTTPS. */
export const getBodyUrls = (body: string): string[] => {
  const cached = cache.get(body);
  if (cached) return cached;
  const urls = Array.from(
    new Set(
      findLinks(body, { defaultProtocol: 'https' })
        .filter((link) => link.isLink && link.type === 'url' && isExplicitWebUrl(link.value))
        .map((link) => link.href)
    )
  );
  if (cache.size >= MAX_CACHED_BODIES) cache.delete(cache.keys().next().value as string);
  cache.set(body, urls);
  return urls;
};
