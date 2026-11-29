import { useMemo } from 'react';
import { compactSectionBlockGroups, type CompactBlockGroup } from './compactBlockGroups';
import type { CompactThreadSection, CompactThreadSectionId } from './compactThreadSections';
import { buildTimeBandBeforeIdMap, useTimeBandNow } from './compactTimeBands';
import { useWorkflowBucketMotion } from './WorkflowBucketChrome';

export function useCompactListLayout(options: {
  countSections?: readonly CompactThreadSection[];
  layoutSections?: readonly CompactThreadSection[];
  countsSettled: boolean;
  scopeKey: string;
  filterScopeKey: string;
  columnsShown: boolean;
  folded: readonly CompactThreadSectionId[];
  pins: ReadonlySet<string>;
  needsYouActivityTs?: ReadonlyMap<string, number>;
  timeBands: boolean;
  flatGroups: (now: number | undefined) => CompactBlockGroup[];
}) {
  const {
    countSections,
    layoutSections = countSections,
    columnsShown,
    folded,
    pins,
    needsYouActivityTs,
    timeBands,
    flatGroups,
  } = options;
  // Count live threads even while the reader holds the displayed order in place.
  const sectionCounts = useMemo(
    () => new Map(countSections?.map(({ id, rootIds }) => [id, rootIds.length] as const)),
    [countSections]
  );
  const layout = columnsShown ? 'columns' : layoutSections ? 'group' : 'list';
  const bucketMotion = useWorkflowBucketMotion({
    scopeKey: `${options.scopeKey}|${layout}|${options.filterScopeKey}`,
    counts: sectionCounts,
    countsSettled: options.countsSettled,
  });
  const bandNow = useTimeBandNow(Boolean(needsYouActivityTs) || timeBands);
  const groupDescriptors = useMemo(
    () =>
      layoutSections
        ? compactSectionBlockGroups(layoutSections, folded, pins, needsYouActivityTs, bandNow)
        : flatGroups(timeBands ? bandNow : undefined),
    [bandNow, flatGroups, folded, layoutSections, needsYouActivityTs, pins, timeBands]
  );
  const bandBeforeId = useMemo(() => {
    if (!columnsShown || !needsYouActivityTs) return undefined;
    const ids = layoutSections?.find(({ id }) => id === 'needsYou')?.rootIds;
    return ids && buildTimeBandBeforeIdMap(ids, pins, (id) => needsYouActivityTs.get(id), bandNow);
  }, [bandNow, columnsShown, layoutSections, needsYouActivityTs, pins]);
  return { sectionCounts, bucketMotion, groupDescriptors, bandBeforeId };
}
