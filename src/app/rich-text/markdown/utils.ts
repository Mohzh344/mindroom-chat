import { createInsideUrlTest } from '../../lib/regex';

/** The characters that start or end inline Markdown, and the backslash that escapes them. */
const INLINE_MARKDOWN = /[\\`*_~|$[\]]/g;
const ESCAPED_INLINE_MARKDOWN_REG = /\\([\\`*_~|$[\]])/g;
export const HTML_ENTITY_START = /&(?=#\d+;|#x[\da-f]+;|[a-z][a-z\d]*;)/i;
const IMPORTED_HTML_TEXT = new RegExp(
  `${INLINE_MARKDOWN.source}|<(?=[a-z/!?])|${HTML_ENTITY_START.source}`,
  'gi'
);

/**
 * Escapes inline Markdown outside URLs so the parser shows text as written. HTML text nodes
 * have already been entity-decoded, so their literal tag/entity openers also need escaping.
 */
export const escapeMarkdownInlineSequences = (text: string, fromHtml = false): string => {
  const insideUrl = createInsideUrlTest(text);
  return text.replace(fromHtml ? IMPORTED_HTML_TEXT : INLINE_MARKDOWN, (marker, offset: number) =>
    insideUrl(offset) ? marker : `\\${marker}`
  );
};

/** Undoes `escapeMarkdownInlineSequences`, outside URLs only. */
export const unescapeMarkdownInlineSequences = (text: string): string => {
  const insideUrl = createInsideUrlTest(text);
  return text.replace(
    ESCAPED_INLINE_MARKDOWN_REG,
    (sequence: string, character: string, offset: number) =>
      insideUrl(offset) ? sequence : character
  );
};
