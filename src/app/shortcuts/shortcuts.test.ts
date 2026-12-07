// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import {
  SHORTCUTS,
  SHORTCUT_IDS,
  ariaShortcut,
  fieldStateOf,
  findShortcut,
  formatShortcut,
  matchesHotkey,
  matchesKeys,
  matchesShortcut,
  moveStep,
  shortcutOfAria,
  type ShortcutContext,
  type ShortcutId,
  type ShortcutKeyEvent,
} from './shortcuts';

type Press = Partial<ShortcutKeyEvent> & { key: string };

const press = ({ key, ...rest }: Press): ShortcutKeyEvent => ({
  key,
  code: '',
  altKey: false,
  ctrlKey: false,
  metaKey: false,
  shiftKey: false,
  isComposing: false,
  keyCode: 0,
  defaultPrevented: false,
  target: document.body,
  ...rest,
});

const context = (overrides: Partial<ShortcutContext> = {}): ShortcutContext => ({
  apple: false,
  composing: false,
  computer: false,
  overlay: 'none',
  registered: () => true,
  ...overrides,
});

afterEach(() => {
  document.body.innerHTML = '';
});

describe('matchesKeys', () => {
  it('reads mod as Command on Apple platforms and Ctrl elsewhere', () => {
    expect(
      matchesKeys(press({ key: 'm', metaKey: true, shiftKey: true }), 'mod+shift+m', true)
    ).toBe(true);
    expect(
      matchesKeys(press({ key: 'M', ctrlKey: true, shiftKey: true }), 'mod+shift+m', false)
    ).toBe(true);
    // The other platform's modifier is a different chord.
    expect(
      matchesKeys(press({ key: 'm', ctrlKey: true, shiftKey: true }), 'mod+shift+m', true)
    ).toBe(false);
    expect(
      matchesKeys(press({ key: 'm', metaKey: true, shiftKey: true }), 'mod+shift+m', false)
    ).toBe(false);
  });

  it('reads ctrl as Control on every platform', () => {
    const space = { key: ' ', ctrlKey: true, shiftKey: true };
    expect(matchesKeys(press(space), 'ctrl+shift+space', true)).toBe(true);
    expect(matchesKeys(press(space), 'ctrl+shift+space', false)).toBe(true);
    const command = { key: ' ', metaKey: true, shiftKey: true };
    expect(matchesKeys(press(command), 'ctrl+shift+space', true)).toBe(false);
    expect(matchesKeys(press({ ...space, metaKey: true }), 'ctrl+shift+space', true)).toBe(false);
  });

  it('needs exactly the modifiers of the chord', () => {
    expect(matchesKeys(press({ key: 'ArrowDown', altKey: true }), 'alt+down', false)).toBe(true);
    expect(
      matchesKeys(press({ key: 'ArrowDown', altKey: true, shiftKey: true }), 'alt+down', false)
    ).toBe(false);
    expect(
      matchesKeys(press({ key: 'ArrowDown', altKey: true, ctrlKey: true }), 'alt+down', false)
    ).toBe(false);
    expect(matchesKeys(press({ key: 'ArrowDown' }), 'alt+down', false)).toBe(false);
  });

  it("matches another script's letter by its place on the keyboard", () => {
    // Ctrl and the M key on a Russian layout types `ь`.
    expect(
      matchesKeys(
        press({ key: 'Ь', code: 'KeyM', ctrlKey: true, shiftKey: true }),
        'mod+shift+m',
        false
      )
    ).toBe(true);
    // On AZERTY the key at KeyQ types `a`: the letter counts, not the place.
    expect(matchesKeys(press({ key: 'a', code: 'KeyQ', ctrlKey: true }), 'mod+a', false)).toBe(
      true
    );
    expect(matchesKeys(press({ key: 'a', code: 'KeyQ', ctrlKey: true }), 'mod+q', false)).toBe(
      false
    );
  });

  it('matches punctuation typed with Shift where the layout needs it, and by place for other scripts', () => {
    // German types `/` with Shift and 7.
    expect(
      matchesKeys(
        press({ key: '/', code: 'Digit7', ctrlKey: true, shiftKey: true }),
        'mod+/',
        false
      )
    ).toBe(true);
    // The German `-` key sits where US keyboards have `/`: Ctrl and it stays the browser's zoom.
    expect(matchesKeys(press({ key: '-', code: 'Slash', ctrlKey: true }), 'mod+/', false)).toBe(
      false
    );
    // A Russian layout types `б` on the comma key.
    expect(matchesKeys(press({ key: 'б', code: 'Comma', ctrlKey: true }), 'mod+,', false)).toBe(
      true
    );
    expect(
      matchesKeys(press({ key: 'Dead', code: 'Backslash', metaKey: true }), 'mod+\\', true)
    ).toBe(true);
  });
});

describe('matchesHotkey', () => {
  it('matches mod+enter with Meta on Apple platforms and Ctrl elsewhere', () => {
    expect(matchesHotkey('mod+enter', { key: 'Enter', metaKey: true }, true)).toBe(true);
    expect(matchesHotkey('mod+enter', { key: 'Enter', ctrlKey: true }, true)).toBe(false);
    expect(matchesHotkey('mod+enter', { key: 'Enter', ctrlKey: true }, false)).toBe(true);
    expect(matchesHotkey('mod+enter', { key: 'Enter', metaKey: true }, false)).toBe(false);
  });

  it('matches minimal synthetic events without optional modifier or code fields', () => {
    expect(matchesHotkey('enter', { key: 'Enter' })).toBe(true);
    expect(matchesHotkey('shift+enter', { key: 'Enter' })).toBe(false);
    expect(matchesHotkey('shift+enter', { key: 'Enter', shiftKey: true })).toBe(true);
    expect(matchesHotkey('escape', { key: 'Escape' })).toBe(true);
    expect(matchesHotkey('arrowdown', { key: 'ArrowDown' })).toBe(true);
  });

  it('falls back to code for non-ASCII letter keys', () => {
    expect(matchesHotkey('mod+b', { key: 'и', code: 'KeyB', ctrlKey: true }, false)).toBe(true);
    expect(matchesHotkey('mod+b', { key: 'и', code: 'KeyB', metaKey: true }, true)).toBe(true);
    expect(matchesHotkey('mod+b', { key: 'и', ctrlKey: true }, false)).toBe(false);
  });

  it('matches any chord in a list of keys', () => {
    expect(matchesHotkey(['enter', 'space'], { key: 'Enter' })).toBe(true);
    expect(matchesHotkey(['enter', 'space'], { key: ' ' })).toBe(true);
    expect(matchesHotkey(['enter', 'space'], { key: ' ', shiftKey: true })).toBe(false);
    expect(matchesHotkey(['arrowup', 'arrowdown'], { key: 'ArrowUp' })).toBe(true);
    expect(matchesHotkey(['arrowup', 'arrowdown'], { key: 'ArrowLeft' })).toBe(false);
  });
});

describe('the shortcut table', () => {
  const textKeys = [
    'mod+a',
    'mod+c',
    'mod+x',
    'mod+v',
    'mod+y',
    'mod+shift+z',
    'shift+up',
    'shift+down',
    'mod+up',
    'mod+down',
    'home',
    'end',
    'alt+backspace',
    'mod+backspace',
  ];

  it("does not bind the platform's other text editing keys", () => {
    const bound = SHORTCUT_IDS.map((id) => SHORTCUTS[id].keys);
    textKeys.forEach((keys) => expect(bound).not.toContain(keys));
  });

  it('keeps Mod+Shift with the arrows for moving a focused row, off text fields', () => {
    expect(SHORTCUTS.moveRoomUp.field).toBe('never');
    expect(SHORTCUTS.moveRoomDown.field).toBe('never');
    expect(moveStep(press({ key: 'ArrowUp', ctrlKey: true, shiftKey: true }))).toBe(-1);
    expect(moveStep(press({ key: 'ArrowDown', ctrlKey: true, shiftKey: true }))).toBe(1);
    expect(moveStep(press({ key: 'ArrowDown', altKey: true }))).toBeUndefined();
  });

  it('gives every chord its own keys', () => {
    const keys = SHORTCUT_IDS.map((id) => SHORTCUTS[id].keys);
    expect(new Set(keys).size).toBe(keys.length);
  });
});

describe('formatShortcut and ariaShortcut', () => {
  it.each<[ShortcutId, string, string]>([
    ['find', '⌘F', 'Ctrl+F'],
    ['findNext', '⌘G', 'Ctrl+G'],
    ['findPrevious', '⌘⇧G', 'Ctrl+Shift+G'],
    ['members', '⌘⇧M', 'Ctrl+Shift+M'],
    ['settings', '⌘,', 'Ctrl+,'],
    ['help', '⌘/', 'Ctrl+/'],
    ['roomList', '⌘\\', 'Ctrl+\\'],
    ['callView', '⌘⇧L', 'Ctrl+Shift+L'],
    ['nextRoom', '⌥↓', 'Alt+↓'],
    ['previousUnread', '⌥⇧↑', 'Alt+Shift+↑'],
    ['resolveThread', '⌘⇧↵', 'Ctrl+Shift+Enter'],
    ['undoResolve', '⌘Z', 'Ctrl+Z'],
    ['nextThread', '⌘⌥↓', 'Ctrl+Alt+↓'],
    ['openThread', '⌥→', 'Alt+→'],
    ['leaveThread', '⌥←', 'Alt+←'],
    ['focusComposer', 'Esc', 'Esc'],
    ['zoomIn', '⌘+', 'Ctrl++'],
    ['zoomOut', '⌘-', 'Ctrl+-'],
    ['resetZoom', '⌘0', 'Ctrl+0'],
    ['voiceRecord', '⌃⇧Space', 'Ctrl+Shift+Space'],
    ['aiEdit', '⌘⇧E', 'Ctrl+Shift+E'],
  ])('%s is %s on Apple platforms and %s elsewhere', (id, apple, other) => {
    expect(formatShortcut(id, true)).toBe(apple);
    expect(formatShortcut(id, false)).toBe(other);
  });

  it('names keys for aria-keyshortcuts and finds the shortcut again from them', () => {
    expect(ariaShortcut('members', true)).toBe('Meta+Shift+M');
    expect(ariaShortcut('members', false)).toBe('Control+Shift+M');
    expect(ariaShortcut('previousRoom', false)).toBe('Alt+ArrowUp');
    expect(ariaShortcut('leaveThread', false)).toBe('Alt+ArrowLeft');
    expect(ariaShortcut('previousThread', true)).toBe('Meta+Alt+ArrowUp');
    expect(ariaShortcut('voiceRecord', true)).toBe('Control+Shift+Space');
    expect(shortcutOfAria('Control+Shift+Space', false)).toBe('voiceRecord');
    // The palette's own button sets this value itself.
    expect(shortcutOfAria('Control+K', false)).toBe('palette');
    expect(shortcutOfAria('Meta+Shift+M', true)).toBe('members');
    expect(shortcutOfAria('Control+Q', false)).toBeUndefined();
  });
});

describe('findShortcut', () => {
  const composer = (html: string) => {
    document.body.innerHTML = `<div contenteditable="true">${html}</div>`;
    return document.body.firstElementChild as HTMLElement;
  };

  it('acts outside fields', () => {
    expect(findShortcut(press({ key: 'ArrowDown', altKey: true }), context())).toBe('nextRoom');
    expect(findShortcut(press({ key: 'Escape' }), context())).toBe('focusComposer');
  });

  it('leaves keys a widget already used, an input method, and the Computer screen alone', () => {
    const altDown = { key: 'ArrowDown', altKey: true };
    expect(findShortcut(press({ ...altDown, defaultPrevented: true }), context())).toBeUndefined();
    expect(findShortcut(press({ ...altDown, isComposing: true }), context())).toBeUndefined();
    expect(findShortcut(press({ ...altDown, keyCode: 229 }), context())).toBeUndefined();
    expect(findShortcut(press({ key: 'Process', altKey: true }), context())).toBeUndefined();
    expect(findShortcut(press(altDown), context({ composing: true }))).toBeUndefined();
    expect(findShortcut(press(altDown), context({ computer: true }))).toBeUndefined();
  });

  it('acts only for shortcuts with a handler, and never for local ones', () => {
    const altDown = press({ key: 'ArrowDown', altKey: true });
    expect(findShortcut(altDown, context({ registered: () => false }))).toBeUndefined();
    expect(findShortcut(press({ key: 'k', ctrlKey: true }), context())).toBeUndefined();
    expect(
      findShortcut(press({ key: 'ArrowUp', ctrlKey: true, shiftKey: true }), context())
    ).toBeUndefined();
  });

  it('offers undo resolve only when registered and no field holds text', () => {
    expect(SHORTCUTS.undoResolve).toMatchObject({
      keys: 'mod+z',
      labelKey: 'shortcuts.actions.undoResolve',
      group: 'rooms',
      field: 'empty',
    });
    const undo = press({ key: 'z', ctrlKey: true });
    const pending = context({ registered: (id) => id === 'undoResolve' });
    expect(findShortcut(undo, pending)).toBe('undoResolve');
    expect(
      findShortcut(undo, context({ registered: (id) => id === 'resolveThread' }))
    ).toBeUndefined();
    expect(findShortcut({ ...undo, target: composer('') }, pending)).toBe('undoResolve');
    expect(findShortcut({ ...undo, target: composer('<p>draft</p>') }, pending)).toBeUndefined();
    for (const tag of ['input', 'textarea']) {
      const target = document.createElement(tag);
      expect(findShortcut({ ...undo, target }, pending)).toBeUndefined();
    }
  });

  it('lets only the help toggle through while help is open, and nothing over other overlays', () => {
    const help = press({ key: '/', ctrlKey: true });
    const members = press({ key: 'M', ctrlKey: true, shiftKey: true });
    expect(findShortcut(help, context({ overlay: 'help' }))).toBe('help');
    expect(findShortcut(members, context({ overlay: 'help' }))).toBeUndefined();
    expect(findShortcut(help, context({ overlay: 'other' }))).toBeUndefined();
  });

  it('matches the zoom keys of every layout, which only their own listener handles', () => {
    const zoom = (keys: Press) =>
      (['zoomIn', 'zoomOut', 'resetZoom'] as const).find((id) =>
        matchesShortcut(press({ metaKey: true, ...keys }), id, true)
      );
    expect(zoom({ key: '=', code: 'Equal' })).toBe('zoomIn');
    expect(zoom({ key: '+', code: 'Equal', shiftKey: true })).toBe('zoomIn');
    expect(zoom({ key: '+', code: 'NumpadAdd' })).toBe('zoomIn');
    // A German keyboard's own + key.
    expect(zoom({ key: '+', code: 'BracketRight' })).toBe('zoomIn');
    expect(zoom({ key: '-', code: 'Minus' })).toBe('zoomOut');
    expect(zoom({ key: '-', code: 'NumpadSubtract' })).toBe('zoomOut');
    expect(zoom({ key: '0', code: 'Digit0' })).toBe('resetZoom');
    // French AZERTY types à on the 0 key.
    expect(zoom({ key: 'à', code: 'Digit0' })).toBe('resetZoom');
    // The signed-in dispatcher leaves them alone, so a press steps once.
    expect(findShortcut(press({ key: '=', ctrlKey: true }), context())).toBeUndefined();
  });

  it('in a field with text fires only chords that have no text meaning', () => {
    const target = composer('<p>Hello</p>');
    const inField = (keys: Press) => findShortcut(press({ ...keys, target }), context());
    expect(inField({ key: ',', ctrlKey: true })).toBe('settings');
    expect(inField({ key: '/', ctrlKey: true })).toBe('help');
    expect(inField({ key: '\\', ctrlKey: true })).toBe('roomList');
    expect(inField({ key: 'M', ctrlKey: true, shiftKey: true })).toBe('members');
    expect(inField({ key: 'F', ctrlKey: true, shiftKey: true })).toBe('messageSearch');
    expect(inField({ key: 'f', ctrlKey: true })).toBe('find');
    expect(inField({ key: 'g', ctrlKey: true })).toBe('findNext');
    expect(inField({ key: 'G', ctrlKey: true, shiftKey: true })).toBe('findPrevious');
    expect(inField({ key: 'L', ctrlKey: true, shiftKey: true })).toBe('callView');
    expect(inField({ key: 'ArrowDown', ctrlKey: true, altKey: true })).toBe('nextThread');
    expect(inField({ key: 'ArrowUp', ctrlKey: true, altKey: true })).toBe('previousThread');
    // Paragraph moves and selections, Escape, and a slip of the send key stay with the field.
    expect(inField({ key: 'ArrowUp', altKey: true })).toBeUndefined();
    expect(inField({ key: 'ArrowDown', altKey: true, shiftKey: true })).toBeUndefined();
    // Alt and the left or right arrow move by word.
    expect(inField({ key: 'ArrowLeft', altKey: true })).toBeUndefined();
    expect(inField({ key: 'ArrowRight', altKey: true })).toBeUndefined();
    expect(inField({ key: 'Enter', ctrlKey: true, shiftKey: true })).toBeUndefined();
    expect(inField({ key: 'Escape' })).toBeUndefined();
  });

  it('in an empty field also moves between rooms and resolves', () => {
    // An empty line of the editor holds a filler, and the placeholder is no text.
    const target = composer(
      '<p><span data-slate-placeholder="true" contenteditable="false">Message</span><span>\ufeff</span></p>'
    );
    const inField = (keys: Press) => findShortcut(press({ ...keys, target }), context());
    expect(inField({ key: 'ArrowUp', altKey: true })).toBe('previousRoom');
    expect(inField({ key: 'ArrowDown', altKey: true, shiftKey: true })).toBe('nextUnread');
    expect(inField({ key: 'ArrowLeft', altKey: true })).toBe('leaveThread');
    expect(inField({ key: 'ArrowRight', altKey: true })).toBe('openThread');
    expect(inField({ key: 'Enter', ctrlKey: true, shiftKey: true })).toBe('resolveThread');
    expect(inField({ key: 'Escape' })).toBeUndefined();
  });
});

describe('fieldStateOf', () => {
  it('tells text fields with and without text from other targets', () => {
    document.body.innerHTML =
      '<input id="empty" /><input id="full" value="x" /><input id="box" type="checkbox" />' +
      '<textarea id="area"></textarea><button id="button"></button>' +
      '<div contenteditable="true" id="mention"><p><span contenteditable="false">@ann</span></p></div>';
    const byId = (id: string) => document.getElementById(id);
    expect(fieldStateOf(byId('empty'))).toBe('empty');
    expect(fieldStateOf(byId('full'))).toBe('text');
    expect(fieldStateOf(byId('box'))).toBe('none');
    expect(fieldStateOf(byId('area'))).toBe('empty');
    expect(fieldStateOf(byId('button'))).toBe('none');
    // A mention pill is content although it is not editable text.
    expect(fieldStateOf(byId('mention'))).toBe('text');
  });
});
