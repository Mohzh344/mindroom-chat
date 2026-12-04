// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Editor, Transforms, type Descendant } from 'slate';
import { createComposerEditor, CustomEditor, useEditor } from './Editor';
import { toPlainText } from './output';
import { BlockType } from './types';
import { createMentionElement } from './utils';

vi.mock('./Editor.css', () =>
  Object.fromEntries(
    [
      'BlockQuote',
      'CodeBlock',
      'Editor',
      'EditorOptions',
      'EditorPlaceholder',
      'EditorTextarea',
      'EditorTextareaScroll',
      'Emoticon',
      'InlineChip',
      'InlineChipHighlight',
      'InlineChipSelected',
      'InlineCode',
      'MarkdownLink',
      'MarkdownMarker',
      'Spoiler',
    ].map((name) => [name, name])
  )
);
vi.mock('folds', () => ({
  Box: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
  Scroll: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
  Text: ({ children }: { children?: React.ReactNode }) => <span>{children}</span>,
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;
let container: HTMLDivElement | undefined;

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = undefined;
  container = undefined;
});

const textBox = (props: {
  ariaLabel?: string;
  initialValue?: Descendant[];
  styleMarkdown?: boolean;
  markdownCommands?: boolean;
}) => {
  function Harness() {
    const editor = useEditor();
    return (
      <CustomEditor
        editor={editor}
        editableName="RoomInput"
        placeholder="Send a message..."
        {...props}
      />
    );
  }
  container = document.createElement('div');
  document.body.append(container);
  act(() => {
    root = createRoot(container!);
    root.render(<Harness />);
  });
  return container.querySelector('[contenteditable="true"]')!;
};

describe('CustomEditor', () => {
  it('gives each composer its own default paragraph', () => {
    const first = createComposerEditor();
    const second = createComposerEditor();
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    act(() => {
      root!.render(
        <>
          <CustomEditor editor={first} />
          <CustomEditor editor={second} />
        </>
      );
    });
    expect(first.children[0]).toBeDefined();
    expect(second.children[0]).toBeDefined();
    expect(first.children[0]).not.toBe(second.children[0]);
  });

  it('names the text box for code apart from its accessible name, the placeholder', () => {
    const editable = textBox({});
    expect(editable.getAttribute('data-editable-name')).toBe('RoomInput');
    expect(editable.getAttribute('aria-label')).toBe('Send a message...');
  });

  it('takes an explicit accessible name over the placeholder', () => {
    expect(textBox({ ariaLabel: 'Reply' }).getAttribute('aria-label')).toBe('Reply');
  });

  it('shows the direction controls of a mention label as code points, as the message sends it', () => {
    // A message being edited keeps the label its HTML gave the mention.
    const mention = createMentionElement('@ops\u202enimda:example.org', '@ops\u202enimda', false);
    textBox({
      initialValue: [
        { type: BlockType.Paragraph, children: [{ text: '' }, mention, { text: '' }] },
      ],
    });
    // Slate keeps a zero-width character (U+FEFF) after an inline element's label.
    const chip = container!.querySelector('[data-editor-inline="mention"]');
    expect(chip?.textContent?.replace(/\uFEFF/g, '')).toBe('@ops<U+202E>nimda');
  });

  describe('with Markdown styled', () => {
    const line = (text: string): Descendant[] => [
      { type: BlockType.Paragraph, children: [{ text }] },
    ];
    const markers = () =>
      [...container!.querySelectorAll('.MarkdownMarker')].map((marker) => marker.textContent);

    it('styles the text and dims its syntax, keeping every character as typed', () => {
      const editable = textBox({
        styleMarkdown: true,
        initialValue: line('a **b** [c](https://x.example)'),
      });
      expect(markers()).toEqual(['**', '**', '[', '](https://x.example)']);
      expect(editable.querySelector('strong')?.textContent).toBe('b');
      expect(editable.querySelector('.MarkdownLink')?.textContent).toBe('c');
      expect(editable.textContent).toBe('a **b** [c](https://x.example)');
    });

    it('styles nothing where the message reads no Markdown', () => {
      const editable = textBox({ initialValue: line('a **b**') });
      expect(markers()).toEqual([]);
      expect(editable.querySelector('strong')).toBeNull();
    });

    it('styles nothing in a message sent with /plain where commands are read', () => {
      textBox({
        styleMarkdown: true,
        markdownCommands: true,
        initialValue: line('/plain a **b**'),
      });
      expect(markers()).toEqual([]);
    });

    it('styles /plain where no commands are read, as in the edit box', () => {
      textBox({ styleMarkdown: true, initialValue: line('/plain a **b**') });
      expect(markers()).toEqual(['**', '**']);
    });
  });

  const slateFragmentData = (fragment: Descendant[], plainText: string): DataTransfer => {
    const encoded = window.btoa(encodeURIComponent(JSON.stringify(fragment)));
    return {
      getData: (type: string) => {
        if (type === 'application/x-slate-fragment') return encoded;
        if (type === 'text/plain') return plainText;
        return '';
      },
    } as unknown as DataTransfer;
  };

  it('keeps list formatting on select-all rich fragment paste and restores the draft in one undo', () => {
    const editor = createComposerEditor();
    const draft: Descendant[] = [
      { type: BlockType.Paragraph, children: [{ text: 'Intro' }] },
      {
        type: BlockType.OrderedList,
        children: [
          { type: BlockType.ListItem, children: [{ text: 'old 1' }] },
          { type: BlockType.ListItem, children: [{ text: 'old 2' }] },
        ],
      },
    ];
    const pastedList: Descendant[] = [
      {
        type: BlockType.OrderedList,
        children: [
          { type: BlockType.ListItem, children: [{ text: 'A' }] },
          { type: BlockType.ListItem, children: [{ text: 'B' }] },
        ],
      },
    ];
    editor.children = structuredClone(draft);
    Transforms.select(editor, {
      anchor: Editor.start(editor, []),
      focus: Editor.end(editor, []),
    });

    editor.insertData(slateFragmentData(pastedList, 'A\nB'));

    expect(editor.children).toEqual(pastedList);
    expect(toPlainText(editor.children, true)).toBe('1. A\n2. B');
    expect(editor.history.undos).toHaveLength(1);

    editor.undo();
    expect(editor.children).toEqual(draft);
  });

  it('keeps list formatting on partial-selection rich fragment paste and restores the draft in one undo', () => {
    const editor = createComposerEditor();
    const keep: Descendant = { type: BlockType.Paragraph, children: [{ text: 'Keep' }] };
    const draft: Descendant[] = [
      keep,
      { type: BlockType.Paragraph, children: [{ text: 'Intro' }] },
      {
        type: BlockType.OrderedList,
        children: [
          { type: BlockType.ListItem, children: [{ text: 'old 1' }] },
          { type: BlockType.ListItem, children: [{ text: 'old 2' }] },
        ],
      },
    ];
    const pastedList: Descendant[] = [
      {
        type: BlockType.OrderedList,
        children: [
          { type: BlockType.ListItem, children: [{ text: 'A' }] },
          { type: BlockType.ListItem, children: [{ text: 'B' }] },
        ],
      },
    ];
    editor.children = structuredClone(draft);
    Transforms.select(editor, {
      anchor: Editor.start(editor, [1]),
      focus: Editor.end(editor, []),
    });

    editor.insertData(slateFragmentData(pastedList, 'A\nB'));

    expect(editor.children).toEqual([keep, ...pastedList]);
    expect(toPlainText(editor.children, true)).toBe('Keep\n1. A\n2. B');
    expect(editor.history.undos).toHaveLength(1);

    editor.undo();
    expect(editor.children).toEqual(draft);
  });
});
