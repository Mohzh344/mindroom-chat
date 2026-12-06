type OrderGroup<Id extends string> = { id: Id; rootIds: string[] };

// Section headers share a scroll order with the cards, but are not card IDs.
const SECTION_ROW_PREFIX = 'section:';
export const sectionRowKey = (id: string) => `${SECTION_ROW_PREFIX}${id}`;
export const sectionOfRow = (id: string) => (id.startsWith(SECTION_ROW_PREFIX) ? id : undefined);

/**
 * New cards that the live order puts before all survivors lead the list, so a newest-first
 * list still shows arrivals at the top. Those after all survivors go last; those in between
 * follow their live predecessor without reordering the cards already shown.
 */
export const holdCompactRowOrder = (
  shownIds: readonly string[],
  liveIds: readonly string[],
  bypassIds?: ReadonlySet<string>
): string[] => {
  const heldLiveIds = bypassIds ? liveIds.filter((id) => !bypassIds.has(id)) : liveIds;
  const live = new Set(heldLiveIds);
  const kept = shownIds.filter((id) => live.has(id));
  const keptIds = new Set(kept);
  const firstKept = heldLiveIds.findIndex((id) => keptIds.has(id));
  const lastKept = heldLiveIds.findLastIndex((id) => keptIds.has(id));
  const leading: string[] = [];
  const trailing: string[] = [];
  heldLiveIds.forEach((id, index) => {
    if (keptIds.has(id)) return;
    if (firstKept === -1 || index < firstKept) leading.push(id);
    else if (index > lastKept) trailing.push(id);
    else kept.splice(kept.indexOf(heldLiveIds[index - 1] ?? '') + 1, 0, id);
  });
  const held = [...leading, ...kept, ...trailing];
  // Reserve live slots together, so bypassed cards cannot invert each other's live order.
  let next = 0;
  return bypassIds ? liveIds.map((id) => (bypassIds.has(id) ? id : held[next++]!)) : held;
};

/**
 * While held, keep each surviving card in its own shown group and order so it cannot move under
 * the pointer. New and bypassed cards join their live groups. A shown header stays even if empty.
 * Use the fixed group order because the live list can omit empty sections.
 */
export const step = <Id extends string>(
  shown: readonly OrderGroup<Id>[],
  live: OrderGroup<Id>[],
  held: boolean,
  groupOrder: readonly Id[],
  bypassIds?: ReadonlySet<string>,
  orderBypassIds = bypassIds
): OrderGroup<Id>[] => {
  if (!held) return live;
  const reservedIds = orderBypassIds?.size ? orderBypassIds : undefined;
  const shownIn = new Map(
    shown.flatMap(({ id, rootIds }) => rootIds.map((rootId) => [rootId, id] as const))
  );
  return groupOrder.flatMap((id) => {
    const members = live.flatMap((group) =>
      group.rootIds.filter(
        (rootId) => (bypassIds?.has(rootId) ? group.id : (shownIn.get(rootId) ?? group.id)) === id
      )
    );
    const shownGroup = shown.find((group) => group.id === id);
    if (!shownGroup) {
      const keptEmpty = live.some((group) => group.id === id && group.rootIds.length === 0);
      return members.length > 0 || keptEmpty ? [{ id, rootIds: members }] : [];
    }
    return [{ id, rootIds: holdCompactRowOrder(shownGroup.rootIds, members, reservedIds) }];
  });
};
