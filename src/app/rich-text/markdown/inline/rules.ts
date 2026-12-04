import { findInlineLatexMatch } from '../../math';
import { allowedLinkSchemes } from '../../sanitize';
import { restoreCodeSource } from './code';
import type { InlineMDMatcher, InlineMDRule, InlineMDSpanKind } from './type';

const WHITESPACE = /\s/;
// A letter, digit or combining mark, read as a whole code point so astral letters count and emoji
// and the private-use placeholders of protected code spans do not.
const WORD_CHARACTER_BEFORE = /[\p{L}\p{N}\p{M}]$/u;
const WORD_CHARACTER_AFTER = /^[\p{L}\p{N}\p{M}]/u;

/** Whether the character ending just before `index` belongs to a word. */
const wordBefore = (text: string, index: number): boolean =>
  WORD_CHARACTER_BEFORE.test(text.slice(Math.max(0, index - 2), index));

/** Whether the character starting at `index` belongs to a word. */
const wordAfter = (text: string, index: number): boolean =>
  WORD_CHARACTER_AFTER.test(text.slice(index, index + 2));

const isEscaped = (text: string, index: number): boolean => {
  let backslashes = 0;
  for (let cursor = index - 1; cursor >= 0 && text[cursor] === '\\'; cursor -= 1) {
    backslashes += 1;
  }
  return backslashes % 2 === 1;
};

/** A capture group of `match`; every group these rules read always takes part in a match. */
const capture = (match: RegExpMatchArray, group: number): string => match[group] ?? '';

/** A match in the shape `String.prototype.match` returns: the whole match, then its parts. */
const toMatch = (parts: string[], index: number, input: string): RegExpMatchArray =>
  Object.assign(parts, { index, input }) as RegExpMatchArray;

type DelimiterOptions = {
  delimiter: string;
  /** Besides whitespace, characters that keep a delimiter in front of them from opening. */
  notAfterOpener?: string;
  /** Besides whitespace, characters that keep a delimiter after them from closing. */
  notBeforeCloser?: string;
  /** Characters that keep a delimiter in front of them from closing. */
  notAfterCloser?: string;
  /** Whether the delimiters may sit inside a word, with a letter or digit on their outer side. */
  intraword?: boolean;
};

/** The span of a delimited rule: the delimiter at each end, the text between. */
const delimitedSpan =
  (kind: InlineMDSpanKind, delimiter: string): NonNullable<InlineMDRule['span']> =>
  () => ({ kind, open: delimiter.length, close: delimiter.length });

const isOneOf = (character: string | undefined, characters: string): boolean =>
  character !== undefined && characters.includes(character);

/**
 * Finds text between two delimiters, such as `**bold**`: the first delimiter that can open, up to
 * the first one after it that can close, with something in between. An opener has no whitespace
 * after it and a closer none before it; an escaped delimiter does neither. If the first opener
 * finds no closer, no later one can, so one pass over the text is enough.
 */
const delimitedMatcher =
  ({
    delimiter,
    notAfterOpener = '',
    notBeforeCloser = '',
    notAfterCloser = '',
    intraword = true,
  }: DelimiterOptions): InlineMDMatcher =>
  (text) => {
    const size = delimiter.length;
    let opener = -1;
    // Where the run of delimiters holding the current one starts, as in `a__b`.
    let runStart = -1;
    let previous = -Infinity;
    for (let at = text.indexOf(delimiter); at >= 0; at = text.indexOf(delimiter, at + 1)) {
      if (at > previous + size) runStart = at;
      previous = at;
      if (isEscaped(text, at)) continue;
      const before = text[at - 1];
      const after = text[at + size];
      if (
        opener >= 0 &&
        at > opener + size &&
        !WHITESPACE.test(before ?? '') &&
        !isOneOf(before, notBeforeCloser) &&
        !isOneOf(after, notAfterCloser) &&
        (intraword || !wordAfter(text, at + size))
      ) {
        return toMatch(
          [text.slice(opener, at + size), text.slice(opener + size, at)],
          opener,
          text
        );
      }
      if (
        opener < 0 &&
        after !== undefined &&
        !WHITESPACE.test(after) &&
        !isOneOf(after, notAfterOpener) &&
        (intraword || !wordBefore(text, runStart))
      ) {
        opener = at;
      }
    }
    return null;
  };

/** `**bold**` */
export const BoldRule: InlineMDRule = {
  match: delimitedMatcher({ delimiter: '**', notAfterCloser: '*' }),
  html: (parseInline, match) => `<strong data-md="**">${parseInline(capture(match, 1))}</strong>`,
  span: delimitedSpan('bold', '**'),
};

/** Composer decorations also show CommonMark's underscore form of strong emphasis. */
export const UnderscoreBoldRule: InlineMDRule = {
  match: delimitedMatcher({ delimiter: '__', notAfterCloser: '_', intraword: false }),
  html: (parseInline, match) => `<strong>${parseInline(capture(match, 1))}</strong>`,
  span: delimitedSpan('bold', '__'),
};

/** `*italic*`; a single star next to another one belongs to bold text, as in `*a **b** c*`. */
export const ItalicRule1: InlineMDRule = {
  match: delimitedMatcher({
    delimiter: '*',
    notAfterOpener: '*',
    notBeforeCloser: '*',
    notAfterCloser: '*',
  }),
  html: (parseInline, match) => `<i data-md="*">${parseInline(capture(match, 1))}</i>`,
  span: delimitedSpan('italic', '*'),
};

/**
 * `_italic_`, never inside a word, as in CommonMark, so `snake_case_name` and `MAX_RETRY_COUNT`
 * stay as written. `__init__` nests two italics; the closer is the last of a run of underscores.
 */
export const ItalicRule2: InlineMDRule = {
  match: delimitedMatcher({ delimiter: '_', notAfterCloser: '_', intraword: false }),
  html: (parseInline, match) => `<i data-md="_">${parseInline(capture(match, 1))}</i>`,
  span: delimitedSpan('italic', '_'),
};

/** `~~strikethrough~~` */
export const StrikeRule: InlineMDRule = {
  match: delimitedMatcher({ delimiter: '~~', notAfterCloser: '~' }),
  html: (parseInline, match) => `<s data-md="~~">${parseInline(capture(match, 1))}</s>`,
  span: delimitedSpan('strikethrough', '~~'),
};

/** `||spoiler||`, sent as a Matrix spoiler. */
const SpoilerRule: InlineMDRule = {
  match: delimitedMatcher({ delimiter: '||', notAfterCloser: '|' }),
  html: (parseInline, match) =>
    `<span data-md="||" data-mx-spoiler>${parseInline(capture(match, 1))}</span>`,
  span: delimitedSpan('spoiler', '||'),
};

// The destination may hold one level of parentheses, as Wikipedia links do, but no brackets, so
// a link that is refused never hides another one starting inside it.
const LINK_REG = /\[([^[\]]+)\]\(((?:[^\s()[\]]|\([^\s()[\]]*\))+)\)/g;

/** The scheme of a URL, lowercase, or undefined for a relative one. */
const schemeOf = (url: string): string | undefined =>
  /^([a-z][a-z0-9+.-]*):/i.exec(url)?.[1]?.toLowerCase();

/**
 * `[label](url)` with a URL whose scheme is one of `schemes`, the ones the message sanitizer
 * (`rich-text/sanitize`) keeps in links; any other destination, relative ones included, stays
 * text even before the sanitizer runs. The label may hold inline Markdown.
 */
const createLinkRule = (schemes: readonly string[]): InlineMDRule => {
  const allowed = new Set(schemes);
  return {
    match: (text) => {
      LINK_REG.lastIndex = 0;
      for (let match = LINK_REG.exec(text); match; match = LINK_REG.exec(text)) {
        if (allowed.has(schemeOf(capture(match, 2)) ?? '')) return match;
      }
      return null;
    },
    html: (parseInline, match) =>
      `<a data-md href="${capture(match, 2)}">${parseInline(capture(match, 1))}</a>`,
    // `[`, then the label, then `](url)`.
    span: (match) => ({
      kind: 'link',
      open: 1,
      close: (match[0]?.length ?? 0) - 1 - capture(match, 1).length,
    }),
  };
};

/** `[label](url)` with an http(s), ftp, mailto or magnet URL. */
export const LinkRule: InlineMDRule = createLinkRule(allowedLinkSchemes());

/**
 * `$latex$`, sent as Matrix math (`data-mx-maths`). The delimiters follow `findInlineLatexMatch`,
 * which leaves prices such as `$5` and `$1,000.00$` alone. The LaTeX goes into the attribute and
 * the fallback text as written: the input is already HTML-escaped.
 */
const InlineMathRule: InlineMDRule = {
  match: (text) => {
    const found = findInlineLatexMatch(text);
    return found ? toMatch([found.fullMatch, found.latex], found.start, text) : null;
  },
  html: (_parseInline, match) => {
    const latex = restoreCodeSource(capture(match, 1));
    return `<span data-mx-maths="${latex}">${latex}</span>`;
  },
};

const ESCAPE_REG = /\\([\\`*_~|$[\]()#+\-.!>{}:;=?@^%,/])/;

/** `\*`: a backslash before punctuation shows the punctuation as written. */
export const EscapeRule: InlineMDRule = {
  match: (text) => text.match(ESCAPE_REG),
  html: (_parseInline, match) => capture(match, 1),
  span: () => ({ kind: 'escape', open: 1, close: 0 }),
};

/** Every inline rule of a chat message, in priority order for matches at the same position. */
export const INLINE_MD_RULES: InlineMDRule[] = [
  // Of these, only bold and star italics start on the same character, and a star italic never
  // opens in front of a second star, so they cannot tie; bold still goes first for clarity.
  BoldRule,
  ItalicRule1,
  ItalicRule2,
  StrikeRule,
  SpoilerRule,
  LinkRule,
  InlineMathRule,
  EscapeRule,
];

/**
 * The inline rules with links that may also use the deployment's extra URI schemes
 * (`messageRendering.additionalAllowedUriSchemes`), as received messages may.
 */
export const inlineMDRulesWithLinkSchemes = (additionalSchemes: unknown): InlineMDRule[] => {
  const link = createLinkRule(allowedLinkSchemes(additionalSchemes));
  return INLINE_MD_RULES.map((rule) => (rule === LinkRule ? link : rule));
};
