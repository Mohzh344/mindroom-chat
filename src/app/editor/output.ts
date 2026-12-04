import { type ChildNode, isTag, isText } from 'domhandler';
import { Descendant, Element, Text } from 'slate';
import { parseHtmlToDom } from '../rich-text/parseHtml';
import { sanitizeComposedHtml, sanitizeText } from '../rich-text/sanitize';
import { renderComposerMarkdown } from '../rich-text/markdown/composerMarkdown';
import { getMatrixToRoom, getMatrixToRoomEvent, getMatrixToUser } from '../matrix/matrix-to';
import {
  editorPasteMarkerElementToCustomHtml,
  editorPasteMarkerElementToPlainText,
} from './editorExtensions';
import { BlockType } from './types';
import type { CustomElement, FormattedText, LinkElement, MentionElement } from './slate';

type OutputOptions = {
  /** Read inline and block Markdown in typed text. Slate marks are always serialized. */
  readonly markdown?: boolean;
  /**
   * URI schemes Markdown links may use besides the web ones: the deployment's
   * `messageRendering.additionalAllowedUriSchemes`, which received links may use as well.
   */
  readonly linkSchemes?: readonly string[];
};

const LINE_BREAK = '<br/>';

const isMxcUri = (value: string): boolean => value.startsWith('mxc://');

const getMentionHref = (mention: MentionElement): string => {
  if (mention.href) return mention.href;
  if (mention.id.startsWith('@')) return getMatrixToUser(mention.id);
  if (mention.eventId) return getMatrixToRoomEvent(mention.id, mention.eventId, mention.viaServers);
  return getMatrixToRoom(mention.id, mention.viaServers);
};

/** The tags a run of text with marks is sent in: what goes before its text and after it. */
export const textMarkTags = (node: FormattedText): { open: string; close: string } => {
  let open = '';
  let close = '';
  const wrap = (before: string, after: string) => {
    open = before + open;
    close += after;
  };
  if (node.code) wrap('<code>', '</code>');
  if (node.bold) wrap('<strong>', '</strong>');
  if (node.italic) wrap('<i>', '</i>');
  if (node.underline) wrap('<u>', '</u>');
  if (node.strikeThrough) wrap('<s>', '</s>');
  if (node.spoiler) wrap('<span data-mx-spoiler>', '</span>');
  return { open, close };
};

/** The tags a link is sent in, around its text. */
export const linkTags = (node: LinkElement): { open: string; close: string } => ({
  open: `<a href="${sanitizeText(node.href)}">`,
  close: '</a>',
});

type RenderLine = (nodes: Descendant[]) => string;

const textToCustomHtml = (node: FormattedText, renderLine?: RenderLine): string => {
  const literal = sanitizeText(node.text);
  if (literal === '') return literal;
  const { open, close } = textMarkTags(node);
  if (!open) return literal;
  const html = !node.code && renderLine ? renderLine([{ text: node.text }]) : literal;
  return open + html + close;
};

const inlineElementToCustomHtml = (node: CustomElement, children: string): string | undefined => {
  switch (node.type) {
    case BlockType.Mention:
      if (node.id === '@room') return '@room';
      return `<a href="${sanitizeText(getMentionHref(node))}">${sanitizeText(node.name)}</a>`;
    case BlockType.Emoticon:
      if (!isMxcUri(node.key)) return sanitizeText(node.key);
      return `<img data-mx-emoticon src="${sanitizeText(node.key)}" alt="${sanitizeText(
        node.shortcode
      )}" title="${sanitizeText(node.shortcode)}" height="32" />`;
    case BlockType.Link: {
      const { open, close } = linkTags(node);
      return open + children + close;
    }
    case BlockType.PasteMarker:
      return editorPasteMarkerElementToCustomHtml(node);
    default:
      return undefined;
  }
};

/** The rich HTML of one Slate node, optionally rendering inline Markdown in its children. */
export function nodeToCustomHtml(
  node: Descendant,
  linkSchemes?: readonly string[],
  renderLine?: RenderLine
): string {
  if (Text.isText(node)) return textToCustomHtml(node, renderLine);

  const children = () =>
    node.children.map((child) => nodeToCustomHtml(child, linkSchemes, renderLine)).join('');
  const line = () => (renderLine ? renderLine(node.children) : children());
  // A rich link owns its href, even when the label contains Markdown or raw HTML links.
  const label = node.type === BlockType.Link ? line().replace(/<\/?a(?=[\s>])[^>]*>/g, '') : '';
  const inline = inlineElementToCustomHtml(node, label);
  if (inline !== undefined) {
    return node.type === BlockType.Link ? sanitizeComposedHtml(inline, linkSchemes) : inline;
  }

  switch (node.type) {
    case BlockType.Paragraph:
    case BlockType.QuoteLine:
      return `${line()}${LINE_BREAK}`;
    case BlockType.Heading:
      return `<h${node.level}>${line()}</h${node.level}>`;
    case BlockType.CodeLine:
      return `${sanitizeText(nodeToPlainText(node))}`;
    case BlockType.CodeBlock:
      return `<pre><code>${children()}</code></pre>`;
    case BlockType.BlockQuote:
      return `<blockquote>${children()}</blockquote>`;
    case BlockType.ListItem:
      return `<li><p>${line()}</p></li>`;
    case BlockType.OrderedList:
      return `<ol>${children()}</ol>`;
    case BlockType.UnorderedList:
      return `<ul>${children()}</ul>`;
    default:
      return children();
  }
}

const isParagraph = (node: Descendant) =>
  Element.isElement(node) && node.type === BlockType.Paragraph;

/** Converts composer content to `org.matrix.custom.html`, with one Markdown parse per run of lines. */
export const toMatrixCustomHTML = (
  content: Descendant | Descendant[],
  { markdown, linkSchemes }: OutputOptions = {}
): string => {
  const nodes = Array.isArray(content) ? content : [content];
  if (!markdown) return nodes.map((node) => nodeToCustomHtml(node, linkSchemes)).join('');
  const render = (lines: Descendant[][], inline: boolean): string => {
    // Keep atoms opaque to Markdown. Their text projection is used in code and HTML attributes,
    // and their trusted HTML projection is inserted only after the authored HTML is sanitized.
    const values: { plain: string; html: string; link: boolean }[] = [];
    let prefix = '';
    const source = lines
      .map((children) =>
        children
          .map((node) => {
            const html = nodeToCustomHtml(node, linkSchemes, renderLine);
            if (Text.isText(node) && html === sanitizeText(node.text)) return node.text;
            if (!prefix) {
              prefix = `MR${crypto.getRandomValues(new Uint32Array(4)).join('X')}Atom`;
              const input = lines.map(childrenToPlainText).join('\n');
              while (input.includes(prefix)) prefix += 'X';
            }
            const link = /<a(?=[\s>])/.test(html);
            const text = nodeToPlainText(node);
            const plain =
              !Text.isText(node) &&
              node.type === BlockType.Mention &&
              node.id.startsWith('@') &&
              !text.startsWith('@')
                ? `@${text}`
                : text;
            return `${prefix}${values.push({ plain: sanitizeText(plain), html, link }) - 1}Z`;
          })
          .join('')
      )
      .join('\n');
    return renderComposerMarkdown(source, linkSchemes, inline, { prefix, values });
  };
  const renderLine: RenderLine = (children) => render([children], true);
  let html = '';
  let lines: Descendant[][] = [];
  const flush = () => {
    if (lines.length === 0) return;
    html += render(lines, false);
    lines = [];
  };
  for (const node of nodes) {
    if (isParagraph(node)) lines.push(node.children);
    else {
      flush();
      html += nodeToCustomHtml(node, linkSchemes, renderLine);
    }
  }
  flush();
  return html.trimEnd();
};

/** Removes the line breaks the block serializers leave at either end. */
export const trimCustomHtml = (customHtml: string): string =>
  customHtml.replace(/^(?:<br\s*\/?>)+/, '').replace(/(?:<br\s*\/?>)+$/, '');

/** Only paragraphs, text and breaks can be redundant with the plain body. */
export const customHtmlEqualsPlainText = (customHtml: string, plainText: string): boolean => {
  const nodes = parseHtmlToDom(customHtml);
  const readLine = (children: ChildNode[]): string | undefined => {
    let text = '';
    let afterBreak = false;
    for (const child of children) {
      if (isText(child)) {
        text += afterBreak && child.data.startsWith('\n') ? child.data.slice(1) : child.data;
        afterBreak = false;
      } else if (isTag(child) && child.name === 'br' && Object.keys(child.attribs).length === 0) {
        text += '\n';
        afterBreak = true;
      } else return undefined;
    }
    return text;
  };
  const paragraphs = nodes.filter((node) => !isText(node) || node.data.trim() !== '');
  if (
    paragraphs.every(
      (node) => isTag(node) && node.name === 'p' && Object.keys(node.attribs).length === 0
    )
  ) {
    const lines = paragraphs.map((node) => (isTag(node) ? readLine(node.children) : undefined));
    return lines.every((line) => line !== undefined) && lines.join('\n\n') === plainText;
  }
  return readLine(nodes) === plainText;
};

const inlineElementToPlainText = (node: CustomElement, children: string): string | undefined => {
  switch (node.type) {
    case BlockType.Mention:
      return node.name;
    case BlockType.Link:
      return children;
    case BlockType.Emoticon:
      return isMxcUri(node.key) ? `:${node.shortcode}:` : node.key;
    case BlockType.PasteMarker:
      return editorPasteMarkerElementToPlainText(node);
    default:
      return undefined;
  }
};

const childrenToPlainText = (nodes: Descendant[]): string => nodes.map(nodeToPlainText).join('');

// Blocks that are a single line of text in the plain body.
const LINE_BLOCKS: ReadonlySet<string> = new Set([
  BlockType.Paragraph,
  BlockType.QuoteLine,
  BlockType.ListItem,
  BlockType.CodeLine,
]);

const prefixLines = (text: string, prefix: (index: number) => string): string =>
  text
    .split('\n')
    .filter((line, index, lines) => index < lines.length - 1 || line !== '')
    .map((line, index) => `${prefix(index)}${line}\n`)
    .join('');

function nodeToPlainText(node: Descendant): string {
  if (Text.isText(node)) return node.text;

  const children = childrenToPlainText(node.children);
  const inline = inlineElementToPlainText(node, children);
  if (inline !== undefined) return inline;

  if (LINE_BLOCKS.has(node.type)) return `${children}\n`;

  switch (node.type) {
    case BlockType.Heading:
      return `${'#'.repeat(node.level)} ${children}\n`;
    case BlockType.CodeBlock:
      return `\`\`\`\n${children}\`\`\`\n`;
    case BlockType.BlockQuote:
      return prefixLines(children, () => '> ');
    case BlockType.OrderedList:
      return prefixLines(children, (index) => `${index + 1}. `);
    case BlockType.UnorderedList:
      return prefixLines(children, () => '- ');
    default:
      return children;
  }
}

/** Converts composer content to the plain-text `body`, one line per block. */
export const toPlainText = (node: Descendant | Descendant[]): string => {
  const nodes = Array.isArray(node) ? node : [node];
  const text = childrenToPlainText(nodes);
  // Every block ends its line; the body needs no newline after the last one.
  return text.endsWith('\n') ? text.slice(0, -1) : text;
};

/** Drop outer blank lines, not indentation or Markdown escapes from non-blank lines. */
export const messageBody = (text: string, markdown: boolean): string => {
  if (!markdown || text.trim() === '') return text.trim();
  const lines = text.split('\n');
  const hasText = (line: string) => line.trim() !== '';
  return lines.slice(lines.findIndex(hasText), lines.findLastIndex(hasText) + 1).join('\n');
};
