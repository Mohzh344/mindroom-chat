// @vitest-environment jsdom
import { setImmediate as nextTurn } from 'node:timers/promises';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { createClient, Room } from 'matrix-js-sdk';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createComposerEditor, CustomEditor } from '../editor/Editor';
import { loadRoomStandaloneRoots } from '../event-store/threads/roomStandaloneRoots';
import { startClient } from '../matrix/client/clientSyncPolicy';
import { closeClient } from '../matrix/client/closeClient';
import {
  LAYER_HOST_ATTRIBUTE,
  OWNS_FOCUS_ATTRIBUTE,
  installOverlayFocus,
  layerOf,
  markOverlayDismissed,
  observeLayerHost,
  setOverlayOpener,
  setOverlayOpenerFallback,
} from './overlayFocus';

const flush = async () => {
  // Mutation observers run as microtasks; the manager then waits one timeout.
  await Promise.resolve();
  await vi.advanceTimersByTimeAsync(1);
};

const button = (label: string): HTMLButtonElement => {
  const element = document.createElement('button');
  element.textContent = label;
  return element;
};

/** A portaled menu with two items, like a folds PopOut in `<body>`. */
const menuLayer = (): { layer: HTMLDivElement; first: HTMLButtonElement } => {
  const layer = document.createElement('div');
  const first = button('First item');
  layer.append(first, button('Second item'));
  return { layer, first };
};

const press = (target: Element, key: string, shiftKey = false) =>
  target.dispatchEvent(new KeyboardEvent('keydown', { key, shiftKey, bubbles: true }));

const addFocusableRow = (after: Element): HTMLElement => {
  const row = document.createElement('div');
  row.tabIndex = 0;
  after.after(row);
  return row;
};

describe('overlay focus', () => {
  let uninstall: () => void;
  let trigger: HTMLButtonElement;

  beforeEach(() => {
    vi.useFakeTimers();
    // jsdom lays nothing out; every connected element counts as shown.
    vi.spyOn(HTMLElement.prototype, 'getClientRects').mockImplementation(function rects(
      this: HTMLElement
    ) {
      return (this.isConnected ? [{}] : []) as unknown as DOMRectList;
    });
    document.body.innerHTML = '<div id="root"></div><div id="portalContainer"></div>';
    trigger = button('Options');
    document.getElementById('root')!.append(trigger);
    uninstall = installOverlayFocus(document);
  });

  afterEach(() => {
    uninstall();
    vi.useRealTimers();
    vi.restoreAllMocks();
    document.body.innerHTML = '';
  });

  it('lets an outgoing account, its composer and detached menus be collected', async () => {
    // Vitest forks isolate the flag. It exposes gc in a new context, not on the jsdom global.
    setFlagsFromString('--expose_gc');
    const gc = runInNewContext('gc') as () => void;
    const collect = async (refs: Record<string, WeakRef<object>>) => {
      // WeakRef targets survive the turn in which the refs were created or read.
      await nextTurn();
      gc();
      const retained = Object.entries(refs)
        .filter(([, ref]) => ref.deref() !== undefined)
        .map(([name]) => name);
      expect.soft(retained).toEqual([]);
    };
    const startAccount = async (userId: string) => {
      const mx = createClient({ baseUrl: 'https://matrix.example', userId });
      // Keep the app's real startup hooks, without starting the SDK's network loop.
      mx.startClient = async () => undefined;
      await startClient(mx);
      return mx;
    };
    const closeAccount = async () => {
      const userId = '@me:example.org';
      const mx = await startAccount(userId);
      const room = new Room('!room:example.org', mx, userId);
      mx.store.storeRoom(room);
      await loadRoomStandaloneRoots({
        room,
        sessionId: 'gc',
        signal: new AbortController().signal,
      });
      const editor = createComposerEditor();
      const root = createRoot(document.createElement('div'));
      act(() => root.render(createElement(CustomEditor, { editor })));
      closeClient(mx);
      act(() => root.unmount());
      return { client: new WeakRef(mx), room: new WeakRef(room), editor: new WeakRef(editor) };
    };
    const detachMenu = (interact: (item: HTMLElement) => void) => {
      const { layer, first } = menuLayer();
      document.body.append(layer);
      interact(first);
      layer.remove();
      return new WeakRef(first);
    };
    const account = await closeAccount();
    // Just as in a real switch, startup replaces account-scoped state pointing at the last client.
    const active = await startAccount('@next:example.org');
    try {
      const focused = detachMenu((item) => item.focus());
      const keyboard = detachMenu((item) => press(item, 'Enter'));
      await flush();
      vi.useRealTimers();
      // Leave the manager installed across the switch. A pointer press would clear keyOpen.
      await collect({ ...account, focused, keyboard });
      const pointer = detachMenu((item) =>
        item.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }))
      );
      await collect({ pointer });
    } finally {
      closeClient(active);
    }
  });

  it('finds the portaled layer of a node, and none for the app', () => {
    const { layer, first } = menuLayer();
    document.getElementById('portalContainer')!.append(layer);
    expect(layerOf(document, first)).toBe(layer);
    expect(layerOf(document, trigger)).toBeUndefined();
  });

  it('consumes the explicit dismissal flag before a reused layer closes again', async () => {
    const { layer, first } = menuLayer();
    layer.setAttribute('role', 'dialog');
    const fallback = button('More Options');
    trigger.after(fallback);
    setOverlayOpenerFallback(trigger, () => fallback);
    trigger.focus();
    press(trigger, 'Enter');
    document.body.append(layer);
    await flush();
    expect(document.activeElement).toBe(first);

    markOverlayDismissed(first);
    trigger.remove();
    layer.remove();
    await flush();
    expect(document.activeElement).toBe(fallback);

    document.body.append(layer);
    await flush();
    first.focus();
    layer.remove();
    await flush();
    expect(document.activeElement).toBe(document.body);
  });

  it('moves focus into a menu that Enter opened while focus stayed on its button', async () => {
    trigger.focus();
    press(trigger, 'Enter');
    const { layer, first } = menuLayer();
    document.body.append(layer);
    await flush();
    expect(document.activeElement).toBe(first);
  });

  it.each([
    ['Shift+F10', 'F10', true],
    ['ContextMenu', 'ContextMenu', false],
  ])(
    'moves focus into a row menu opened with %s and returns it on Escape',
    async (_, key, shift) => {
      const row = addFocusableRow(trigger);
      row.focus();
      const { layer, first } = menuLayer();
      layer.setAttribute('role', 'menu');
      press(row, key, shift);
      document.getElementById('portalContainer')!.append(layer);
      await flush();
      expect(document.activeElement).toBe(first);

      press(first, 'Escape');
      layer.remove();
      await flush();
      expect(document.activeElement).toBe(row);
    }
  );

  it.each(['button', 'row'])(
    'leaves focus on a %s when a pointer opened the menu',
    async (kind) => {
      const opener = kind === 'row' ? addFocusableRow(trigger) : trigger;
      opener.focus();
      opener.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 2 }));
      const { layer } = menuLayer();
      document.body.append(layer);
      await flush();
      expect(document.activeElement).toBe(opener);
    }
  );

  it('does not take focus for a tooltip', async () => {
    trigger.focus();
    press(trigger, 'Enter');
    const layer = document.createElement('div');
    layer.innerHTML = '<div role="tooltip"><a href="#x">Link</a></div>';
    document.body.append(layer);
    await flush();
    expect(document.activeElement).toBe(trigger);
  });

  it('leaves a layer that owns its focus alone, dialog or not', async () => {
    trigger.focus();
    press(trigger, 'Enter');
    const layer = document.createElement('div');
    layer.setAttribute(OWNS_FOCUS_ATTRIBUTE, '');
    const dialog = document.createElement('div');
    dialog.setAttribute('role', 'dialog');
    const link = button('Title settings…');
    dialog.append(link);
    layer.append(dialog);
    document.body.append(layer);
    await flush();
    // Not moved into the layer as it opened from Enter.
    expect(document.activeElement).toBe(trigger);

    // Nor kept in it when Tab leaves.
    link.focus();
    link.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }));
    trigger.focus();
    await flush();
    expect(document.activeElement).toBe(trigger);
  });

  it('wraps Shift+Tab to the last control of a dialog that takes the focus', async () => {
    const dialog = document.createElement('div');
    dialog.setAttribute('role', 'dialog');
    const first = button('First');
    const last = button('Last');
    // A scroll region the browser does not focus, though it looks tabbable.
    const region = document.createElement('div');
    region.tabIndex = 0;
    region.focus = () => undefined;
    dialog.append(first, last, region);
    trigger.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    document.body.append(dialog);
    await flush();
    first.focus();
    // Shift+Tab from the first control left the dialog.
    first.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true })
    );
    (document.activeElement as HTMLElement | null)?.blur();
    await flush();
    expect(document.activeElement).toBe(last);
  });

  it('gives focus back to the opener when Escape closes the menu', async () => {
    trigger.focus();
    press(trigger, 'Enter');
    const { layer, first } = menuLayer();
    document.body.append(layer);
    await flush();
    expect(document.activeElement).toBe(first);

    press(first, 'Escape');
    layer.remove();
    await flush();
    expect(document.activeElement).toBe(trigger);
  });

  it('remembers an opener that Tab left for a menu, and returns to it after Enter on an item', async () => {
    trigger.focus();
    const { layer, first } = menuLayer();
    document.body.append(layer);
    await flush();
    first.focus();
    press(first, 'Enter');
    layer.remove();
    await flush();
    expect(document.activeElement).toBe(trigger);
  });

  it('keeps the focus a click gave elsewhere', async () => {
    trigger.focus();
    press(trigger, 'Enter');
    const { layer } = menuLayer();
    document.body.append(layer);
    await flush();
    document.body.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
    layer.remove();
    await flush();
    expect(document.activeElement).toBe(document.body);
  });

  it('does not move focus that the closing layer already handed on', async () => {
    const other = button('Other');
    document.getElementById('root')!.append(other);
    trigger.focus();
    press(trigger, 'Enter');
    const { layer } = menuLayer();
    document.body.append(layer);
    await flush();
    press(document.activeElement!, 'Escape');
    other.focus();
    layer.remove();
    await flush();
    expect(document.activeElement).toBe(other);
  });

  it('falls back to the outer menu item opener when a submenu and its menu close together', async () => {
    trigger.focus();
    press(trigger, 'Enter');
    const outer = menuLayer();
    document.body.append(outer.layer);
    await flush();
    press(outer.first, 'Enter');
    const inner = menuLayer();
    document.body.append(inner.layer);
    await flush();
    expect(document.activeElement).toBe(inner.first);

    press(inner.first, 'Enter');
    outer.layer.remove();
    inner.layer.remove();
    await flush();
    expect(document.activeElement).toBe(trigger);
  });

  it.each([
    ['focus left on <body>', false],
    ['focus already back on the button', true],
  ])(
    'moves focus into a dialog that a menu item opened as its menu closed, with %s',
    async (_case, menuGaveFocusBack) => {
      trigger.focus();
      press(trigger, 'Enter');
      const menu = menuLayer();
      document.body.append(menu.layer);
      await flush();
      expect(document.activeElement).toBe(menu.first);

      // Enter on the item: the menu goes and the dialog comes in one render.
      press(menu.first, 'Enter');
      menu.layer.remove();
      if (menuGaveFocusBack) trigger.focus();
      const dialog = document.createElement('div');
      const close = button('Close');
      dialog.append(close);
      document.body.append(dialog);
      await flush();
      expect(document.activeElement).toBe(close);

      press(close, 'Escape');
      dialog.remove();
      await flush();
      expect(document.activeElement).toBe(trigger);
    }
  );

  it('treats a dialog in a layer host inside the app as one portaled into the body', async () => {
    // A phone's members sheet: a layer below the top bar, in the app's own tree.
    const host = document.createElement('div');
    document.getElementById('root')!.append(host);
    observeLayerHost(host);
    expect(host.hasAttribute(LAYER_HOST_ATTRIBUTE)).toBe(true);

    // Tapped open from a menu entry; the menu goes as the dialog comes.
    trigger.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    const menu = menuLayer();
    document.body.append(menu.layer);
    await flush();
    menu.first.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    menu.layer.remove();
    const layer = document.createElement('div');
    const dialog = document.createElement('div');
    dialog.setAttribute('role', 'dialog');
    const close = button('Close');
    dialog.append(close);
    layer.append(dialog);
    host.append(layer);
    await flush();
    expect(layerOf(document, close)).toBe(layer);
    expect(document.activeElement).toBe(close);

    layer.remove();
    await flush();
    expect(document.activeElement).toBe(trigger);
  });

  it('never takes a control of a popover for the opener of the dialog it opened from', async () => {
    // A dialog whose opener is gone, with a "+ tag" button that opens a picker popover.
    const dialog = document.createElement('div');
    dialog.tabIndex = -1;
    const addTag = button('Add tag');
    dialog.append(addTag);
    document.body.append(dialog);
    addTag.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
    addTag.focus();
    const picker = document.createElement('div');
    const field = document.createElement('input');
    picker.append(field);
    document.body.append(picker);
    await flush();
    field.focus();

    // Enter adds the tag: the button turns disabled while it saves, and the dialog's focus trap
    // takes focus back from the closing picker.
    press(field, 'Enter');
    addTag.disabled = true;
    dialog.focus();
    dialog.blur();
    picker.remove();
    await flush();

    expect(document.activeElement).toBe(document.body);
    dialog.remove();
    await flush();
    expect(document.activeElement).toBe(document.body);
  });

  describe('dialogs', () => {
    /** A portaled dialog with a close button and a field, like the small prompts. */
    const dialogLayer = (role: 'dialog' | 'alertdialog', modal = true) => {
      const layer = document.createElement('div');
      const dialog = document.createElement('div');
      dialog.setAttribute('role', role);
      if (modal) dialog.setAttribute('aria-modal', 'true');
      const close = button('Close');
      const field = document.createElement('input');
      dialog.append(close, field);
      layer.append(dialog);
      return { layer, dialog, close, field };
    };

    // Safari does not focus a button it clicks, so focus stays on <body>.
    const click = (target: Element) => {
      target.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
      target.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    };

    it('takes focus on its first control when a click opened it, and gives it back on close', async () => {
      click(trigger);
      const { layer, close } = dialogLayer('dialog');
      document.body.append(layer);
      await flush();
      expect(document.activeElement).toBe(close);

      // Closed with the pointer: its Close button is gone, focus fell to <body>.
      click(close);
      layer.remove();
      await flush();
      expect(document.activeElement).toBe(trigger);
    });

    it.each(['pointer', 'keyboard'])(
      'restores focus after a %s-opened dialog loads past the press window',
      async (input) => {
        const fallback = document.createElement('div');
        fallback.tabIndex = -1;
        trigger.before(fallback);
        fallback.append(trigger);
        if (input === 'pointer') {
          click(trigger);
          expect(document.activeElement).toBe(document.body);
        } else {
          trigger.focus();
          press(trigger, 'Enter');
        }
        setOverlayOpenerFallback(trigger, () => fallback);
        await vi.advanceTimersByTimeAsync(2_000);
        const { layer, dialog, close } = dialogLayer('dialog');
        document.body.append(layer);
        setOverlayOpener(dialog, trigger);
        await flush();
        expect(document.activeElement).toBe(close);

        if (input === 'pointer') {
          // Resolving removes the trigger. Only an explicit close can use its fallback.
          click(close);
          trigger.remove();
        } else {
          press(close, 'Escape');
        }
        markOverlayDismissed(close);
        layer.remove();
        await flush();
        expect(document.activeElement).toBe(input === 'pointer' ? fallback : trigger);
      }
    );

    it('focuses an alert dialog itself, so its question is read and Enter confirms nothing', async () => {
      click(trigger);
      const { layer, dialog } = dialogLayer('alertdialog');
      document.body.append(layer);
      await flush();
      expect(document.activeElement).toBe(dialog);
      expect(dialog.tabIndex).toBe(-1);
    });

    it('focuses the dialog itself when its first control is a text field', async () => {
      click(trigger);
      const { layer, dialog, close } = dialogLayer('dialog');
      close.remove();
      document.body.append(layer);
      await flush();
      expect(document.activeElement).toBe(dialog);
    });

    it('leaves focus alone for a dialog nobody opened, unless it is modal', async () => {
      const field = document.createElement('input');
      document.getElementById('root')!.append(field);
      field.focus();
      const popover = dialogLayer('alertdialog', false);
      document.body.append(popover.layer);
      await flush();
      expect(document.activeElement).toBe(field);

      const modal = dialogLayer('dialog');
      document.body.append(modal.layer);
      await flush();
      expect(document.activeElement).toBe(modal.close);
    });

    it('gives focus to the menu button after a dialog that a menu item opened as its menu closed', async () => {
      click(trigger);
      const menu = menuLayer();
      document.body.append(menu.layer);
      await flush();

      // The item opens the dialog and closes the menu in one render.
      click(menu.first);
      menu.layer.remove();
      const { layer, close } = dialogLayer('dialog');
      document.body.append(layer);
      await flush();
      expect(document.activeElement).toBe(close);

      press(close, 'Escape');
      layer.remove();
      await flush();
      expect(document.activeElement).toBe(trigger);
    });

    it.each([
      ['Tab', false],
      ['Shift+Tab', true],
    ] as const)('wraps focus around when %s would leave the dialog', async (_key, shiftKey) => {
      click(trigger);
      const opened = dialogLayer('dialog');
      document.body.append(opened.layer);
      await flush();
      const from = shiftKey ? opened.close : opened.field;
      from.focus();
      // Safari's Option+Tab past a focus scope: focus leaves the page.
      from.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', shiftKey, bubbles: true }));
      from.blur();
      await flush();
      expect(document.activeElement).toBe(shiftKey ? opened.field : opened.close);
    });
  });
});
