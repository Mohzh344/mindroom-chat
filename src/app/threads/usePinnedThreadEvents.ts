import { useQueries, useQueryClient, type UseQueryResult } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo } from 'react';
import {
  MatrixEventEvent,
  RelationType,
  RoomEvent,
  SyncState,
  type MatrixEvent,
  type Room,
} from 'matrix-js-sdk';
import { useFetchRoomEvent } from '../event-store/cache/useRoomEvent';
import { usePinnedEventIds } from '../event-store/threads/useThreadPinning';
import { isZeroReplyStandaloneThreadRootEvent } from '../event-store/threads/compactThreadRootData';
import { createPreferLiveHydrator } from '../event-store/cache/preferLiveHydrator';
import { stableSerialize } from '../matrix/eventRevision';
import { getSerializedReplacementEventId } from '../matrix/editEvent';
import { getAppliedEdit } from '../matrix/protocol/untrustedContent';
import { findPlacedEvent } from '../matrix/room';
import { hydrateCachedEvents } from '../event-store/cache/eventCacheEditUtils';
import { useForceUpdate } from '../lib/hooks/useForceUpdate';
import { useMatrixClient } from '../matrix/hooks/useMatrixClient';
import { useSyncState } from '../matrix/hooks/useSyncState';

const collectEvents = (results: UseQueryResult<MatrixEvent>[]) =>
  results.map((result) => result.data);

const capturePinRevision = (event: MatrixEvent | undefined, readContent = true) => {
  const content = readContent ? event?.getContent() : event?.event.content;
  const edit = event && getAppliedEdit(event);
  const bundledId = event && getSerializedReplacementEventId(event);
  const redacted = event?.isRedacted();
  return (current: MatrixEvent | undefined) =>
    current === event &&
    (!current ||
      (current.isRedacted() === redacted &&
        (readContent ? current.getContent() : current.event.content) === content &&
        getAppliedEdit(current) === edit &&
        getSerializedReplacementEventId(current) === bundledId));
};

/** Compact may discover the same cached revision while a detached pin is fetching /event. */
const isSameCachedPin = (cached: MatrixEvent, held: MatrixEvent) => {
  if (cached.isRedacted() || held.isRedacted()) return false;
  const editId = getAppliedEdit(cached)?.getId();
  const bundleId = getSerializedReplacementEventId(cached);
  return (
    getAppliedEdit(held)?.getId() === editId &&
    getSerializedReplacementEventId(held) === bundleId &&
    (!!(editId || bundleId) ||
      stableSerialize(held.getContent()) === stableSerialize(cached.getContent()))
  );
};

/** Pins can outlive the loaded room timeline, including roots with no replies. */
export const usePinnedThreadEvents = (
  room: Room,
  enabled: boolean,
  revision = 0
): MatrixEvent[] => {
  const pinnedEventIds = usePinnedEventIds(room);
  const fetchEvent = useFetchRoomEvent(room);
  const mx = useMatrixClient();
  const queryClient = useQueryClient();
  const [relationVersion, refreshRelations] = useForceUpdate();
  const [revalidation, revalidate] = useForceUpdate();
  useSyncState(
    mx,
    useCallback(
      (state, previous) => {
        if (
          state === SyncState.Prepared ||
          (state === SyncState.Syncing && previous !== SyncState.Syncing)
        )
          revalidate();
      },
      [revalidate]
    )
  );
  const fetched = useQueries({
    queries: pinnedEventIds.map((eventId) => ({
      queryKey: [room.roomId, eventId, undefined],
      queryFn: () => fetchEvent(eventId),
      enabled: enabled && !findPlacedEvent(room, eventId),
      staleTime: Infinity,
      gcTime: 60 * 60 * 1000,
      retry: (failureCount: number, error: unknown) =>
        (error as { errcode?: string })?.errcode !== 'M_NOT_FOUND' && failureCount < 3,
    })),
    combine: collectEvents,
  });
  useEffect(() => {
    if (!enabled) return undefined;
    let cancelled = false;
    const refresh = async (eventId: string) => {
      const canRefresh = () => !cancelled && !findPlacedEvent(room, eventId);
      const queryKey = [room.roomId, eventId, undefined];
      const readPin = () => queryClient.getQueryData<MatrixEvent>(queryKey);
      if (!canRefresh()) return;
      try {
        // Publish the cached pin first; a pin outside the timeline still needs /event.
        const before = await queryClient.ensureQueryData({
          queryKey,
          queryFn: () => fetchEvent(eventId),
          staleTime: Infinity,
        });
        if (!canRefresh()) return;
        const cachedUnchanged = capturePinRevision(before);
        const heldBefore = room.findEventById(eventId);
        const heldUnchanged = capturePinRevision(heldBefore);
        const raw = await mx.fetchRoomEvent(room.roomId, eventId);
        if (!canRefresh()) return;
        // A confirmed tombstone wins. Otherwise keep any newer revision observed in flight.
        const tombstone = !!raw.unsigned?.redacted_because;
        const current = readPin();
        const heldNow = room.findEventById(eventId);
        const sameHeldRevision =
          heldUnchanged(heldNow) || (!heldBefore && heldNow && isSameCachedPin(before, heldNow));
        if (!tombstone && (before.isRedacted() || !cachedUnchanged(current) || !sameHeldRevision))
          return;

        const hydrated = createPreferLiveHydrator(room, before)(raw);
        // Mapping runs synchronously; take the new baseline before awaiting decryption.
        const mappedUnchanged = capturePinRevision(heldNow, false);
        const queryUnchanged = capturePinRevision(current, false);
        const fresh = await hydrated;
        if (
          !canRefresh() ||
          (!tombstone &&
            (!queryUnchanged(readPin()) || !mappedUnchanged(room.findEventById(eventId))))
        )
          return;
        // Keep the prior model (and its late-key observer) if /event only gave us ciphertext.
        if (
          !fresh.isRedacted() &&
          fresh.isEncrypted() &&
          (fresh.getClearContent() === null || fresh.isDecryptionFailure())
        )
          return;
        if (fresh.isRedacted() || isZeroReplyStandaloneThreadRootEvent(fresh))
          room.addKnownEvent(fresh);
        queryClient.setQueryData(queryKey, fresh);
        refreshRelations();
      } catch {
        // Offline pins keep their cached content and refresh when sync resumes.
      }
    };
    pinnedEventIds.forEach((eventId) => {
      void refresh(eventId);
    });
    return () => {
      cancelled = true;
    };
  }, [enabled, pinnedEventIds, room, mx, queryClient, fetchEvent, revalidation, refreshRelations]);
  useEffect(() => {
    if (!enabled) return undefined;
    const roots = pinnedEventIds
      .map((id, index) => room.findEventById(id) ?? fetched[index])
      .filter((event): event is MatrixEvent => !!event);
    if (roots.length === 0) return undefined;
    const observed = new Set<MatrixEvent>();
    const reconcile = () => {
      const before = roots.map((root) => [root.isRedacted(), root.replacingEvent()?.getId()]);
      // Query-loaded roots need the same edit/redaction hydration as cached timeline events.
      const replacements = roots
        .map((event) => event.replacingEvent())
        .filter((event): event is MatrixEvent => !!event);
      const loaded = room
        .getUnfilteredTimelineSet()
        .getTimelines()
        .flatMap((timeline) => timeline.getEvents());
      const rootIds = new Set(roots.map((root) => root.getId()));
      const edits = loaded.filter(
        (event) =>
          event.getRelation()?.rel_type === RelationType.Replace &&
          rootIds.has(event.getRelation()?.event_id)
      );
      const replacementsAndEdits = [...replacements, ...edits];
      [...roots, ...replacementsAndEdits].forEach((event) => {
        if (observed.has(event)) return;
        observed.add(event);
        event.on(MatrixEventEvent.Decrypted, refreshRelations);
      });
      const targetIds = new Set([
        ...rootIds,
        ...replacementsAndEdits.map((event) => event.getId()),
      ]);
      const redactions = loaded.filter(
        (event) => event.isRedaction() && targetIds.has(event.getAssociatedId())
      );
      hydrateCachedEvents({
        room,
        events: [
          ...roots,
          ...replacementsAndEdits.filter(
            (event) =>
              !event.isEncrypted() ||
              (event.getClearContent() !== null && !event.isDecryptionFailure())
          ),
          ...redactions,
        ],
      });
      return roots.some(
        (root, index) =>
          root.isRedacted() !== before[index]![0] ||
          root.replacingEvent()?.getId() !== before[index]![1]
      );
    };
    const handleEvent = (event: MatrixEvent) => {
      const targetId = event.getAssociatedId();
      if (
        targetId &&
        roots.some(
          (root) => root.getId() === targetId || root.replacingEvent()?.getId() === targetId
        )
      ) {
        reconcile();
        refreshRelations();
      }
    };
    if (reconcile()) refreshRelations();
    room.on(RoomEvent.Timeline, handleEvent);
    room.on(RoomEvent.Redaction, handleEvent);
    return () => {
      observed.forEach((event) =>
        event.removeListener(MatrixEventEvent.Decrypted, refreshRelations)
      );
      room.removeListener(RoomEvent.Timeline, handleEvent);
      room.removeListener(RoomEvent.Redaction, handleEvent);
    };
  }, [enabled, pinnedEventIds, room, fetched, revision, relationVersion, refreshRelations]);
  return useMemo(() => {
    // SDK rooms retain their identity when newer live events replace cached copies.
    void revision;
    void relationVersion;
    return enabled
      ? pinnedEventIds
          .map((id, index) => room.findEventById(id) ?? fetched[index])
          .filter(
            (event): event is MatrixEvent => !!event && isZeroReplyStandaloneThreadRootEvent(event)
          )
      : [];
  }, [enabled, pinnedEventIds, room, fetched, revision, relationVersion]);
};
