import MarkdownItConstructor from 'markdown-it';
import footnotePlugin from 'markdown-it-footnote';
import type { MarkdownIt, StateBlock, StateInline } from 'markdown-it';
import { FORMATTING_TAGS } from '../sanitize';

// Renders live reply Markdown the way the MindRoom runtime renders the durable edit
// (`markdown_to_html` in `src/mindroom/matrix/message_builder.py`), so the overlay and the
// next checkpoint look alike. The app's own sanitizer still runs on the output, which stands in
// for the runtime's HTML sanitizer. Known differences: no syntax highlighting of fenced code with a
// language, table cells keep their `text-align` style, and only ASCII digits count next to `$`.

// The runtime's Matrix-safe tags; a disallowed tag opening a line is escaped before parsing.
export const ALLOWED_TAGS = new Set(FORMATTING_TAGS);
const BLOCK_TAGS =
  'blockquote caption details div h1 h2 h3 h4 h5 h6 hr li ol p pre section table tbody td th thead tr ul';
const BLOCK_TAG_ALTERNATION = BLOCK_TAGS.split(' ').join('|');

const RAW_HTML_TAG_LINE_START = /^ {0,3}<\/?([A-Za-z][A-Za-z0-9-]*)(?:\s[^<>]*)?\/?>/;
const SUPPORTED_BLOCK_LINE_START = new RegExp(`^ {0,3}</?(?:${BLOCK_TAG_ALTERNATION})\\b`, 'i');
const SUPPORTED_BLOCK_END_TAG = new RegExp(`</(?:${BLOCK_TAG_ALTERNATION})>\\s*$`, 'i');
const HR_BLOCK_TAG = /^ {0,3}<hr\b[^<>]*\/?>\s*$/i;
const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})/;
// HTML as a browser tokenizes it, in one linear pass: a comment (to EOF when unclosed), a bogus comment to
// the first `>` (processing instruction, declaration, CDATA), or a tag (name in group 1) whose quoted
// values are consumed whole; an unclosed quote or tag runs to EOF.
export const HTML_CONSTRUCT =
  /<!---?>|<!--[\s\S]*?(?:-->|$)|<[?!][^>]*>?|<\/?([A-Za-z][^\t\n\f\r />]*)(?:[^"'>]|"[^"]*(?:"|$)|'[^']*(?:'|$))*(?:>|$)/g;
// The runtime's HTML parser, and the app's sanitizer, read all text after one of these tags as raw text.
const RAW_TEXT_TAGS = new Set(
  'script style title textarea xmp iframe noembed noframes noscript plaintext'.split(' ')
);

/** Python's `html.escape`, which the runtime uses for escaped openers and preserved math. */
const escapeLikePython = (text: string): string =>
  text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#x27;');

// `trimEnd` removes the same characters as `/\s+$/` in linear time; the regex backtracks quadratically.
const stripTrailingWhitespace = (text: string): string => text.trimEnd();
const stripLeadingSpaces = (text: string): string => text.replace(/^ +/, '');
const splitLinesKeepingEnds = (text: string): string[] => text.match(/[^\n]*\n|[^\n]+$/g) ?? [];

const countRepeated = (text: string, start: number, character: string): number => {
  let end = start;
  while (end < text.length && text[end] === character) end += 1;
  return end - start;
};

const isFenceClosingLine = (line: string, character: string, openingLength: number): boolean => {
  const stripped = stripLeadingSpaces(line);
  if (line.length - stripped.length > 3 || !stripped.startsWith(character)) return false;
  const closingLength = countRepeated(stripped, 0, character);
  return closingLength >= openingLength && stripped.slice(closingLength).trim() === '';
};

const needsBlockHtmlBoundaryAfterLine = (line: string): boolean => {
  const stripped = stripTrailingWhitespace(line);
  if (!stripped) return false;
  if (HR_BLOCK_TAG.test(stripped)) return true;
  return SUPPORTED_BLOCK_LINE_START.test(stripped) && SUPPORTED_BLOCK_END_TAG.test(stripped);
};

// Comments, declarations, processing instructions and disallowed tags would open raw HTML blocks.
const escapeHtmlBlockOpener = (line: string): string => {
  const stripped = stripLeadingSpaces(line);
  const indent = line.length - stripped.length;
  if (indent > 3) return line;
  const rawTag = RAW_HTML_TAG_LINE_START.exec(line);
  return stripped.startsWith('<!') ||
    stripped.startsWith('<?') ||
    (rawTag && !ALLOWED_TAGS.has(rawTag[1]!.toLowerCase()))
    ? line.slice(0, indent) + escapeLikePython(stripped)
    : line;
};

// CommonMark ends block HTML only at a blank line. Leave lines inside code fences untouched.
const prepareMarkdown = (text: string, commonMarkHtml: boolean): string => {
  const parts: string[] = [];
  let fence: string | undefined;
  let previousRawProse = '';
  for (const line of splitLinesKeepingEnds(text.replace(/\r\n?/g, '\n'))) {
    if (fence) {
      parts.push(line);
      if (isFenceClosingLine(line, fence[0]!, fence.length)) fence = undefined;
      continue;
    }
    const opening = FENCE_OPEN.exec(line);
    if (opening && (opening[1]![0] === '~' || !line.includes('`', opening[0].length))) {
      // Before a fence, test the raw prose line; between prose lines, test the escaped line.
      if (needsBlockHtmlBoundaryAfterLine(previousRawProse)) parts.push('\n');
      parts.push(line);
      fence = opening[1]!;
      previousRawProse = '';
    } else {
      const escaped = commonMarkHtml ? line : escapeHtmlBlockOpener(line);
      if (previousRawProse && escaped.trim() && needsBlockHtmlBoundaryAfterLine(parts.at(-1)!)) {
        parts.push('\n');
      }
      parts.push(escaped);
      previousRawProse = line;
    }
  }
  return parts.join('');
};

// Python indexes from the end for -1; the runtime's math rules read that character at the start.
const charAt = (text: string, index: number): string | undefined =>
  index < 0 ? text[text.length + index] : text[index];

const isDigit = (character: string | undefined): boolean => !!character && /[0-9]/.test(character);

const isEscapedDollar = (src: string, position: number): boolean => {
  let backslashes = 0;
  let back = position;
  while (back >= 0) {
    back -= 1;
    if (charAt(src, back) !== '\\') break;
    backslashes += 1;
  }
  return backslashes % 2 === 1;
};

/** `$...$` with no space inside the dollars and no digit outside them, as the runtime parses it. */
const mathInline =
  (md: MarkdownIt) =>
  (state: StateInline, silent: boolean): boolean => {
    const { src, pos } = state;
    if (src[pos] !== '$') return false;
    const after = src[pos + 1];
    if (after === undefined || md.utils.isWhiteSpace(after.charCodeAt(0))) return false;
    if (isDigit(charAt(src, pos - 1)) || isEscapedDollar(src, pos)) return false;
    let end = src.indexOf('$', pos + 1);
    while (end !== -1 && isEscapedDollar(src, end)) end = src.indexOf('$', end + 1);
    if (end === -1) return false;
    if (md.utils.isWhiteSpace(src.charCodeAt(end - 1)) || isDigit(src[end + 1])) return false;
    const content = src.slice(pos + 1, end);
    if (!content) return false;
    if (!silent) {
      const token = state.push('math_inline', 'math', 0);
      token.content = content;
      token.markup = '$';
    }
    state.pos = end + 1;
    return true;
  };

const mathUnclosedByEnv = new WeakMap<object, Map<number, number>>();

/** `$$` blocks, which may span blank lines, as the runtime parses them. */
const mathBlock =
  (composer: boolean) =>
  (state: StateBlock, startLine: number, endLine: number): boolean => {
    if (state.sCount[startLine]! - state.blkIndent >= 4) return false;
    const { src } = state;
    const startPos = state.bMarks[startLine]! + state.tShift[startLine]!;
    let end = state.eMarks[startLine]!;
    if (startPos + 2 > end || src[startPos] !== '$' || src[startPos + 1] !== '$') return false;
    const closes = (lineText: string) => lineText.trim().endsWith('$$');
    const closingEnd = (lineEnd: number, lineText: string) =>
      lineEnd - 2 - (lineText.length - lineText.trim().length);
    let nextLine = startLine;
    let lineText = src.slice(startPos, end);
    let closed = lineText.trim().length > 3 && closes(lineText);
    if (closed) end = closingEnd(end, lineText);
    // An opener with no closing line before `endLine` means no later opener has one either, so each render
    // scans to `endLine` once instead of once per unclosed opener.
    let unclosedFrom = mathUnclosedByEnv.get(state.env);
    if (!unclosedFrom) {
      unclosedFrom = new Map<number, number>();
      mathUnclosedByEnv.set(state.env, unclosedFrom);
    }
    if (!closed && startLine >= (unclosedFrom.get(endLine) ?? Infinity)) return false;
    while (!closed) {
      nextLine += 1;
      if (nextLine >= endLine) {
        unclosedFrom.set(endLine, startLine);
        return false;
      }
      end = state.eMarks[nextLine]!;
      lineText = src.slice(state.bMarks[nextLine]! + state.tShift[nextLine]!, end);
      closed = closes(lineText);
      if (closed) end = closingEnd(end, lineText);
    }
    state.line = nextLine + 1;
    const token = state.push('math_block', 'math', 0);
    token.block = true;
    token.content = composer
      ? state.getLines(startLine, state.line, state.blkIndent, false).trim().slice(2, -2)
      : src.slice(startPos + 2, end);
    token.markup = '$$';
    token.map = [startLine, state.line];
    return true;
  };

type BlockRule = (
  state: StateBlock,
  startLine: number,
  endLine: number,
  silent: boolean
) => boolean;
type FootnoteRenderEnv = {
  footnotes?: { refs?: Record<string, number> };
  _hasDuplicateFootnoteDefs?: boolean;
};

export const wrapBlockRule = (
  md: MarkdownIt,
  name: string,
  wrap: (rule: BlockRule) => BlockRule
): void => {
  const entry = md.block.ruler.__rules__.find((rule) => rule.name === name);
  if (!entry) return;
  md.block.ruler.at(name, wrap(entry.fn), { alt: [...entry.alt] });
};

/** Keep footnote definitions visible instead of letting CommonMark consume `[^1]: Source` as a link reference. */
const declineFootnoteDefinitionAsReference =
  (rule: BlockRule): BlockRule =>
  (state, startLine, endLine, silent) => {
    const pos = state.bMarks[startLine]! + state.tShift[startLine]!;
    if (pos >= state.src.length || state.src.startsWith('[^', pos)) return false;
    return rule(state, startLine, endLine, silent);
  };

const buildRenderer = (footnotes: boolean, composer: boolean): MarkdownIt => {
  // The runtime's sanitizer writes void tags without a closing slash.
  const md = new MarkdownItConstructor('commonmark', { breaks: true, xhtmlOut: false });
  md.enable(['table', 'strikethrough']);
  md.inline.ruler.before('escape', 'math_inline', mathInline(md));
  md.block.ruler.before('fence', 'math_block', mathBlock(composer));
  md.renderer.rules.math_inline = (tokens, index) =>
    escapeLikePython(`$${tokens[index]!.content}$`);
  md.renderer.rules.math_block = (tokens, index) =>
    `<div>${escapeLikePython(`$$\n${tokens[index]!.content.trim()}\n$$`)}</div>\n`;
  if (footnotes) {
    md.use(footnotePlugin);
    // Match backend footnote_plugin(inline=False) so prose/regexes like ^[a-z] stay literal text.
    md.inline.ruler.disable('footnote_inline');
    md.core.ruler.before('footnote_tail', 'duplicate_footnotes', (state) => {
      const env = state.env as FootnoteRenderEnv;
      if (!env.footnotes) return;
      // Each parsed definition pushes a token, but repeated labels share a key in refs.
      let definitions = 0;
      for (const token of state.tokens) {
        if (token.type === 'footnote_reference_open') definitions += 1;
      }
      env._hasDuplicateFootnoteDefs = definitions > Object.keys(env.footnotes.refs ?? {}).length;
    });
  } else {
    wrapBlockRule(md, 'reference', declineFootnoteDefinitionAsReference);
  }
  return md;
};

/** Every policy owns its parsers, including the duplicate-footnote fallback. */
export const createMarkdownRenderer = ({
  composer = false,
  configure,
}: { composer?: boolean; configure?: (md: MarkdownIt) => void } = {}) => {
  const renderer = buildRenderer(true, composer);
  const withoutFootnotes = buildRenderer(false, composer);
  configure?.(renderer);
  configure?.(withoutFootnotes);
  return {
    render(text: string, commonMarkHtml = false): string {
      const normalized = prepareMarkdown(text, commonMarkHtml);
      const env: FootnoteRenderEnv = {};
      const html = renderer.render(normalized, env);
      return env._hasDuplicateFootnoteDefs ? withoutFootnotes.render(normalized) : html;
    },
    renderInline: (text: string): string => renderer.renderInline(text),
  };
};

let live: ReturnType<typeof createMarkdownRenderer> | undefined;

export const renderLive = (text: string, commonMarkHtml?: boolean): string => {
  live ??= createMarkdownRenderer();
  return live
    .render(text, commonMarkHtml)
    .replace(HTML_CONSTRUCT, (construct, name?: string) =>
      RAW_TEXT_TAGS.has((name ?? '').toLowerCase()) ? escapeLikePython(construct) : construct
    );
};
