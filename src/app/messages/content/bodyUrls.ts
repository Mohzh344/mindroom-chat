import { isTag, isText, type ChildNode } from 'domhandler';
import { find as findLinks } from 'linkifyjs';
import { parseHttpUrl } from '../../lib/httpUrl';
import { isExplicitWebUrl } from '../../lib/regex';
import { testMatrixTo } from '../../matrix/matrix-to';
import { CHAT_UI_ACTION_KEY } from '../../matrix/protocol/chatUiProtocol';
import { isTranscribingPlaceholder } from '../../matrix/protocol/transcribingPlaceholder';
import { trimReplyFromBody } from '../../matrix/room';
import { containsSpoiler } from '../../rich-text/linkFaviconPolicy';
import { parseHtmlToDom } from '../../rich-text/parseHtml';
import { TEXT_MSGTYPES } from '../../event-store/timeline/timelineRowTypes';
import { readCanvasResponse } from '../canvas/canvasMessages';

// Finding links tokenizes the whole body, which costs far more than rendering a short message.
// A message renders again on every update of its row and mounts again each time it scrolls back
// into a virtualized list, with the same body, so the extracted URLs are kept for recent bodies.
const MAX_CACHED_BODIES = 500;
const cache = new Map<string, string[]>();

const SKIP_TAGS = new Set([
  'code',
  'pre',
  'mx-reply',
  'style',
  'script',
  'textarea',
  'option',
  'noscript',
  'iframe',
  'template',
]);
const BLOCK_TAGS = new Set([
  'br',
  'p',
  'div',
  'li',
  'blockquote',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'tr',
  'td',
  'th',
  'hr',
  'section',
  'details',
  'summary',
  'ul',
  'ol',
  'table',
]);

const isCredentialFreeWebUrl = (url: string): boolean => {
  const parsed = parseHttpUrl(url);
  return Boolean(parsed && !parsed.username && !parsed.password);
};

const addTextUrls = (text: string, urls: Set<string>): void => {
  for (const link of findLinks(text, { defaultProtocol: 'https' })) {
    if (
      link.isLink &&
      link.type === 'url' &&
      isExplicitWebUrl(link.value) &&
      isCredentialFreeWebUrl(link.href)
    ) {
      urls.add(link.href);
    }
  }
};

const addHtmlUrls = (html: string, urls: Set<string>): void => {
  let nodes: ReturnType<typeof parseHtmlToDom>;
  try {
    nodes = parseHtmlToDom(html);
  } catch {
    // Do not scan the plain fallback, which can contain hidden destinations.
    return;
  }

  let text = '';
  const flushText = () => {
    if (text.trim()) addTextUrls(text, urls);
    text = '';
  };
  const addAttributeUrl = (value: string | undefined) => {
    const url = value?.trim();
    if (url && /^https?:\/\//i.test(url) && isCredentialFreeWebUrl(url)) urls.add(url);
  };
  function walk(nodes: readonly ChildNode[]) {
    for (const node of nodes) {
      if (isText(node)) text += node.data;
      if (!isTag(node)) continue;
      const { name, attribs, children } = node;
      if (
        SKIP_TAGS.has(name) ||
        'data-mx-spoiler' in attribs ||
        ((name === 'span' || name === 'div') && 'data-mx-maths' in attribs)
      ) {
        text += ' ';
        continue;
      }
      if (name === 'details' && !('open' in attribs)) {
        const summary = children.find((child) => isTag(child) && child.name === 'summary');
        text += ' ';
        if (summary) walk([summary]);
        text += ' ';
        continue;
      }
      const href = name === 'a' ? attribs.href : undefined;
      if (href) {
        // A link label is not a destination, even if it looks like a different URL.
        flushText();
        if (!containsSpoiler(children)) addAttributeUrl(href);
        continue;
      }
      if (name === 'img') {
        // Sanitization drops external inline images; they can still have a preview card.
        flushText();
        addAttributeUrl(attribs.src);
        continue;
      }
      const block = BLOCK_TAGS.has(name);
      if (block) text += ' ';
      walk(children);
      if (block) text += ' ';
    }
  }
  walk(nodes);
  flushText();
};

const getRawBodyUrls = (body: string, formattedBody?: string): string[] => {
  const key = formattedBody ? `h:${formattedBody}` : `p:${body}`;
  const cached = cache.get(key);
  if (cached) return cached;
  const candidates = new Set<string>();
  if (formattedBody) addHtmlUrls(formattedBody, candidates);
  else addTextUrls(body, candidates);
  const urls = [...candidates];
  if (cache.size >= MAX_CACHED_BODIES) cache.delete(cache.keys().next().value as string);
  cache.set(key, urls);
  return urls;
};

const isMatrixLink = (url: string): boolean => {
  let hostname: string;
  try {
    hostname = new URL(url).hostname;
  } catch {
    return false;
  }
  return (
    hostname === 'matrix.to' ||
    hostname === 'www.matrix.to' ||
    testMatrixTo(url, { allowExtraParams: true })
  );
};

/** Preview candidates, once each in body order. Like rendered links, `www.` links default to HTTPS. */
export const getBodyUrls = (body: string, formattedBody?: string): string[] => {
  const urls = getRawBodyUrls(body, formattedBody);
  // App permalink recognition depends on the current origin, not just the cached body.
  return urls.length === 0 ? urls : urls.filter((url) => !isMatrixLink(url));
};

type MessageBodyContent = Record<string, unknown>;
const URL_HINT = /https?:\/\/|www\./i;

/** Cheap preflight for row estimates, which can skip tokenizing bodies without a likely URL. */
export const hasMessageBodyUrlHint = (content: MessageBodyContent): boolean => {
  const { body, formatted_body: formattedBody } = content;
  return (
    typeof body === 'string' &&
    (URL_HINT.test(body) || (typeof formattedBody === 'string' && URL_HINT.test(formattedBody)))
  );
};

/** RenderBody uses the plain body when this HTML alternative is absent or empty. */
export const getFormattedMessageBody = (content: MessageBodyContent): string | undefined =>
  content.format === 'org.matrix.custom.html' &&
  typeof content.formatted_body === 'string' &&
  content.formatted_body.length > 0
    ? content.formatted_body
    : undefined;

/** Shared by preview rendering and the timeline's decision to keep previews outside the fold. */
export const getMessageBodyUrls = (content: MessageBodyContent): string[] => {
  if (typeof content.body !== 'string') return [];
  const formattedBody = getFormattedMessageBody(content);
  return getBodyUrls(formattedBody ? '' : trimReplyFromBody(content.body), formattedBody);
};

/** URLs in ordinary text messages, excluding special cards that replace the text renderer. */
export const getTextMessagePreviewUrls = (content: MessageBodyContent): string[] => {
  const { msgtype } = content;
  if (
    typeof msgtype !== 'string' ||
    !TEXT_MSGTYPES.has(msgtype) ||
    (msgtype === 'm.text' && (readCanvasResponse(content) || isTranscribingPlaceholder(content))) ||
    (msgtype === 'm.notice' && content[CHAT_UI_ACTION_KEY])
  ) {
    return [];
  }
  return getMessageBodyUrls(content);
};

/** Since Matrix 1.10 a media event with a `filename` and a different `body` has a caption. */
export const getMediaCaption = (content: Record<string, unknown>): string | undefined => {
  const { body, filename } = content;
  return typeof body === 'string' &&
    body.length > 0 &&
    typeof filename === 'string' &&
    filename.length > 0 &&
    body !== filename
    ? body
    : undefined;
};
