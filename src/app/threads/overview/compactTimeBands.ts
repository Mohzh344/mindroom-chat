import { useEffect, useState } from 'react';

export type CompactTimeBandId = 'today' | 'thisWeek' | 'older';
type GetTs = (id: string) => number | undefined;
type TimeBand = { band: CompactTimeBandId; rootIds: string[] };

const MAX_TIMEOUT_MS = 2_147_483_647;
const BAND_ORDER = ['today', 'thisWeek', 'older'] as const;

export const startOfLocalToday = (now: number): number => {
  const date = new Date(now);
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
};

export const nextTimeBandMidnightTs = (now: number): number => {
  const date = new Date(now);
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() + 1).getTime();
};

/** A calendar clock for dividers only; no polling and no timer in layouts without bands. */
export function useTimeBandNow(enabled: boolean): number {
  const [clock, setClock] = useState(() => ({ enabled, now: Date.now() }));
  let { now } = clock;
  if (enabled !== clock.enabled) {
    if (enabled) now = Date.now();
    setClock({ enabled, now });
  }
  useEffect(() => {
    if (!enabled) return undefined;
    const delay = Math.max(0, Math.min(MAX_TIMEOUT_MS, nextTimeBandMidnightTs(now) - Date.now()));
    const timer = setTimeout(() => setClock({ enabled: true, now: Date.now() }), delay);
    return () => clearTimeout(timer);
  }, [enabled, now]);
  return now;
}

export const partitionTimeBands = (
  rootIds: readonly string[],
  getTs: GetTs,
  now: number
): TimeBand[] | undefined => {
  const date = new Date(now);
  const today = startOfLocalToday(now);
  const week = new Date(date.getFullYear(), date.getMonth(), date.getDate() - 6).getTime();
  const groups: Record<CompactTimeBandId, string[]> = { today: [], thisWeek: [], older: [] };
  for (const id of rootIds) {
    const ts = getTs(id);
    groups[ts === undefined || ts < week ? 'older' : ts < today ? 'thisWeek' : 'today'].push(id);
  }
  const bands = BAND_ORDER.filter((band) => groups[band].length > 0).map((band) => ({
    band,
    rootIds: groups[band],
  }));
  return bands.length > 1 ? bands : undefined;
};

/** Don't move cards or label the wrong rows if the displayed order is temporarily held. */
export const partitionListedTimeBands = (
  rootIds: readonly string[],
  getTs: GetTs,
  now: number
): TimeBand[] | undefined => {
  const bands = partitionTimeBands(rootIds, getTs, now);
  if (!bands) return undefined;
  let next = 0;
  return bands.every((band) => band.rootIds.every((id) => id === rootIds[next++]))
    ? bands
    : undefined;
};

export const splitLeadingPinnedIds = (
  rootIds: readonly string[],
  pinnedIds: ReadonlySet<string>
): [pinned: string[], ordinary: string[]] => {
  const firstOrdinary = rootIds.findIndex((id) => !pinnedIds.has(id));
  return firstOrdinary < 0
    ? [[...rootIds], []]
    : [rootIds.slice(0, firstOrdinary), rootIds.slice(firstOrdinary)];
};

export const buildTimeBandBeforeIdMap = (
  rootIds: readonly string[],
  pinnedIds: ReadonlySet<string>,
  getTs: GetTs,
  now: number
): ReadonlyMap<string, CompactTimeBandId> | undefined => {
  const [, ordinary] = splitLeadingPinnedIds(rootIds, pinnedIds);
  if (ordinary.some((id) => pinnedIds.has(id))) return undefined;
  const bands = partitionListedTimeBands(ordinary, getTs, now);
  return bands && new Map(bands.map(({ band, rootIds: ids }) => [ids[0]!, band]));
};
