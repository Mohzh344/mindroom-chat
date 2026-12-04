import { createElement, PureComponent, type RefObject, useLayoutEffect, useRef } from 'react';
import { type CompactCardAction, isKeyboardFocus, navigationIn } from './compactCardKeys';

type FocusedCard = { element: Element; id: string; index: number; action?: CompactCardAction };
type FocusRecoveryOptions = {
  viewRef: RefObject<HTMLElement | null>;
  ids: readonly string[];
  idOf?: (card: HTMLElement) => string | undefined;
};
type SnapshotProps = FocusRecoveryOptions & { snapshotRef: RefObject<FocusedCard | null> };

const controlMatcher = (element: Element): CompactCardAction | undefined => {
  if (element.tagName !== 'BUTTON') return undefined;
  const attr = element.getAttributeNames().find((name) => name.startsWith('data-compact-thread-'));
  if (attr) return (button) => button.hasAttribute(attr);
  const label = element.getAttribute('aria-label');
  return label ? (button) => button.getAttribute('aria-label') === label : undefined;
};

/** Snapshot before DOM mutations, not during render or after cards have unmounted. */
class CompactFocusSnapshot extends PureComponent<SnapshotProps> {
  override getSnapshotBeforeUpdate({ ids, idOf }: SnapshotProps): FocusedCard | null {
    const view = this.props.viewRef.current;
    if (!view || typeof document === 'undefined') return null;
    const element = view.ownerDocument.activeElement;
    if (!element || !view.contains(element) || !isKeyboardFocus(element)) return null;
    const card =
      element.closest<HTMLElement>('[data-thread-root-id]') ??
      element.closest('[data-scroll-anchor]')?.querySelector<HTMLElement>('[data-thread-root-id]');
    if (!card) return null;
    const id = idOf?.(card) ?? card.dataset.threadRootId;
    const index = id ? ids.indexOf(id) : -1;
    return id && index >= 0
      ? { element, id, index, action: element === card ? undefined : controlMatcher(element) }
      : null;
  }

  override componentDidUpdate(_prev: SnapshotProps, _state: unknown, snapshot: FocusedCard | null) {
    this.props.snapshotRef.current = snapshot;
  }

  override render() {
    return null;
  }
}

/** Recover focus on logical order changes, not when scrolling only unmounts an off-window card. */
export function useCompactFocusRecovery({ viewRef, ids, idOf }: FocusRecoveryOptions) {
  const snapshotRef = useRef<FocusedCard | null>(null);
  // Run after the caller registers navigation for the new order.
  useLayoutEffect(() => {
    const before = snapshotRef.current;
    snapshotRef.current = null;
    const view = viewRef.current;
    if (!before || !view || view.contains(before.element)) return;
    const { activeElement, body } = view.ownerDocument;
    if (activeElement && activeElement !== body) return;
    const nav = navigationIn(view);
    if (ids.includes(before.id)) nav?.focus(before.id, before.action);
    else if (ids.length) nav?.focus(ids[Math.min(before.index, ids.length - 1)]);
    else view.focus({ preventScroll: true });
  }, [ids, idOf, viewRef]);
  return createElement(CompactFocusSnapshot, { viewRef, ids, idOf, snapshotRef });
}
