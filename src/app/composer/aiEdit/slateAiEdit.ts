import { Editor, Element, Path, Range, Text, Transforms, type Descendant, type Node } from 'slate';
import { HistoryEditor } from 'slate-history';
import { sealUndoBatch } from '../../editor/history';
import { toPlainText } from '../../editor/output';
import { BlockType, MarkType, VOID_BLOCK_TYPES } from '../../editor/types';

const fragmentText = (editor: Editor, range: Range): string => {
  const isBlock = (node: Descendant) => Element.isElement(node) && Editor.isBlock(editor, node);
  const read = (node: Descendant): string => {
    if (Text.isText(node)) return node.text;
    if (Editor.isVoid(editor, node)) return toPlainText(node);
    return node.children.map(read).join(node.children.some(isBlock) ? '\n' : '');
  };
  return Range.isCollapsed(range) ? '' : Editor.fragment(editor, range).map(read).join('\n');
};

export const aiSelection = (editor: Editor): Range | null =>
  editor.selection && fragmentText(editor, editor.selection).trim() ? editor.selection : null;

const isAtom = (node: Node) => Element.isElement(node) && VOID_BLOCK_TYPES.has(node.type);

// Keep real mentions, emoji and paste chips (and the whitespace that separates them) at either end.
const draftRange = (editor: Editor): Range | undefined => {
  const leaves = Array.from(
    Editor.nodes(editor, { at: [], match: (node) => Text.isText(node) || isAtom(node) })
  );
  const hasText = ([node]: (typeof leaves)[number]) =>
    Text.isText(node) && Boolean(node.text.trim());
  const first = leaves.findIndex(hasText);
  if (first < 0) return undefined;
  const last = leaves.findLastIndex(hasText);
  const [start, startPath] = leaves[first]!;
  const [end, endPath] = leaves[last]!;
  if (!Text.isText(start) || !Text.isText(end)) return undefined;
  return {
    anchor: leaves.slice(0, first).some(([node]) => isAtom(node))
      ? { path: startPath, offset: start.text.length - start.text.trimStart().length }
      : Editor.start(editor, []),
    focus: leaves.slice(last + 1).some(([node]) => isAtom(node))
      ? { path: endPath, offset: end.text.trimEnd().length }
      : Editor.end(editor, []),
  };
};

const editableLines = new Set<string>([
  BlockType.Paragraph,
  BlockType.Heading,
  BlockType.QuoteLine,
  BlockType.ListItem,
]);
const marks = Object.values(MarkType);
const hasProtectedContent = (node: Descendant): boolean =>
  Text.isText(node)
    ? Boolean(node.text && marks.some((mark) => node[mark]))
    : node.type === BlockType.Link || isAtom(node) || node.children.some(hasProtectedContent);

export const prepareAiTarget = (editor: Editor, selection: Range | null) => {
  const range = selection ?? draftRange(editor);
  if (!range || Range.isCollapsed(range)) return { problem: 'noTarget' } as const;
  const [start, end] = Range.edges(range);
  const line = Editor.above(editor, {
    at: start,
    match: (node) => Element.isElement(node) && editableLines.has(node.type),
  });
  const singleLine = line && Path.isAncestor(line[1], end.path);
  const fragment = Editor.fragment(editor, range);
  const plainParagraphs = fragment.every(
    (node) => Element.isElement(node) && node.type === BlockType.Paragraph
  );
  if ((!singleLine && !plainParagraphs) || fragment.some(hasProtectedContent))
    return { problem: 'uneditable' } as const;
  const target_text = fragmentText(editor, range);
  if (!target_text.trim()) return { problem: 'noTarget' } as const;
  const text = {
    target_text,
    context_before: fragmentText(editor, { anchor: Editor.start(editor, []), focus: start }).slice(
      -400
    ),
    context_after: fragmentText(editor, { anchor: end, focus: Editor.end(editor, []) }).slice(
      0,
      400
    ),
  };
  return { range, text } as const;
};

/** Replace the validated range in one sealed history batch. */
export const applyAiText = (editor: Editor, range: Range, response: string) => {
  const selectionBefore = editor.selection;
  const [start, end] = Range.edges(range);
  // Validated cross-block targets span top-level paragraphs. If the target ends at the
  // next paragraph's start, keep the separator so the rewrite cannot join it to the suffix.
  const hanging = start.path[0] !== end.path[0] && Editor.isStart(editor, end, [end.path[0]!]);
  // Enter splits list items and quote lines into real sibling blocks. A heading should
  // stay one heading instead of inserting a raw newline or creating more headings.
  const heading = Editor.above(editor, {
    at: start,
    match: (node) => Element.isElement(node) && node.type === BlockType.Heading,
  });
  const lines = response.replace(/\r\n?/g, '\n');
  const normalized = heading ? lines.replace(/\n+/g, ' ') : lines;
  const text = hanging && !normalized.endsWith('\n') ? `${normalized}\n` : normalized;
  HistoryEditor.withNewBatch(editor, () => {
    Transforms.select(editor, range);
    Transforms.delete(editor, { hanging: true });
    text.split('\n').forEach((line, index) => {
      if (index > 0) editor.insertBreak();
      // Insert a fresh unmarked leaf even if deletion collapsed into a neighboring marked leaf.
      if (line) Transforms.insertNodes(editor, { text: line }, { select: true });
    });
  });
  const batch = editor.history.undos.at(-1)!;
  batch.selectionBefore = selectionBefore;
  sealUndoBatch(editor);
  return { batch, text };
};
