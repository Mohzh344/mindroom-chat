import { createEditor, Editor, Transforms, type Descendant } from 'slate';
import { withHistory } from 'slate-history';
import { expect, it } from 'vitest';
import { withWordUndo } from '../../editor/history';
import { toPlainText } from '../../editor/output';
import { BlockType, MarkType } from '../../editor/types';
import {
  createEmoticonElement,
  createLinkElement,
  createMentionElement,
  createParagraphElement,
  withInlineElements,
} from '../../editor/utils';
import { createRoomInputPasteMarkerElement } from '../RoomInputExtensions';
import { composeTextMessage } from '../composeTextMessage';
import { applyAiText, prepareAiTarget } from './slateAiEdit';

type Paragraph = ReturnType<typeof createParagraphElement>;
const paragraph = (...children: Paragraph['children']): Paragraph => ({
  type: BlockType.Paragraph,
  children,
});
const draft = (...children: Descendant[]) => {
  const editor = withInlineElements(withWordUndo(withHistory(createEditor())));
  editor.children = children;
  return editor;
};
const selectAll = (editor: Editor) => ({
  anchor: Editor.end(editor, []),
  focus: Editor.start(editor, []),
});
const plan = (editor: Editor) => {
  const target = prepareAiTarget(editor, editor.selection);
  if (target.problem) throw Error(target.problem);
  return target;
};
const mention = createMentionElement('@ada:example.org', 'Ada', false);

it('extracts a backward multi-paragraph selection with bounded context and preserves outside atoms', () => {
  const prefix = 'A'.repeat(450);
  const editor = draft(
    paragraph({ text: '' }, mention, { text: `${prefix}first line` }),
    paragraph({ text: `last ${'Z'.repeat(450)}` })
  );
  Transforms.select(editor, {
    anchor: { path: [1, 0], offset: 4 },
    focus: { path: [0, 2], offset: prefix.length },
  });
  expect(plan(editor).text).toEqual({
    target_text: 'first line\nlast',
    context_before: 'A'.repeat(400),
    context_after: ` ${'Z'.repeat(399)}`,
  });
  applyAiText(editor, plan(editor).range, 'new\nlines');
  expect(toPlainText(editor.children)).toBe(`Ada${prefix}new\nlines ${'Z'.repeat(450)}`);
  expect(Editor.node(editor, [0, 1])[0]).toBe(mention);
});

it.each([
  ['mention', paragraph({ text: 'Hey ' }, mention, { text: ' there' })],
  [
    'emoji',
    paragraph({ text: 'Hey ' }, createEmoticonElement('mxc://example.org/one', 'wave'), {
      text: ' there',
    }),
  ],
  [
    'link',
    paragraph({ text: 'Hey ' }, createLinkElement('https://example.org', 'there'), { text: '!' }),
  ],
  [
    'paste marker',
    paragraph(
      { text: 'Hey ' },
      createRoomInputPasteMarkerElement({
        id: 'p',
        fileName: 'paste.txt',
        chars: 100,
        raw: '[paste]',
      }),
      { text: ' there' }
    ),
  ],
  ...Object.values(MarkType).map(
    (mark) => [mark, paragraph({ text: 'Hey ', [mark]: true }, { text: 'there' })] as const
  ),
  [
    'code block',
    {
      type: BlockType.CodeBlock,
      children: [{ type: BlockType.CodeLine, children: [{ text: 'let value = 1;' }] }],
    },
  ],
  [
    'multi-line quote',
    {
      type: BlockType.BlockQuote,
      children: [
        { type: BlockType.QuoteLine, children: [{ text: 'one' }] },
        { type: BlockType.QuoteLine, children: [{ text: 'two' }] },
      ],
    },
  ],
] satisfies Array<readonly [string, Descendant]>)(
  'rejects a whole draft or selection containing %s',
  (_, node) => {
    const editor = draft(node);
    expect(prepareAiTarget(editor, null)).toEqual({ problem: 'uneditable' });
    expect(prepareAiTarget(editor, selectAll(editor))).toEqual({ problem: 'uneditable' });
    expect(editor.children).toEqual([node]);
    expect(editor.history.undos).toHaveLength(0);
  }
);

it('keeps a multiline rewrite in one heading with unselected marks intact', () => {
  const editor = draft({
    type: BlockType.Heading,
    level: 2,
    children: [{ text: 'Title: ', bold: true }, { text: 'rough' }, { text: '!', italic: true }],
  });
  Transforms.select(editor, {
    anchor: { path: [0, 1], offset: 0 },
    focus: { path: [0, 1], offset: 5 },
  });
  const before = structuredClone(editor.children);
  const target = plan(editor);
  expect(applyAiText(editor, target.range, 'clean\nrewrite').text).toBe('clean rewrite');
  expect(editor.children).toEqual([
    {
      type: BlockType.Heading,
      level: 2,
      children: [
        { text: 'Title: ', bold: true },
        { text: 'clean rewrite' },
        { text: '!', italic: true },
      ],
    },
  ]);
  editor.undo();
  expect(editor.children).toEqual(before);
});

it.each([false, true])(
  'serializes real numbered list items after a multiline rewrite (Markdown: %s)',
  (markdown) => {
    const editor = draft({
      type: BlockType.OrderedList,
      children: [
        { type: BlockType.ListItem, children: [{ text: 'rough context.' }] },
        { type: BlockType.ListItem, children: [{ text: 'Next item.' }] },
      ],
    });
    Transforms.select(editor, {
      anchor: { path: [0, 0, 0], offset: 0 },
      focus: { path: [0, 0, 0], offset: 5 },
    });
    const before = structuredClone(editor.children);
    const { range } = plan(editor);
    expect(applyAiText(editor, range, 'Clear\nPrecise').text).toBe('Clear\nPrecise');
    expect(composeTextMessage(editor, markdown, undefined)).toMatchObject({
      body: '1. Clear\n2. Precise context.\n3. Next item.',
      format: 'org.matrix.custom.html',
      formatted_body:
        '<ol><li><p>Clear</p></li><li><p>Precise context.</p></li><li><p>Next item.</p></li></ol>',
    });
    expect(editor.history.undos).toHaveLength(1);
    editor.undo();
    expect(editor.children).toEqual(before);
    expect(editor.selection).toEqual(range);
    expect(editor.history.undos).toHaveLength(0);
  }
);

it('rejects a selection ending inside an adjacent link, even at its empty fragment boundary', () => {
  const link = createLinkElement('https://example.org', 'example');
  const editor = draft(paragraph({ text: 'rough ' }, link, { text: ' afterwards' }));
  const range = { anchor: { path: [0, 0], offset: 0 }, focus: { path: [0, 1, 0], offset: 0 } };
  // Slate would collapse deletion inside the link and insert the replacement into its label.
  expect(prepareAiTarget(editor, range)).toEqual({ problem: 'uneditable' });
});

it('keeps a replacement unmarked when the selection ends at offset zero of an adjacent spoiler', () => {
  const spoiler = { text: 'secret', spoiler: true };
  const editor = draft(paragraph({ text: 'rough' }, spoiler));
  Transforms.select(editor, {
    anchor: { path: [0, 0], offset: 0 },
    focus: { path: [0, 1], offset: 0 },
  });
  const target = plan(editor);
  expect(target.text.target_text).toBe('rough');
  expect(target.text.context_after).toBe('secret');
  applyAiText(editor, target.range, 'clean');
  expect(editor.children).toEqual([paragraph({ text: 'clean' }, spoiler)]);
  editor.undo();
  expect(editor.children).toEqual([paragraph({ text: 'rough' }, spoiler)]);
});

it.each([
  [0, 'alpha\n', 'ALPHA', 'ALPHA'],
  [0, 'alpha\n', 'ALPHA\n', 'ALPHA'],
  [2, 'pha\n', 'PHA', 'alPHA'],
] as const)(
  'preserves the paragraph boundary at offset %i when replacing %j with %j',
  (offset, original, response, firstLine) => {
    const editor = draft(paragraph({ text: 'alpha' }), paragraph({ text: 'beta' }));
    Transforms.select(editor, {
      anchor: { path: [0, 0], offset },
      focus: { path: [1, 0], offset: 0 },
    });
    const target = plan(editor);
    expect(target.text.target_text).toBe(original);
    expect(applyAiText(editor, target.range, response).text).toBe(`${response.trimEnd()}\n`);
    expect(editor.children).toEqual([paragraph({ text: firstLine }), paragraph({ text: 'beta' })]);
    editor.undo();
    expect(toPlainText(editor.children)).toBe('alpha\nbeta');
  }
);

it('separates post-edit typing from AI Undo and Redo', async () => {
  const editor = draft(paragraph({ text: 'rough' }));
  const target = plan(editor);
  applyAiText(editor, target.range, 'clean');
  await Promise.resolve();
  editor.insertText('!');
  editor.undo();
  expect(toPlainText(editor.children)).toBe('clean');
  editor.undo();
  expect(toPlainText(editor.children)).toBe('rough');
  editor.redo();
  expect(toPlainText(editor.children)).toBe('clean');
  editor.redo();
  expect(toPlainText(editor.children)).toBe('clean!');
});

it('undoes and redoes a multiline replacement as one step with the original selection', () => {
  const editor = draft(paragraph({ text: 'Hi ' }, mention, { text: ', rough text today.' }));
  const selection = { anchor: { path: [0, 2], offset: 12 }, focus: { path: [0, 2], offset: 2 } };
  Transforms.select(editor, selection);
  const original = structuredClone(editor.children);
  applyAiText(editor, plan(editor).range, 'clear\ntext');
  expect(toPlainText(editor.children)).toBe('Hi Ada, clear\ntext today.');
  expect(editor.history.undos).toHaveLength(1);
  editor.undo();
  expect(editor.children).toEqual(original);
  expect(editor.selection).toEqual(selection);
  editor.redo();
  expect(toPlainText(editor.children)).toBe('Hi Ada, clear\ntext today.');
});
