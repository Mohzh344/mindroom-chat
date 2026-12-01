import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MutableRefObject,
} from 'react';
import type { Room } from 'matrix-js-sdk';
import type { ThreadCacheCoverage } from '../../event-store/threads/types';
import { hasLikelyIncompleteStreamingBody } from '../../event-store/threads/threadEditBackfill';

export type ThreadOverviewCachedMetadataSnapshot = {
  compactRootBodyMap: Map<string, string>;
  compactRootSourceTsMap: Map<string, number>;
  lastActivityTsMap: Map<string, number>;
  latestReplyPreviewMap: Map<string, string>;
  latestReplyTsMap?: Map<string, number>;
  lastSenderIdMap: Map<string, string>;
  messageCountMap: Map<string, number>;
  coverageMap: Map<string, ThreadCacheCoverage>;
};

export type ThreadOverviewCachedMetadataUpdate = {
  rootId: string;
  nextActivityTs?: number;
  nextPreview?: string;
  nextPreviewSourceTs?: number;
  nextReplyPreviewText?: string;
  nextReplyTs?: number;
  nextLastSenderId?: string;
  nextMessageCount?: number;
  nextCacheCoverage?: ThreadCacheCoverage;
};

export type ApplyThreadOverviewCachedMetadataUpdatesOptions = {
  includeCompactRootBody: boolean;
};

export type ThreadOverviewCachedMetadataController = ThreadOverviewCachedMetadataSnapshot & {
  compactRootPreviewAttemptCountsRef: MutableRefObject<Map<string, number>>;
  /**
   * Threads carried over from an earlier mount or an Activity hide, until hydration re-reads them.
   * Cache writes while the list was disconnected went unheard.
   */
  inheritedRootIdsRef: MutableRefObject<Set<string>>;
  applyUpdate: (
    update: ThreadOverviewCachedMetadataUpdate | null | undefined,
    options?: ApplyThreadOverviewCachedMetadataUpdatesOptions
  ) => void;
  applyUpdates: (
    updates: ThreadOverviewCachedMetadataUpdate[],
    options: ApplyThreadOverviewCachedMetadataUpdatesOptions
  ) => void;
};

export const createEmptyThreadOverviewCachedMetadata =
  (): ThreadOverviewCachedMetadataSnapshot => ({
    compactRootBodyMap: new Map(),
    compactRootSourceTsMap: new Map(),
    lastActivityTsMap: new Map(),
    latestReplyPreviewMap: new Map(),
    latestReplyTsMap: new Map(),
    lastSenderIdMap: new Map(),
    messageCountMap: new Map(),
    coverageMap: new Map(),
  });

const updateMap = <K, V>(
  previous: Map<K, V>,
  entries: Array<{ key: K; value: V | undefined }>
): Map<K, V> => {
  let next: Map<K, V> | undefined;

  entries.forEach(({ key, value }) => {
    if (value === undefined || Object.is(previous.get(key), value)) return;
    if (!next) next = new Map(previous);
    next.set(key, value);
  });

  return next ?? previous;
};

export const applyThreadOverviewCachedMetadataUpdates = (
  previous: ThreadOverviewCachedMetadataSnapshot,
  updates: ThreadOverviewCachedMetadataUpdate[],
  { includeCompactRootBody }: ApplyThreadOverviewCachedMetadataUpdatesOptions
): ThreadOverviewCachedMetadataSnapshot => {
  if (updates.length === 0) return previous;

  const compactRootBodyMap = includeCompactRootBody
    ? updateMap(
        previous.compactRootBodyMap,
        updates.map(({ rootId, nextPreview }) => ({ key: rootId, value: nextPreview }))
      )
    : previous.compactRootBodyMap;
  const compactRootSourceTsMap = includeCompactRootBody
    ? updateMap(
        previous.compactRootSourceTsMap,
        updates.map(({ rootId, nextPreviewSourceTs }) => ({
          key: rootId,
          value: nextPreviewSourceTs,
        }))
      )
    : previous.compactRootSourceTsMap;
  const lastActivityTsMap = updateMap(
    previous.lastActivityTsMap,
    updates.map(({ rootId, nextActivityTs }) => ({ key: rootId, value: nextActivityTs }))
  );
  const latestReplyPreviewMap = updateMap(
    previous.latestReplyPreviewMap,
    updates.map(({ rootId, nextReplyPreviewText }) => ({
      key: rootId,
      value: nextReplyPreviewText,
    }))
  );
  const lastSenderIdMap = updateMap(
    previous.lastSenderIdMap,
    updates.map(({ rootId, nextLastSenderId }) => ({ key: rootId, value: nextLastSenderId }))
  );
  const latestReplyTsMap = updateMap(
    previous.latestReplyTsMap ?? new Map<string, number>(),
    updates.map(({ rootId, nextReplyTs }) => ({ key: rootId, value: nextReplyTs }))
  );
  const messageCountMap = updateMap(
    previous.messageCountMap,
    updates.map(({ rootId, nextMessageCount }) => ({ key: rootId, value: nextMessageCount }))
  );
  const coverageMap = updateMap(
    previous.coverageMap,
    updates.map(({ rootId, nextCacheCoverage }) => ({ key: rootId, value: nextCacheCoverage }))
  );

  if (
    compactRootBodyMap === previous.compactRootBodyMap &&
    compactRootSourceTsMap === previous.compactRootSourceTsMap &&
    lastActivityTsMap === previous.lastActivityTsMap &&
    latestReplyPreviewMap === previous.latestReplyPreviewMap &&
    latestReplyTsMap === previous.latestReplyTsMap &&
    lastSenderIdMap === previous.lastSenderIdMap &&
    messageCountMap === previous.messageCountMap &&
    coverageMap === previous.coverageMap
  ) {
    return previous;
  }

  return {
    compactRootBodyMap,
    compactRootSourceTsMap,
    lastActivityTsMap,
    latestReplyPreviewMap,
    latestReplyTsMap,
    lastSenderIdMap,
    messageCountMap,
    coverageMap,
  };
};

export const mergeCompactThreadRootBodyMaps = (
  liveBodyMap: ReadonlyMap<string, string>,
  cachedBodyMap: ReadonlyMap<string, string>,
  liveSourceTsMap: ReadonlyMap<string, number> = new Map(),
  cachedSourceTsMap: ReadonlyMap<string, number> = new Map()
): Map<string, string> => {
  // Prefer a complete preview over a truncated streaming placeholder. When
  // both observations are complete, revision timestamps decide; unavailable
  // timestamps retain the SDK-first fallback instead of guessing freshness.
  const bodyMap = new Map(cachedBodyMap);
  liveBodyMap.forEach((value, key) => {
    const cachedValue = bodyMap.get(key);
    if (!cachedValue) {
      bodyMap.set(key, value);
      return;
    }

    const liveIncomplete = hasLikelyIncompleteStreamingBody(value);
    const cachedIncomplete = hasLikelyIncompleteStreamingBody(cachedValue);
    if (liveIncomplete !== cachedIncomplete) {
      bodyMap.set(key, liveIncomplete ? cachedValue : value);
      return;
    }

    const liveSourceTs = liveSourceTsMap.get(key);
    const cachedSourceTs = cachedSourceTsMap.get(key);
    bodyMap.set(
      key,
      cachedSourceTs !== undefined && liveSourceTs !== undefined && cachedSourceTs > liveSourceTs
        ? cachedValue
        : value
    );
  });
  return bodyMap;
};

/**
 * Each room's latest snapshot. Opening a thread unmounts the room's list, and the cache is read
 * again only some time after it mounts on the way back; until then the cards sorted without what
 * the cache had added, and traded places once it was read.
 */
const roomSnapshots = new WeakMap<Room, ThreadOverviewCachedMetadataSnapshot>();

const snapshotOf = (room: Room): ThreadOverviewCachedMetadataSnapshot =>
  roomSnapshots.get(room) ?? createEmptyThreadOverviewCachedMetadata();

export const useThreadOverviewCachedMetadata = (
  room: Room
): ThreadOverviewCachedMetadataController => {
  const [snapshot, setSnapshot] = useState(() => snapshotOf(room));
  const snapshotRoomRef = useRef(room);
  const compactRootPreviewAttemptCountsRef = useRef<Map<string, number>>(new Map());
  const [firstInheritedRootIds] = useState(() => new Set(snapshot.coverageMap.keys()));
  const inheritedRootIdsRef = useRef(firstInheritedRootIds);
  const connectedRoom = useRef<Room>(undefined);
  useLayoutEffect(() => {
    // Activity reconnects before hydration's passive effects. Recheck the cache as on a remount.
    if (connectedRoom.current === room)
      inheritedRootIdsRef.current = new Set(snapshotOf(room).coverageMap.keys());
    connectedRoom.current = room;
  }, [room]);

  useEffect(() => {
    // The initial snapshot is already this room's; replacing it rebuilds every thread record.
    if (snapshotRoomRef.current === room) return;
    snapshotRoomRef.current = room;
    compactRootPreviewAttemptCountsRef.current = new Map();
    const kept = snapshotOf(room);
    inheritedRootIdsRef.current = new Set(kept.coverageMap.keys());
    setSnapshot(kept);
  }, [room]);

  const applyUpdates = useCallback(
    (
      updates: ThreadOverviewCachedMetadataUpdate[],
      options: ApplyThreadOverviewCachedMetadataUpdatesOptions
    ) => {
      setSnapshot((previous) => {
        const next = applyThreadOverviewCachedMetadataUpdates(previous, updates, options);
        roomSnapshots.set(snapshotRoomRef.current, next);
        return next;
      });
    },
    []
  );

  const applyUpdate = useCallback(
    (
      update: ThreadOverviewCachedMetadataUpdate | null | undefined,
      options: ApplyThreadOverviewCachedMetadataUpdatesOptions = {
        includeCompactRootBody: true,
      }
    ) => {
      if (!update) return;
      applyUpdates([update], options);
    },
    [applyUpdates]
  );

  return useMemo(
    () => ({
      ...snapshot,
      compactRootPreviewAttemptCountsRef,
      inheritedRootIdsRef,
      applyUpdate,
      applyUpdates,
    }),
    [applyUpdate, applyUpdates, snapshot]
  );
};
