import { useEffect, useRef, useState, type RefObject } from 'react';
import type { Room } from 'matrix-js-sdk';
import type { RectCords } from 'folds';
import { isConfirmedMatrixEventId } from '../../event-store/threads/threadRouteUtils';
import { useLatestRef } from '../../lib/hooks/useLatestRef';
import { usePluginClientConfig } from '../../plugins/pluginConfig';
import { registeredPlugins, type RegisteredPlugin } from '../../plugins/registry';
import {
  hasThreadDetails,
  shownThreadDetails,
  type ShownThreadDetail,
} from '../../plugins/threadDetails';
import { PopOut } from '../../ui/directional';
import { Menu } from '../../ui/glass/GlassPrimitives';
import { ThreadDetailsList } from '../ThreadDetailsList';
import * as css from './ThreadCardDetails.css';

export const THREAD_CARD_DETAILS_DELAY_MS = 500;
export const HOVER_POINTER_QUERY = '(hover: hover) and (pointer: fine)';

type OpenDetails = {
  room: Room;
  threadId: string;
  details: ShownThreadDetail[];
  anchor: RectCords;
  position: 'Top' | 'Bottom';
};

/** A passive preview after a fine pointer rests on a confirmed Compact card. */
export function ThreadCardDetails({
  room,
  resolveRoom,
  scopeKey = room?.roomId,
  disabled,
  listRef,
  menuOpen,
  plugins = registeredPlugins,
}: {
  room?: Room;
  resolveRoom?: (roomId: string) => Room | undefined;
  scopeKey?: string;
  disabled?: boolean;
  listRef: RefObject<HTMLElement | null>;
  menuOpen: boolean;
  plugins?: readonly RegisteredPlugin[];
}) {
  const config = usePluginClientConfig();
  const latest = useLatestRef({ room, resolveRoom, plugins, config, menuOpen });
  // Without a detail to show, the list gets no listener or observer.
  const contributes = !disabled && hasThreadDetails(plugins, config);
  const resetRef = useRef<() => void>(undefined);
  const closeRef = useRef<() => void>(undefined);
  const [open, setOpen] = useState<OpenDetails>();
  const surfaceRef = useRef<HTMLDivElement>(null);
  const openThreadId = open?.threadId;

  useEffect(() => {
    const surface = surfaceRef.current;
    if (!surface || typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(() => {
      // Folds repositions when its anchor changes; lazy details can resize without a window resize.
      setOpen((current) => (current ? { ...current, anchor: { ...current.anchor } } : current));
    });
    observer.observe(surface);
    return () => observer.disconnect();
  }, [openThreadId]);

  useEffect(() => {
    const list = listRef.current;
    const doc = list?.ownerDocument;
    const win = doc?.defaultView;
    if (!contributes || !list || !doc || !win) return undefined;
    const hoverPointer = globalThis.matchMedia?.(HOVER_POINTER_QUERY);
    if (!hoverPointer) return undefined;
    let card: Element | undefined;
    let point = { x: 0, y: 0 };
    let timer: ReturnType<typeof setTimeout> | undefined;
    let attached = false;

    const close = () => {
      clearTimeout(timer);
      timer = undefined;
      setOpen(undefined);
    };
    const reset = () => {
      close();
      card = undefined;
    };
    resetRef.current = reset;
    closeRef.current = close;
    // A badge that opens its own hover card counts as off every card, so leaving it enters the card.
    const cardAt = (target: EventTarget | null | undefined) => {
      if (!(target instanceof Element) || target.closest('[data-own-hover-card]')) return undefined;
      const found = target.closest('[data-scroll-anchor]');
      return found && list.contains(found) ? found : undefined;
    };
    const underPointer = (target: Element) => {
      if (!target.isConnected) return false;
      // Without a hit test (some test documents), a connected card counts as still hovered.
      if (typeof doc.elementFromPoint !== 'function') return true;
      return cardAt(doc.elementFromPoint(point.x, point.y)) === target;
    };
    const dismiss = (event: Event) => {
      close();
      if ((event as Partial<PointerEvent>).pointerType === 'touch') return;
      card = cardAt(event.target);
    };
    const move = (event: PointerEvent) => {
      if (event.pointerType === 'touch' || !hoverPointer.matches) return;
      point = { x: event.clientX, y: event.clientY };
      const next = cardAt(event.target);
      // A dismissal or empty result keeps this card, so only leaving it arms another wait.
      if (next === card) return;
      reset();
      card = next;
      const threadId = card?.getAttribute('data-scroll-anchor');
      if (!threadId || !isConfirmedMatrixEventId(threadId)) return;
      timer = setTimeout(() => {
        timer = undefined;
        const current = latest.current;
        if (current.menuOpen || !card || !underPointer(card)) return;
        const roomId = card.getAttribute('data-room-id');
        const targetRoom = current.room ?? (roomId ? current.resolveRoom?.(roomId) : undefined);
        if (!targetRoom) return;
        const details = shownThreadDetails(current.plugins, current.config, targetRoom, threadId);
        if (details.length === 0) return;
        setOpen({
          room: targetRoom,
          threadId,
          details,
          anchor: { ...point, width: 0, height: 0 },
          position: point.y > win.innerHeight / 2 ? 'Top' : 'Bottom',
        });
      }, THREAD_CARD_DETAILS_DELAY_MS);
    };
    const scroll = () => {
      // Compact list motion and scroll anchoring can scroll without changing the hovered card.
      if (card && cardAt(doc.elementFromPoint?.(point.x, point.y)) === card) return;
      close();
    };

    let mutations: MutationObserver | undefined;
    const attach = () => {
      if (attached) return;
      attached = true;
      // A card can leave or move without a scroll, such as a thread resolved on another device.
      mutations = new win.MutationObserver(() => {
        if (card && !underPointer(card)) reset();
      });
      mutations.observe(list, { childList: true, subtree: true });
      list.addEventListener('pointermove', move);
      list.addEventListener('pointerleave', reset);
      list.addEventListener('pointerdown', dismiss, true);
      list.addEventListener('click', dismiss, true);
      list.addEventListener('wheel', close, { passive: true });
      win.addEventListener('scroll', scroll, { capture: true, passive: true });
    };
    const detach = () => {
      if (!attached) return;
      attached = false;
      reset();
      mutations?.disconnect();
      mutations = undefined;
      list.removeEventListener('pointermove', move);
      list.removeEventListener('pointerleave', reset);
      list.removeEventListener('pointerdown', dismiss, true);
      list.removeEventListener('click', dismiss, true);
      list.removeEventListener('wheel', close);
      win.removeEventListener('scroll', scroll, true);
    };
    const onPointerMediaChange = () => {
      if (hoverPointer.matches) attach();
      else detach();
    };
    if (hoverPointer.matches) attach();
    hoverPointer.addEventListener?.('change', onPointerMediaChange);
    return () => {
      hoverPointer.removeEventListener?.('change', onPointerMediaChange);
      detach();
      resetRef.current = undefined;
      closeRef.current = undefined;
    };
  }, [listRef, latest, contributes]);

  useEffect(() => resetRef.current?.(), [scopeKey]);
  useEffect(() => {
    if (menuOpen) closeRef.current?.();
  }, [menuOpen]);

  if (!open) return null;
  return (
    <PopOut
      anchor={open.anchor}
      position={open.position}
      align="Start"
      offset={16}
      data-thread-card-details=""
      aria-hidden="true"
      style={{ pointerEvents: 'none' }}
      content={
        <Menu ref={surfaceRef} role="none" className={css.HoverCard}>
          <ThreadDetailsList room={open.room} threadId={open.threadId} details={open.details} />
        </Menu>
      }
    />
  );
}
