import { sanitizeText } from '../rich-text/sanitize';
import { parseHtmlToDom } from '../rich-text/parseHtml';
import { ChildNode, Element as DomElement, isTag, isText } from 'domhandler';
import { getHttpUriForMxc } from 'matrix-js-sdk';
import { Descendant } from 'slate';
import { escapeMarkdownInlineSequences, HTML_ENTITY_START } from '../rich-text/markdown/utils';
import {
  getEditorMathText,
  getEditorPasteMarkerElement,
  isEditorMathBlockElement,
  parseEditorMathBlock,
} from './editorExtensions';
import { BlockType, HeadingLevel, VOID_BLOCK_TYPES } from './types';
import type {
  CodeLineElement,
  FormattedText,
  InlineContent,
  ListItemElement,
  ParagraphElement,
  QuoteLineElement,
} from './slate';
import { createEmoticonElement, createLinkElement, createMentionElement } from './utils';

type Marks = Omit<FormattedText, 'text'>;

const BLOCK_TAGS = new Set([
  'p',
  'div',
  'details',
  'section',
  'pre',
  'blockquote',
  'ol',
  'ul',
  'li',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'hr',
  'table',
  'mx-reply',
]);

// Without a blank line, Markdown can reinterpret the following block as a continuation.
const MARKDOWN_BLANK_AFTER = new Set(['p', 'blockquote', 'ul', 'ol', 'table', 'details']);

const LIST_BLOCKS = [BlockType.OrderedList, BlockType.UnorderedList];

// Blocks whose children are lines of their own rather than inline content.
const CONTAINER_BLOCKS: ReadonlySet<string> = new Set([
  BlockType.CodeBlock,
  BlockType.BlockQuote,
  ...LIST_BLOCKS,
]);

/** The text content of a DOM node, tags dropped. */
function getText(node: ChildNode): string {
  if (isText(node)) return node.data;
  if (isTag(node)) return node.children.map(getText).join('');
  return '';
}

const isBlockNode = (node: ChildNode): boolean =>
  isTag(node) && (BLOCK_TAGS.has(node.name) || isEditorMathBlockElement(node));

const MATRIX_TO_PREFIX = 'https://matrix.to/#/';

/** Reads a user, room, or event permalink; other links stay links. */
const parseMatrixToLink = (
  href: string
): { id: string; eventId?: string; viaServers?: string[] } | undefined => {
  if (!href.startsWith(MATRIX_TO_PREFIX)) return undefined;
  const [path = '', query] = href.slice(MATRIX_TO_PREFIX.length).split('?');
  const [rawId, rawEventId] = path.split('/');
  if (!rawId) return undefined;
  try {
    const id = decodeURIComponent(rawId);
    if (!/^[@!#]/.test(id)) return undefined;
    const eventId = rawEventId ? decodeURIComponent(rawEventId) : undefined;
    const viaServers = new URLSearchParams(query ?? '').getAll('via');
    return { id, eventId, viaServers: viaServers.length > 0 ? viaServers : undefined };
  } catch (error) {
    if (error instanceof URIError) return undefined;
    throw error;
  }
};

const sameMarks = (a: FormattedText, b: FormattedText): boolean =>
  !!a.bold === !!b.bold &&
  !!a.italic === !!b.italic &&
  !!a.underline === !!b.underline &&
  !!a.strikeThrough === !!b.strikeThrough &&
  !!a.code === !!b.code &&
  !!a.spoiler === !!b.spoiler;

const isFormattedText = (node: InlineContent): node is FormattedText =>
  'text' in node && !('type' in node);

/** Joins neighbouring text leaves with the same marks and gives inline nodes caret positions. */
const mergeTexts = (nodes: InlineContent[]): InlineContent[] => {
  const merged: InlineContent[] = [];
  nodes.forEach((node) => {
    const last = merged[merged.length - 1];
    if (isFormattedText(node) && last && isFormattedText(last) && sameMarks(last, node)) {
      merged[merged.length - 1] = { ...last, text: last.text + node.text };
      return;
    }
    if (isFormattedText(node) && node.text === '' && merged.length > 0) return;
    if (!isFormattedText(node) && (!last || !isFormattedText(last))) merged.push({ text: '' });
    merged.push(node);
  });
  const last = merged.at(-1);
  if (!last || !isFormattedText(last)) merged.push({ text: '' });
  return merged;
};

const textLeaf = (text: string, marks: Marks): FormattedText => {
  const leaf: FormattedText = { text };
  (Object.keys(marks) as (keyof Marks)[]).forEach((mark) => {
    if (marks[mark]) leaf[mark] = true;
  });
  return leaf;
};

const wrapMarkdown = (marker: string, children: InlineContent[], closing = marker) => [
  { text: marker },
  ...children,
  { text: closing },
];

const hasClass = (node: DomElement, name: string): boolean =>
  (node.attribs.class ?? '').split(/\s+/).includes(name);

const isFootnoteBackref = (node: ChildNode): boolean =>
  isTag(node) && node.name === 'a' && hasClass(node, 'footnote-backref');

const inlineCode = (text: string, marker?: string): string => {
  if (text === '') return '<code></code>';
  const lengths = new Set(Array.from(text.matchAll(/`+/g), (run) => run[0].length));
  let length = 1;
  while (lengths.has(length)) length += 1;
  const delimiter = marker || '`'.repeat(length);
  // CommonMark removes one surrounding space, unless the contents are all spaces.
  const padded = /^`|`$/.test(text) || (/^ .* $/s.test(text) && text.trim() !== '');
  return `${delimiter}${padded ? ` ${text} ` : text}${delimiter}`;
};

const codeFence = (text: string, marker: string | undefined, language: string): string => {
  const preferred = /^(?:`{3,}|~{3,})$/.exec(marker ?? '')?.[0] ?? '```';
  const tilde = preferred.startsWith('~') || language.includes('`');
  let length = preferred.length;
  for (const [run] of text.matchAll(tilde ? /~+/g : /`+/g)) {
    length = Math.max(length, run.length + 1);
  }
  return (tilde ? '~' : '`').repeat(length);
};

function parseInline(
  node: ChildNode,
  marks: Marks,
  markdown: boolean,
  context?: 'table' | 'shallow'
): InlineContent[] {
  if (isText(node)) {
    const text = markdown ? escapeMarkdownInlineSequences(node.data, true) : node.data;
    return [textLeaf(text, marks)];
  }
  if (!isTag(node) || (markdown && isFootnoteBackref(node))) return [];

  const pasteMarker = getEditorPasteMarkerElement(node, getText);
  if (pasteMarker) return [pasteMarker];

  const math = getEditorMathText(node, getText, markdown);
  if (math !== undefined) return [textLeaf(math, marks)];

  const children = (childMarks: Marks) =>
    // eslint-disable-next-line @typescript-eslint/no-use-before-define
    context === 'shallow' ? [] : parseInlineChildren(node.children, childMarks, markdown, context);
  const md = node.attribs['data-md'];

  switch (node.name) {
    case 'sup': {
      if (markdown && hasClass(node, 'footnote-ref')) {
        const anchor = node.children.find((child) => isTag(child) && child.name === 'a');
        const number = anchor && isTag(anchor) && /^#fn(\d+)$/.exec(anchor.attribs.href ?? '')?.[1];
        if (number) return [textLeaf(`[^${number}]`, marks)];
      }
      return children(marks);
    }
    case 'img': {
      const src = node.attribs.src;
      if (
        src &&
        'data-mx-emoticon' in node.attribs &&
        getHttpUriForMxc('https://example.invalid', src)
      ) {
        const shortcode = (node.attribs.title || node.attribs.alt || '').replace(/^:|:$/g, '');
        return [createEmoticonElement(src, shortcode)];
      }
      const alt = node.attribs.alt ?? '';
      if (markdown && src?.startsWith('mxc://')) {
        const label = escapeMarkdownInlineSequences(sanitizeText(alt));
        const destination = sanitizeText(src).replace(/[\\()]/g, '\\$&');
        return [textLeaf(`![${label}](${destination})`, marks)];
      }
      return [textLeaf(alt || node.attribs.title || '', marks)];
    }
    case 'a': {
      const href = node.attribs.href ?? '';
      const permalink = parseMatrixToLink(href);
      const text = getText(node);
      if (permalink) {
        return [
          createMentionElement(
            permalink.id,
            text || permalink.id,
            permalink.id === '@room',
            permalink.eventId,
            permalink.viaServers,
            href
          ),
        ];
      }
      if (markdown) {
        const label = children(marks);
        // An HTML href is already decoded. Markdown would decode it again in a destination.
        if (
          text === href &&
          HTML_ENTITY_START.test(href) &&
          label.length === 1 &&
          isFormattedText(label[0]!) &&
          label[0].text === text
        ) {
          return [createLinkElement(href, text)];
        }
        return !href || text === href ? label : wrapMarkdown('[', label, `](${href})`);
      }
      return href ? [{ ...createLinkElement(href, text) }] : children(marks);
    }
    case 'strong':
    case 'b':
      return markdown
        ? wrapMarkdown(md || '**', children(marks))
        : children({ ...marks, bold: true });
    case 'em':
    case 'i':
      return markdown
        ? wrapMarkdown(md || '*', children(marks))
        : children({ ...marks, italic: true });
    case 'del':
    case 's':
    case 'strike':
      return markdown
        ? wrapMarkdown(md || '~~', children(marks))
        : children({ ...marks, strikeThrough: true });
    case 'u':
      return markdown ? children(marks) : children({ ...marks, underline: true });
    case 'code': {
      if (!markdown) return children({ ...marks, code: true });
      const text = getText(node);
      // Backslashes in code are literal. The table splitter removes one before every cell pipe.
      return [
        textLeaf(inlineCode(context === 'table' ? text.replaceAll('|', '\\|') : text, md), marks),
      ];
    }
    case 'span':
      if (node.attribs['data-mx-spoiler'] !== undefined) {
        return markdown
          ? wrapMarkdown(md || '||', children(marks))
          : children({ ...marks, spoiler: true });
      }
      return children(marks);
    default:
      return children(marks);
  }
}

function parseInlineChildren(
  nodes: ChildNode[],
  marks: Marks,
  markdown: boolean,
  context?: 'table'
): InlineContent[] {
  return nodes.flatMap((child) => parseInline(child, marks, markdown, context));
}

const isEditorAtom = (node: InlineContent): boolean =>
  'type' in node && VOID_BLOCK_TYPES.has(node.type);

// Only inspect this node; callers decide how to traverse its wrappers and siblings.
const readEditorAtom = (node: DomElement) =>
  parseInline(node, {}, false, 'shallow').find(isEditorAtom);

/** These elements need Slate nodes, even if the plain body reproduces their HTML. */
export const htmlHasEditorAtoms = (html: string): boolean => {
  const hasAtom = (node: ChildNode): boolean =>
    isTag(node) && (readEditorAtom(node) !== undefined || node.children.some(hasAtom));
  return parseHtmlToDom(html).some(hasAtom);
};

const paragraph = (children: InlineContent[]): ParagraphElement => ({
  type: BlockType.Paragraph,
  children: mergeTexts(children),
});

/** Prepends `prefix` to the first text leaf of a line, so Markdown markers lead the line. */
const prefixParagraph = (line: ParagraphElement, prefix: string): ParagraphElement =>
  paragraph([{ text: prefix }, ...line.children]);

const isEmptyParagraph = (line: Descendant): boolean =>
  'type' in line &&
  line.type === BlockType.Paragraph &&
  line.children.every((child) => 'text' in child && !('type' in child) && child.text === '');

const dropTrailingEmptyLine = (lines: Descendant[]): Descendant[] => {
  const last = lines.at(-1);
  return last && isEmptyParagraph(last) ? lines.slice(0, -1) : lines;
};

const toQuoteLine = (line: Descendant): QuoteLineElement => ({
  type: BlockType.QuoteLine,
  children: 'children' in line ? (line.children as InlineContent[]) : [{ text: '' }],
});

const toListItem = (line: Descendant): ListItemElement => ({
  type: BlockType.ListItem,
  children: 'children' in line ? (line.children as InlineContent[]) : [{ text: '' }],
});

function parseBlocks(nodes: ChildNode[], markdown: boolean): Descendant[] {
  const blocks: Descendant[] = [];
  let inline: InlineContent[] = [];
  let pendingLine = false;

  const flush = (force = false) => {
    if (inline.length > 0 || force) blocks.push(paragraph(inline));
    inline = [];
    pendingLine = false;
  };

  let previousBlock: string | undefined;
  nodes.forEach((node, index) => {
    if (markdown && isTag(node) && node.name === 'hr' && hasClass(node, 'footnotes-sep')) return;
    const previous = nodes[index - 1];
    if (isText(node)) {
      // Serializer newlines between blocks or following a <br> do not add another line.
      if (
        node.data.includes('\n') &&
        node.data.trim() === '' &&
        (previousBlock || isBlockNode(nodes[index + 1] ?? node))
      )
        return;
      if (node.data.startsWith('\n') && previous && isTag(previous) && previous.name === 'br') {
        if (node.data.length === 1) return;
        node.data = node.data.slice(1);
      }
    }
    if (isTag(node) && node.name === 'br') {
      flush(true);
      previousBlock = undefined;
      return;
    }
    const block = isBlockNode(node) ? (node as DomElement) : undefined;
    const hadInline = pendingLine;
    if (block) {
      if (hadInline) flush();
    } else {
      const children = parseInline(node, {}, markdown);
      if (markdown && children.length === 0) return;
      inline.push(...children);
      pendingLine = true;
    }
    if (
      markdown &&
      ((previousBlock !== undefined && MARKDOWN_BLANK_AFTER.has(previousBlock)) ||
        (block?.name === 'hr' && hadInline) ||
        (block?.name === 'section' && hasClass(block, 'footnotes') && blocks.length > 0))
    ) {
      blocks.push(paragraph([]));
    }
    previousBlock = block?.name;
    if (block) {
      // eslint-disable-next-line @typescript-eslint/no-use-before-define
      blocks.push(...parseBlock(block, markdown));
    }
  });
  if (pendingLine) flush();
  return blocks;
}

const headingLevel = (name: string): HeadingLevel => {
  const level = Number(name.slice(1));
  return (level >= 1 && level <= 3 ? level : 3) as HeadingLevel;
};

const TABLE_SECTIONS = new Set(['thead', 'tbody', 'tfoot']);

/** The rows of a table, header and body alike, in order. */
const tableRows = (node: DomElement): DomElement[] =>
  node.children.flatMap((child) => {
    if (!isTag(child)) return [];
    if (child.name === 'tr') return [child];
    return TABLE_SECTIONS.has(child.name) ? tableRows(child) : [];
  });

/**
 * A table as one line per row, its cells between pipes; with `markdown` the line under the first
 * row marks it as a Markdown table again.
 */
const parseTable = (node: DomElement, markdown: boolean): Descendant[] => {
  const rows = tableRows(node).map((row) =>
    row.children.filter(
      (cell): cell is DomElement => isTag(cell) && (cell.name === 'th' || cell.name === 'td')
    )
  );
  const lines: Descendant[] = rows.map((cells) =>
    paragraph([
      ...cells.flatMap((cell, index) => [
        { text: index === 0 ? '| ' : ' | ' },
        // The table rule checks only the character immediately preceding a pipe, not parity.
        ...parseInlineChildren(cell.children, {}, markdown, 'table').map((leaf) =>
          markdown && isFormattedText(leaf)
            ? { ...leaf, text: leaf.text.replace(/(?<!\\)\|/g, '\\$&') }
            : leaf
        ),
      ]),
      { text: ' |' },
    ])
  );
  const header = rows[0];
  if (markdown && header?.length) {
    const markers = header.map(({ attribs: { align } }) => {
      const left = align === 'left' || align === 'center' ? ':' : '';
      const right = align === 'right' || align === 'center' ? ':' : '';
      return `${left}---${right}`;
    });
    lines.splice(1, 0, paragraph([{ text: `| ${markers.join(' | ')} |` }]));
  }
  return lines;
};

/** Details titles are HTML phrasing content, not a Markdown paragraph. Keep atoms editable. */
const rawSummary = (node: ChildNode): InlineContent[] => {
  if (isText(node)) return [{ text: sanitizeText(node.data) }];
  if (!isTag(node)) return [];
  const atom = readEditorAtom(node);
  if (atom) return [atom];
  const attrs = Object.entries(node.attribs).map(
    ([name, value]) => ` ${name}="${sanitizeText(value)}"`
  );
  const opener = `<${node.name}${attrs.join('')}>`;
  if (node.name === 'img' || node.name === 'br') return [{ text: opener }];
  return [{ text: opener }, ...node.children.flatMap(rawSummary), { text: `</${node.name}>` }];
};

const parseFootnotes = (node: DomElement): Descendant[] => {
  const list = node.children.find(
    (child): child is DomElement =>
      isTag(child) && child.name === 'ol' && hasClass(child, 'footnotes-list')
  );
  return (list?.children ?? []).flatMap((item) => {
    if (!isTag(item) || item.name !== 'li' || !hasClass(item, 'footnote-item')) return [];
    const number = /^fn(\d+)$/.exec(item.attribs.id ?? '')?.[1];
    if (!number) return [];
    const lines = dropTrailingEmptyLine(parseBlocks(item.children, true));
    return (lines.length > 0 ? lines : [paragraph([])]).map((line, index) =>
      prefixParagraph(line as ParagraphElement, index === 0 ? `[^${number}]: ` : '    ')
    );
  });
};

function parseBlock(node: DomElement, markdown: boolean): Descendant[] {
  if (isEditorMathBlockElement(node)) {
    return parseEditorMathBlock(node, getText, markdown);
  }
  const md = node.attribs['data-md'];

  switch (node.name) {
    case 'mx-reply':
      return [];
    case 'details': {
      if (!markdown) return dropTrailingEmptyLine(parseBlocks(node.children, markdown));
      const summary = node.children.find((child) => isTag(child) && child.name === 'summary');
      return [
        paragraph([
          { text: 'open' in node.attribs ? '<details open>' : '<details>' },
          ...(summary ? rawSummary(summary) : []),
        ]),
        paragraph([]),
        ...dropTrailingEmptyLine(
          parseBlocks(
            node.children.filter((child) => child !== summary),
            true
          )
        ),
        paragraph([]),
        paragraph([{ text: '</details>' }]),
      ];
    }
    case 'section':
      return markdown && hasClass(node, 'footnotes')
        ? parseFootnotes(node)
        : dropTrailingEmptyLine(parseBlocks(node.children, markdown));
    case 'table':
      return parseTable(node, markdown);
    case 'hr':
      return [paragraph([{ text: markdown ? '---' : '' }])];
    case 'h1':
    case 'h2':
    case 'h3':
    case 'h4':
    case 'h5':
    case 'h6': {
      const children = parseInlineChildren(node.children, {}, markdown);
      if (markdown) {
        return [
          paragraph([{ text: `${md || '#'.repeat(Number(node.name.slice(1)))} ` }, ...children]),
        ];
      }
      return [
        { type: BlockType.Heading, level: headingLevel(node.name), children: mergeTexts(children) },
      ];
    }
    case 'pre': {
      const codeNode = node.children.find((child) => isTag(child) && child.name === 'code');
      const className = codeNode && isTag(codeNode) ? (codeNode.attribs.class ?? '') : '';
      const language = className.match(/language-(\S+)/)?.[1] ?? '';
      const text = getText(node).replace(/\n$/, '');
      const lines = text.split('\n');
      if (markdown) {
        const fence = codeFence(text, md, language);
        return [
          paragraph([{ text: `${fence}${language}` }]),
          ...lines.map((line) => paragraph([{ text: line }])),
          paragraph([{ text: fence }]),
        ];
      }
      return [
        {
          type: BlockType.CodeBlock,
          children: lines.map<CodeLineElement>((line) => ({
            type: BlockType.CodeLine,
            children: [{ text: line }],
          })),
        },
      ];
    }
    case 'blockquote': {
      const lines = dropTrailingEmptyLine(parseBlocks(node.children, markdown));
      if (markdown) {
        return lines.map((line) => prefixParagraph(line as ParagraphElement, `${md || '>'} `));
      }
      return [{ type: BlockType.BlockQuote, children: lines.map(toQuoteLine) }];
    }
    case 'ol':
    case 'ul': {
      const ordered = node.name === 'ol';
      const start = Number(node.attribs.start ?? '1') || 1;
      const items = node.children.filter(
        (child): child is DomElement => isTag(child) && child.name === 'li'
      );
      // Every line of an item stays: further paragraphs and nested lists follow its first line.
      const itemLines = items.map((item) => {
        const lines = dropTrailingEmptyLine(parseBlocks(item.children, markdown));
        return lines.length > 0 ? lines : [paragraph([])];
      });
      if (markdown) {
        return itemLines.flatMap((lines, index) => {
          const marker = ordered ? `${start + index}. ` : `${md || '-'} `;
          // Continuation lines line up under the item text, which nests them in Markdown.
          const indent = ' '.repeat(marker.length);
          return lines.map((line, lineIndex) =>
            prefixParagraph(line as ParagraphElement, lineIndex === 0 ? marker : indent)
          );
        });
      }
      // Rich text has one level of list items, so the lines of nested lists, quotes, and code
      // continue the outer list.
      const flatten = (line: Descendant): Descendant[] =>
        'type' in line && CONTAINER_BLOCKS.has(line.type)
          ? (line.children as Descendant[]).flatMap(flatten)
          : [line];
      return [
        {
          type: ordered ? BlockType.OrderedList : BlockType.UnorderedList,
          children: itemLines.flatMap((lines) => lines.flatMap(flatten)).map(toListItem),
        },
      ];
    }
    default:
      return dropTrailingEmptyLine(parseBlocks(node.children, markdown));
  }
}

/**
 * Converts `org.matrix.custom.html` into composer content, for editing a message. With
 * `markdown`, formatting becomes the Markdown that produced it (from `data-md` where the
 * sender recorded it), so the composer shows editable source text.
 */
export const htmlToEditorInput = (unsafeHtml: string, markdown?: boolean): Descendant[] => {
  const blocks = dropTrailingEmptyLine(parseBlocks(parseHtmlToDom(unsafeHtml), !!markdown));
  return blocks.length > 0 ? blocks : [paragraph([])];
};
