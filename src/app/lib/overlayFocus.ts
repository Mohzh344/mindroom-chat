/**
 * Keyboard focus for the layers React portals into `<body>` or `#portalContainer`: menus,
 * popovers and dialogs.
 *
 * - Many menus open with `initialFocus: false`, so a mouse click does not ring their first item.
 *   When Enter, Space, Shift+F10 or ContextMenu opens a layer and focus stays on its opener,
 *   focus moves to the layer's first control.
 * - A dialog or alert dialog takes focus as it opens, however it was opened, so a screen reader
 *   announces it and Tab starts inside it: an alert dialog on itself (its name and question are
 *   read, and Enter confirms nothing by accident), any other dialog on its first control. When that
 *   control is a text field, the dialog takes focus itself instead: no on-screen keyboard covers
 *   it, and a key such as Settings' `/` still finds no text field focused. A dialog that wants its
 *   field focused (Invite, Join a Room) focuses it itself.
 * - Tab never leaves an open dialog: when it would (Safari's Option+Tab, which some focus scopes let
 *   through, or plain Tab skipping the buttons with Safari's default setting), focus wraps around to
 *   the dialog's other end.
 * - A layer that closes after a key press (Escape, or Enter on one of its items) would leave focus
 *   on `<body>`; focus goes back to the control it came from. A dialog gives focus back however it
 *   closed. After a pointer press on a menu nothing moves, so a click elsewhere keeps its own focus.
 * - A layer marked `data-owns-focus` (`OWNS_FOCUS_ATTRIBUTE`) moves focus itself, as the thread
 *   title marker's card does (Tab reaches it from the marker, Escape gives focus back): it is
 *   never focused, kept or wrapped by this module as it opens; focus still returns to its opener
 *   when it closes leaving focus on the body.
 */

const PORTAL_CONTAINER_ID = 'portalContainer';
const APP_ROOT_ID = 'root';
/** How long a new layer still counts as opened by a keyboard shortcut. */
const KEY_OPEN_WINDOW_MS = 400;
/** How long after a press a new dialog still counts as opened by it, and its control as opener. */
const DIALOG_OPEN_WINDOW_MS = 1000;

const TABBABLE_SELECTOR = [
  'button:not([disabled])',
  'a[href]',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[contenteditable="true"]',
  '[tabindex]:not([tabindex="-1"])',
].join(', ');

/** Layers that only announce or describe; they never take focus. */
const PASSIVE_ROLES = new Set(['tooltip', 'status', 'alert', 'log', 'presentation', 'none']);

/** Controls whose Enter or Space can open a layer. */
const OPENER_SELECTOR = 'button, [role="button"], [role="menuitem"], [role="tab"], a[href]';

const DIALOG_SELECTOR = '[role="dialog"], [role="alertdialog"]';

/** Fields that bring up an on-screen keyboard when they take focus. */
const isTextEntry = (element: HTMLElement): boolean =>
  element.matches('textarea, [contenteditable="true"]') ||
  (element.matches('input') &&
    !['checkbox', 'radio', 'button', 'submit', 'reset', 'range', 'color', 'file'].includes(
      element.type
    ));

type Doc = Document & { defaultView: (Window & typeof globalThis) | null };

/**
 * Marks an element in the app's own tree whose children are layers as those in `<body>` are (a
 * phone's members sheet, below the top bar); `observeLayerHost` sets it.
 */
export const LAYER_HOST_ATTRIBUTE = 'data-layer-host';

/** Marks a layer that moves focus itself, which this module then leaves alone. */
export const OWNS_FOCUS_ATTRIBUTE = 'data-owns-focus';

/**
 * Tab in a card that lives in the body goes on from the control that opened it: focus moves to
 * `opener`, where a plain Tab then runs, while Shift+Tab stops there, the control before the card.
 */
export const tabFromCardToOpener = (
  evt: { key: string; shiftKey: boolean; preventDefault: () => void },
  opener: HTMLElement | null
): void => {
  if (evt.key !== 'Tab') return;
  if (evt.shiftKey) evt.preventDefault();
  opener?.focus();
};

const isLayerParent = (doc: Document, parent: Element | null): boolean =>
  !!parent &&
  (parent === doc.body ||
    parent.id === PORTAL_CONTAINER_ID ||
    parent.hasAttribute(LAYER_HOST_ATTRIBUTE));

/** The installed managers' observers, which a layer host joins while it is there. */
const observers = new Set<MutationObserver>();

/** Makes `host` a layer host, watched for layers coming and going. */
export const observeLayerHost = (host: Element): void => {
  host.setAttribute(LAYER_HOST_ATTRIBUTE, '');
  observers.forEach((observer) => observer.observe(host, { childList: true }));
};

/** The portaled layer that holds `node`, or undefined for the app itself. */
export const layerOf = (doc: Document, node: Node | null | undefined): Element | undefined => {
  let element: Element | null =
    node instanceof doc.defaultView!.Element ? node : (node?.parentElement ?? null);
  while (element && element.parentElement && !isLayerParent(doc, element.parentElement)) {
    element = element.parentElement;
  }
  if (!element || !isLayerParent(doc, element.parentElement)) return undefined;
  if (element.id === APP_ROOT_ID || element.id === PORTAL_CONTAINER_ID) return undefined;
  return element;
};

const explicitOpeners = new WeakMap<Element, HTMLElement>();
const openerFallbacks = new WeakMap<HTMLElement, () => HTMLElement | false>();
const dismissedLayers = new WeakSet<Element>();

/** Links a mounting layer to its trigger, even if a lazy import outlasted the opening press. */
export const setOverlayOpener = (from: HTMLElement, opener: HTMLElement): void => {
  const layer = layerOf(from.ownerDocument, from);
  if (layer) explicitOpeners.set(layer, opener);
};

/** A control that can disappear while its overlay is open may name a fallback. */
export const setOverlayOpenerFallback = (
  opener: HTMLElement,
  fallback: () => HTMLElement | false
): void => {
  openerFallbacks.set(opener, fallback);
};

/** Opt into the fallback on an explicit dismissal, not on a navigation. */
export const markOverlayDismissed = (from: HTMLElement | null, dismissed = true): void => {
  if (!from) return;
  const layer = layerOf(from.ownerDocument, from);
  if (!layer) return;
  if (dismissed) dismissedLayers.add(layer);
  else dismissedLayers.delete(layer);
};

const isPassiveLayer = (layer: Element): boolean =>
  layer.getAttribute('aria-hidden') === 'true' ||
  PASSIVE_ROLES.has(layer.getAttribute('role') ?? '') ||
  layer.hasAttribute('aria-live') ||
  layer.hasAttribute(OWNS_FOCUS_ATTRIBUTE) ||
  ['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE'].includes(layer.tagName) ||
  !(layer instanceof (layer.ownerDocument.defaultView?.HTMLElement ?? HTMLElement)) ||
  // A hover or focus tooltip, which pops out like a menu but holds no controls of its own.
  (!!layer.querySelector('[role="tooltip"]') &&
    !layer.querySelector('[role="dialog"], [role="menu"], [role="listbox"]'));

const isShown = (element: HTMLElement): boolean =>
  element.isConnected &&
  element.getClientRects().length > 0 &&
  !element.closest('[inert], [aria-hidden="true"]');

/** The first control of `layer` that Tab would reach. */
export const firstTabbable = (layer: Element): HTMLElement | undefined =>
  Array.from(layer.querySelectorAll<HTMLElement>(TABBABLE_SELECTOR)).find(isShown);

const canTakeFocus = (element: HTMLElement): boolean =>
  isShown(element) && !(element as HTMLButtonElement).disabled;

/** The controls in `element` that Tab reaches, in order. */
export const tabbablesOf = (element: Element): HTMLElement[] =>
  Array.from(element.querySelectorAll<HTMLElement>(TABBABLE_SELECTOR)).filter(canTakeFocus);

/** The dialog a layer is or holds. */
const dialogOf = (layer: Element): HTMLElement | undefined => {
  const dialog = layer.matches(DIALOG_SELECTOR) ? layer : layer.querySelector(DIALOG_SELECTOR);
  return dialog instanceof (layer.ownerDocument.defaultView?.HTMLElement ?? HTMLElement)
    ? dialog
    : undefined;
};

/** Where a dialog's focus starts; see the module comment. */
const dialogFocusTarget = (dialog: HTMLElement): HTMLElement => {
  if (dialog.getAttribute('role') === 'alertdialog') return dialog;
  const first = firstTabbable(dialog);
  if (!first || isTextEntry(first)) return dialog;
  return first;
};

/** A press that may open a layer: the control it was on and the layer that held that control. */
type Press = {
  opener: WeakRef<HTMLElement>;
  openerLayer: WeakRef<Element> | undefined;
  at: number;
};

/** Starts the behavior on `doc`; returns a function that stops it. */
export const installOverlayFocus = (doc: Document = document): (() => void) => {
  const win = (doc as Doc).defaultView;
  if (!win || !doc.body) return () => undefined;

  const openers = new WeakMap<Element, HTMLElement>();
  /** The layer that holds a layer's opener, for a menu opened from another menu. */
  const parents = new WeakMap<Element, Element>();
  let lastInput: 'keyboard' | 'pointer' | undefined;
  let lastFocused: WeakRef<HTMLElement> | undefined;
  /** The control a keyboard shortcut was pressed on, and the layer that held it. */
  let keyOpen: Press | undefined;
  /** The control the last pointer press was on, which Safari does not focus. */
  let pointerPress: Press | undefined;
  /** Layers that held a dialog when they opened; they give focus back however they close. */
  const dialogLayers = new WeakSet<Element>();

  /** Whether `layer` is `ancestor`, or was opened from it directly or through other layers. */
  const openedFrom = (layer: Element, ancestor: Element): boolean => {
    for (let current: Element | undefined = layer; current; current = parents.get(current)) {
      if (current === ancestor) return true;
    }
    return false;
  };

  /**
   * Records the control that opened `layer`. The layer that held it is given when the control may
   * be gone already, as a menu item is once its menu closes.
   */
  const remember = (
    layer: Element,
    opener: HTMLElement | undefined,
    openerLayer = layerOf(doc, opener)
  ) => {
    // An explicit opener wins over any guess from a focus event during mounting.
    if (!opener || (openers.has(layer) && explicitOpeners.get(layer) !== opener)) return;
    // Focus can come back to a dialog from a popover it opened (a picker that closes): that
    // control is no opener of the dialog, and taking it for one would make the two layers each
    // other's parent, a loop for the walk back to an opener.
    if (openerLayer && openedFrom(openerLayer, layer)) return;
    openers.set(layer, opener);
    if (openerLayer) parents.set(layer, openerLayer);
    else parents.delete(layer);
  };

  const onFocusIn = (event: FocusEvent) => {
    const target = event.target as HTMLElement | null;
    const layer = layerOf(doc, target);
    if (layer) {
      const from = event.relatedTarget instanceof win.HTMLElement ? event.relatedTarget : undefined;
      const previous = lastFocused?.deref();
      remember(layer, from ?? (previous?.isConnected ? previous : undefined));
    }
    if (target instanceof win.HTMLElement) lastFocused = new WeakRef(target);
  };

  const pressOn = (opener: Element | null | undefined): Press | undefined => {
    if (!(opener instanceof win.HTMLElement)) return undefined;
    const layer = layerOf(doc, opener);
    return {
      opener: new WeakRef(opener),
      openerLayer: layer ? new WeakRef(layer) : undefined,
      at: win.performance.now(),
    };
  };

  /** After Tab has moved focus out of the dialog it was in, puts it back at the other end. */
  const keepTabInDialog = (event: KeyboardEvent) => {
    const from = layerOf(doc, event.target as Node | null);
    if (!from || !dialogLayers.has(from)) return;
    win.setTimeout(() => {
      const active = doc.activeElement;
      const to = layerOf(doc, active);
      if (!from.isConnected || (to && openedFrom(to, from))) return;
      const dialog = dialogOf(from);
      const tabbables = dialog ? tabbablesOf(dialog) : [];
      // From the end Tab went past, the first control that takes the focus: a browser may refuse
      // one that looks tabbable (WebKit, a scroll region).
      const fromEdge = event.shiftKey ? tabbables.reverse() : tabbables;
      const landed = fromEdge.some((control) => {
        control.focus({ preventScroll: true });
        return doc.activeElement === control;
      });
      if (!landed) dialog?.focus({ preventScroll: true });
    }, 0);
  };

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === 'Tab') keepTabInDialog(event);
    lastInput = 'keyboard';
    const unmodified = !event.altKey && !event.ctrlKey && !event.metaKey;
    const contextMenuKey =
      unmodified && (event.shiftKey ? event.key === 'F10' : event.key === 'ContextMenu');
    const activationKey =
      unmodified && !event.shiftKey && (event.key === 'Enter' || event.key === ' ');
    const target = event.target as Element | null;
    let opener: Element | null | undefined;
    if (activationKey || contextMenuKey) {
      opener = target?.closest?.(OPENER_SELECTOR);
      if (!opener && contextMenuKey && target instanceof win.HTMLElement && canTakeFocus(target)) {
        opener = target;
      }
    }
    keyOpen = pressOn(opener);
    pointerPress = undefined;
  };

  const onPointerDown = (event: Event) => {
    lastInput = 'pointer';
    keyOpen = undefined;
    const target = event.target as Element | null;
    pointerPress = pressOn(target?.closest?.(OPENER_SELECTOR));
  };

  /** The press that opened a layer appearing now, if one was that recent. */
  const recentPress = () => {
    const press = keyOpen ?? pointerPress;
    if (!press || win.performance.now() - press.at > DIALOG_OPEN_WINDOW_MS) return undefined;
    return { opener: press.opener.deref(), openerLayer: press.openerLayer?.deref() };
  };

  /** The layer's opener, or the opener of the layer that held it when that one is gone too. */
  const reachableOpener = (layer: Element): HTMLElement | undefined => {
    let current: Element | undefined = layer;
    while (current) {
      const opener = openers.get(current);
      if (opener && canTakeFocus(opener)) return opener;
      current = parents.get(current);
    }
    return undefined;
  };

  const focusLayerOpenedByKey = (layer: Element) => {
    const open = keyOpen;
    if (!open || win.performance.now() - open.at > KEY_OPEN_WINDOW_MS) return;
    const opener = open.opener.deref();
    const openerLayer = open.openerLayer?.deref();
    // A focus trap that moves focus itself does so in a timeout of its own, which runs first.
    win.setTimeout(() => {
      if (!layer.isConnected) return;
      // A menu item that opened this layer and closed its menu (Settings in the account menu)
      // took the menu with it: focus is then on <body>, or back on the menu's own opener.
      const fromClosedMenu =
        !opener?.isConnected &&
        !!openerLayer &&
        !openerLayer.isConnected &&
        (doc.activeElement === doc.body || doc.activeElement === openers.get(openerLayer));
      if (doc.activeElement !== opener && !fromClosedMenu) return;
      const first = firstTabbable(layer);
      if (!first) return;
      remember(layer, fromClosedMenu && openerLayer ? reachableOpener(openerLayer) : opener);
      first.focus({ preventScroll: true });
    }, 0);
  };

  /**
   * Moves focus into a dialog that opened from a press, or that is modal, unless its focus trap
   * already did. A dialog that turns up unasked, such as an incoming call, leaves focus where the
   * person is typing.
   */
  const focusDialog = (layer: Element, dialog: HTMLElement, wasOpened: boolean) => {
    if (!wasOpened && dialog.getAttribute('aria-modal') !== 'true') return;
    // A focus trap that moves focus itself does so in a timeout of its own, which runs first.
    win.setTimeout(() => {
      if (!layer.isConnected || layer.contains(doc.activeElement)) return;
      const target = dialogFocusTarget(dialog);
      if (target === dialog && !dialog.hasAttribute('tabindex')) dialog.tabIndex = -1;
      target.focus({ preventScroll: true });
    }, 0);
  };

  const onLayerAdded = (layer: Element) => {
    if (isPassiveLayer(layer)) return;
    const explicit = explicitOpeners.get(layer);
    const press = explicit ? undefined : recentPress();
    remember(layer, explicit ?? press?.opener, press?.openerLayer);
    const dialog = dialogOf(layer);
    if (dialog) {
      dialogLayers.add(layer);
      focusDialog(layer, dialog, !!(explicit || press));
    } else {
      focusLayerOpenedByKey(layer);
    }
  };

  const returnFocusFrom = (layer: Element) => {
    const dismissed = dismissedLayers.delete(layer);
    const opener = openers.get(layer);
    if (!opener) return;
    // Focus traps give focus back in a timeout of their own; run after them.
    win.setTimeout(() => {
      if (lastInput !== 'keyboard' && !dialogLayers.has(layer)) return;
      const active = doc.activeElement;
      if (active && active !== doc.body && active.isConnected) return;
      const fallback = dismissed && openerFallbacks.get(opener)?.();
      const target =
        reachableOpener(layer) ?? (fallback && canTakeFocus(fallback) ? fallback : undefined);
      target?.focus({ preventScroll: true });
    }, 0);
  };

  const onMutations = (records: MutationRecord[]) => {
    records.forEach((record) => {
      record.addedNodes.forEach((node) => {
        if (node instanceof win.Element && layerOf(doc, node) === node) onLayerAdded(node);
      });
      record.removedNodes.forEach((node) => {
        if (node instanceof win.Element) returnFocusFrom(node);
      });
    });
  };

  const observer = new win.MutationObserver(onMutations);
  observers.add(observer);
  observer.observe(doc.body, { childList: true });
  const portalContainer = doc.getElementById(PORTAL_CONTAINER_ID);
  if (portalContainer) observer.observe(portalContainer, { childList: true });

  doc.addEventListener('focusin', onFocusIn, true);
  doc.addEventListener('keydown', onKeyDown, true);
  doc.addEventListener('pointerdown', onPointerDown, true);
  doc.addEventListener('mousedown', onPointerDown, true);

  return () => {
    observers.delete(observer);
    observer.disconnect();
    doc.removeEventListener('focusin', onFocusIn, true);
    doc.removeEventListener('keydown', onKeyDown, true);
    doc.removeEventListener('pointerdown', onPointerDown, true);
    doc.removeEventListener('mousedown', onPointerDown, true);
  };
};
