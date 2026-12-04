import { useLayoutEffect, useMemo, useState } from 'react';
import {
  compactCardNavigation,
  findCompactCard,
  focusCompactCardAt,
  type CompactCardFocusTarget,
} from './compactCardKeys';
import type { CompactBlockGroup } from './compactBlockGroups';
import { rowIdToCardId } from './useCompactBodyCards';
import { useCompactBlocks } from './useCompactBlocks';

type VirtualListOptions = Omit<Parameters<typeof useCompactBlocks>[0], 'groups'> & {
  keyScope?: string;
};

export function useVirtualCompactList(
  groupDescriptors: readonly CompactBlockGroup[],
  { keyScope, ...options }: VirtualListOptions
) {
  const { scrollRef, contentRef, memory, roomId, target, getRowId } = options;
  const groups = useMemo(
    () => Object.fromEntries(groupDescriptors.map(({ key, rootIds }) => [key, rootIds])),
    [groupDescriptors]
  );
  const scope = keyScope ?? roomId;
  const ids = useMemo(() => Object.values(groups).flat(), [groups]);
  const idOf = useMemo(() => rowIdToCardId(getRowId), [getRowId]);
  const [intent, setIntent] = useState<{
    id: string;
    scope: string;
    from: Element | null;
    focusTarget?: CompactCardFocusTarget;
    at: readonly [number, number];
  }>();
  const pending = intent?.scope === scope && ids.includes(intent.id) ? intent : undefined;
  const blocks = useCompactBlocks({ ...options, groups, target: target ?? pending?.id });

  useLayoutEffect(() => {
    const view = scrollRef.current;
    if (!view || typeof document === 'undefined') return undefined;
    const at = () => [view.scrollTop, blocks.progress.input] as const;
    const focus = (id: string | undefined, focusTarget?: CompactCardFocusTarget) => {
      if (!id) return false;
      if (focusCompactCardAt(findCompactCard(view, id), focusTarget)) setIntent(undefined);
      else {
        if (!document.activeElement || document.activeElement === document.body)
          view.focus({ preventScroll: true });
        setIntent({ id, scope, from: document.activeElement, focusTarget, at: at() });
      }
      return true;
    };
    compactCardNavigation.set(view, { ids, idOf, focus });
    const active = document.activeElement;
    const left = pending && at().every((now, i) => now !== pending.at[i]);
    if (intent && (!pending || left || (active !== pending.from && active !== document.body)))
      setIntent(undefined);
    else if (pending && !target && blocks.targetReady) {
      focusCompactCardAt(findCompactCard(view, pending.id), pending.focusTarget);
      blocks.progress.onWrite?.();
      setIntent(undefined);
    }
    return () => void compactCardNavigation.delete(view);
  }, [blocks.progress, blocks.targetReady, idOf, ids, intent, pending, scope, scrollRef, target]);

  const scrollAnchorProps = {
    memory,
    memoryKey: roomId,
    scrollRef,
    contentRef,
    progress: blocks.progress,
    getRowId,
  };
  return { ids, idOf, scrollAnchorProps, ...blocks };
}
