import {
  pickLatestThreadSummaryInfo,
  type ThreadSummaryInfo,
} from '../../matrix/protocol/threadSummary';

export const areThreadSummaryValuesEqual = (
  left: ThreadSummaryInfo | undefined,
  right: ThreadSummaryInfo
): boolean =>
  left !== undefined &&
  left.summaryText === right.summaryText &&
  left.generatedTs === right.generatedTs &&
  left.eventTs === right.eventTs &&
  left.messageCount === right.messageCount &&
  left.isManual === right.isManual;

export const selectThreadSummaryUpdate = (
  cachedInfo: ThreadSummaryInfo | undefined,
  ...loadedInfos: Array<ThreadSummaryInfo | undefined>
): ThreadSummaryInfo | undefined => {
  const preferred = pickLatestThreadSummaryInfo(cachedInfo, ...loadedInfos);
  if (!preferred?.summaryText) return undefined;
  return areThreadSummaryValuesEqual(cachedInfo, preferred) ? undefined : preferred;
};

export const buildPreferredThreadSummaryMap = (
  cachedSummaryMap: Map<string, ThreadSummaryInfo>,
  loadedSummaryMap: Map<string, ThreadSummaryInfo>,
  incomingCandidates?: ReadonlyMap<string, Array<ThreadSummaryInfo | undefined>>
): Map<string, ThreadSummaryInfo> => {
  const merged = new Map<string, ThreadSummaryInfo>();
  const threadRootIds = new Set([
    ...cachedSummaryMap.keys(),
    ...loadedSummaryMap.keys(),
    ...(incomingCandidates?.keys() ?? []),
  ]);

  threadRootIds.forEach((threadRootId) => {
    const info = pickLatestThreadSummaryInfo(
      cachedSummaryMap.get(threadRootId),
      loadedSummaryMap.get(threadRootId),
      ...(incomingCandidates?.get(threadRootId) ?? [])
    );
    if (info?.summaryText) merged.set(threadRootId, info);
  });

  return merged;
};
