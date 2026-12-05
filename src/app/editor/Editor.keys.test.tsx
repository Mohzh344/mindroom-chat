// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { Editor as SlateEditor, Transforms } from 'slate';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CustomEditor, useEditor } from './Editor';
import {
  fieldStateOf,
  findShortcut,
  usesCommandKey,
  type ShortcutId,
} from '../shortcuts/shortcuts';
import { hasShortcutHandler, runShortcut, useShortcut } from '../shortcuts/useShortcut';

// Chrome on a Mac. Slate reads the user agent once, as it loads, and there moves by line on
// Option with the up or down arrow.
vi.hoisted(() => {
  Object.defineProperty(navigator, 'userAgent', {
    configurable: true,
    value:
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/145.0.0.0 Safari/537.36',
  });
  Object.defineProperty(navigator, 'platform', { configurable: true, value: 'MacIntel' });
});

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// jsdom has no isContentEditable, which Slate reads before it takes a key from its text box.
Object.defineProperty(HTMLElement.prototype, 'isContentEditable', {
  configurable: true,
  get(this: HTMLElement) {
    return this.closest('[contenteditable]')?.getAttribute('contenteditable') === 'true';
  },
});

let root: Root | undefined;
let container: HTMLDivElement | undefined;
let slate: SlateEditor | undefined;

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = undefined;
  container = undefined;
  slate = undefined;
});

function Harness() {
  const editor = useEditor();
  slate = editor;
  useShortcut('nextRoom', () => true);
  useShortcut('undoResolve', () => true);
  useShortcut('find', () => true);
  useShortcut('findNext', () => true);
  useShortcut('findPrevious', () => true);
  return <CustomEditor editor={editor} placeholder="Send a message..." />;
}

const textBox = () => {
  container = document.createElement('div');
  document.body.append(container);
  act(() => {
    root = createRoot(container!);
    root.render(<Harness />);
  });
  return container.querySelector<HTMLElement>('[contenteditable="true"]')!;
};

/** Dispatch after Slate's own key handler, as the app does on the window. */
const pressShortcut = async (target: HTMLElement, key: KeyboardEventInit) => {
  let handled: ShortcutId | undefined;
  const listen = (event: KeyboardEvent) => {
    const id = findShortcut(event, {
      apple: usesCommandKey(),
      composing: false,
      computer: false,
      overlay: 'none',
      registered: hasShortcutHandler,
    });
    if (!id || !runShortcut(id, event)) return;
    handled = id;
    event.preventDefault();
  };
  window.addEventListener('keydown', listen);
  try {
    await act(async () => {
      target.dispatchEvent(
        new KeyboardEvent('keydown', { ...key, bubbles: true, cancelable: true })
      );
    });
  } finally {
    window.removeEventListener('keydown', listen);
  }
  return handled;
};

// Slate's hotkeys read the key code, as browsers set it.
const optionDown = { key: 'ArrowDown', code: 'ArrowDown', keyCode: 40, which: 40, altKey: true };
const commandZ = { key: 'z', code: 'KeyZ', keyCode: 90, which: 90, metaKey: true };

describe('CustomEditor on Apple platforms', () => {
  it.each([
    ['f', false, 'find'],
    ['g', false, 'findNext'],
    ['G', true, 'findPrevious'],
  ] as const)('leaves Command+%s to conversation Find', async (key, shiftKey, shortcut) => {
    expect(await pressShortcut(textBox(), { key, shiftKey, metaKey: true })).toBe(shortcut);
  });

  it('leaves Option and the down arrow in an empty text box to the next room shortcut', async () => {
    expect(await pressShortcut(textBox(), optionDown)).toBe('nextRoom');
  });

  it('keeps Option and the down arrow, which move by line, once the text box holds text', async () => {
    const editable = textBox();
    await act(async () =>
      Transforms.insertText(slate!, 'hello', { at: SlateEditor.start(slate!, []) })
    );
    expect(editable.textContent).toBe('hello');
    expect(await pressShortcut(editable, optionDown)).toBeUndefined();
  });

  it('leaves Command+Z to undo resolve in a fresh composer', async () => {
    const editable = textBox();
    expect(slate!.history.undos).toHaveLength(0);
    expect(await pressShortcut(editable, commandZ)).toBe('undoResolve');
  });

  it('undoes a draft deletion instead of a resolve when the composer is empty', async () => {
    const editable = textBox();
    const editor = slate!;
    await act(async () =>
      Transforms.insertText(editor, 'draft', { at: SlateEditor.start(editor, []) })
    );
    await act(async () => Transforms.delete(editor, { at: SlateEditor.range(editor, []) }));
    expect(fieldStateOf(editable)).toBe('empty');
    expect(editor.history.undos.length).toBeGreaterThan(0);

    expect(await pressShortcut(editable, commandZ)).toBeUndefined();
    expect(editable.textContent).toBe('draft');
  });
});
