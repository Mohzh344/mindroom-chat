import type { CompactThreadSection, CompactThreadSectionId } from './compactThreadSections';
import {
  partitionListedTimeBands,
  splitLeadingPinnedIds,
  type CompactTimeBandId,
} from './compactTimeBands';

export type CompactBlockGroup = {
  key: string;
  rootIds: string[];
  pinned?: boolean;
  section?: CompactThreadSection;
  band?: CompactTimeBandId;
};

/** Decorate the existing display order, never moving cards to make the dividers fit. */
export const listedTimeBandBlockGroups = (
  rootIds: readonly string[],
  getTs: (id: string) => number | undefined,
  bandNow: number | undefined
): CompactBlockGroup[] => {
  const bands =
    bandNow === undefined ? undefined : partitionListedTimeBands(rootIds, getTs, bandNow);
  return (
    bands?.map((band) => ({ key: `band:${band.band}`, ...band })) ?? [
      { key: 'ordinary', rootIds: [...rootIds] },
    ]
  );
};

export const compactListBlockGroups = (
  rootIds: readonly string[],
  pinnedIds: ReadonlySet<string>,
  getTs: (id: string) => number | undefined,
  bandNow: number | undefined
): CompactBlockGroup[] => {
  const pinned: string[] = [];
  const ordinary: string[] = [];
  for (const id of rootIds) (pinnedIds.has(id) ? pinned : ordinary).push(id);
  return [
    ...(pinned.length > 0 ? [{ key: 'pinned', rootIds: pinned, pinned: true }] : []),
    ...listedTimeBandBlockGroups(ordinary, getTs, bandNow),
  ];
};

export const compactSectionBlockGroups = (
  sections: readonly CompactThreadSection[],
  folded: readonly CompactThreadSectionId[],
  pinnedIds: ReadonlySet<string>,
  needsYouActivityTs: ReadonlyMap<string, number> | undefined,
  now: number
): CompactBlockGroup[] =>
  sections.flatMap((section): CompactBlockGroup[] => {
    const { id, rootIds } = section;
    if (folded.includes(id)) return [{ key: id, rootIds: [], section }];
    if (id === 'needsYou' && needsYouActivityTs) {
      const [pinned, ordinary] = splitLeadingPinnedIds(rootIds, pinnedIds);
      const bands = ordinary.some((key) => pinnedIds.has(key))
        ? undefined
        : partitionListedTimeBands(ordinary, (key) => needsYouActivityTs.get(key), now);
      if (bands) {
        const groups: CompactBlockGroup[] = bands.map((band) => ({
          key: `needsYou:${band.band}`,
          ...band,
        }));
        if (pinned.length > 0) groups.unshift({ key: 'needsYou:pinned', rootIds: pinned });
        groups[0]!.section = section;
        return groups;
      }
    }
    return [{ key: id, rootIds, section }];
  });
