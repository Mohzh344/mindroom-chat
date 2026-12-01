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
  liveIds: readonly string[]
): string[] => {
  const live = new Set(liveIds);
  const kept = shownIds.filter((id) => live.has(id));
  const keptIds = new Set(kept);
  const firstKept = liveIds.findIndex((id) => keptIds.has(id));
  const lastKept = liveIds.findLastIndex((id) => keptIds.has(id));
  const leading: string[] = [];
  const trailing: string[] = [];
  liveIds.forEach((id, index) => {
    if (keptIds.has(id)) return;
    if (firstKept === -1 || index < firstKept) leading.push(id);
    else if (index > lastKept) trailing.push(id);
    else kept.splice(kept.indexOf(liveIds[index - 1] ?? '') + 1, 0, id);
  });
  return [...leading, ...kept, ...trailing];
};

/**
 * While held, keep each surviving card in its own shown group and order so it cannot move under
 * the pointer. A new card joins its live group. A shown header stays even if its group empties.
 * Use the fixed group order because the live list can omit empty sections.
 */
export const step = <Id extends string>(
  shown: readonly OrderGroup<Id>[],
  live: OrderGroup<Id>[],
  held: boolean,
  groupOrder: readonly Id[]
): OrderGroup<Id>[] => {
  if (!held) return live;
  const shownIn = new Map(
    shown.flatMap(({ id, rootIds }) => rootIds.map((rootId) => [rootId, id] as const))
  );
  return groupOrder.flatMap((id) => {
    const members = live.flatMap((group) =>
      group.rootIds.filter((rootId) => (shownIn.get(rootId) ?? group.id) === id)
    );
    const shownGroup = shown.find((group) => group.id === id);
    if (!shownGroup) {
      const keptEmpty = live.some((group) => group.id === id && group.rootIds.length === 0);
      return members.length > 0 || keptEmpty ? [{ id, rootIds: members }] : [];
    }
    return [{ id, rootIds: holdCompactRowOrder(shownGroup.rootIds, members) }];
  });
};
