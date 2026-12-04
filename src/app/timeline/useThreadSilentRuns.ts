import { useEffect, useState } from 'react';
import {
  ClientEvent,
  EventType,
  MatrixEvent,
  MatrixEventEvent,
  RelationType,
  RoomEvent,
  SyncState,
  type Room,
  type RoomEventHandlerMap,
} from 'matrix-js-sdk';
import { fetchThreadRelationPage } from '../event-store/engine/threadRelationsFetcher';
import { compareThreadRenderOrder } from '../event-store/threads/threadRenderUtils';
import { matchesEnum } from '../lib/matchesEnum';
import {
  isSilentScheduledContent,
  isSilentScheduledEvent,
  readSilentRun,
  SILENT_SCHEDULE_RUN_EVENT_TYPE,
  silentRunTargets,
  silentRunWireReference,
} from '../matrix/protocol/silentScheduleRun';
import { planSilentRunFolds, projectRoomRows, viewMembershipFolds } from './membershipFolds';

const EMPTY: MatrixEvent[] = [];

/** Reference history is separate from thread replies; fetch it on open, then follow Matrix sync. */
export function useThreadSilentRuns(room: Room, threadId: string | undefined): MatrixEvent[] {
  const mx = room.client;
  const [snapshot, setSnapshot] = useState<{
    room: Room;
    threadId: string;
    events: MatrixEvent[];
  }>();
  useEffect(() => {
    if (!threadId || threadId.startsWith('~') || !mx?.fetchRelations) return undefined;
    let controller = new AbortController();
    const byId = new Map<string, MatrixEvent>();
    const visible = new Map<string, MatrixEvent>();
    const detached = new Map<string, MatrixEvent>();
    const owned = new Map<string, MatrixEvent>();
    const pendingRedactions = new Map<string, Set<MatrixEvent>>();
    const deleted = new Set<string>();
    const watched = new Set<MatrixEvent>();
    let historyComplete = false;
    let requested = new WeakSet<MatrixEvent>();
    const publish = () => setSnapshot({ room, threadId, events: [...visible.values()] });
    const forgetRedacted = (target: MatrixEvent, id: string) => {
      if (!target.isRedacted()) return;
      deleted.add(id);
      byId.delete(id);
      if (visible.delete(id)) publish();
    };
    const onBeforeRedaction = (target: MatrixEvent) => {
      const id = target.getId();
      const { signal } = controller;
      // Detached events do not relay this to Room. Wait for the SDK to strip the target.
      queueMicrotask(() => {
        if (!signal.aborted && id) forgetRedacted(target, id);
      });
    };
    const watch = (event: MatrixEvent) => {
      if (watched.has(event)) return;
      watched.add(event);
      event.on(MatrixEventEvent.BeforeRedaction, onBeforeRedaction);
    };
    const register = (event: MatrixEvent, id: string): MatrixEvent => {
      const alreadyKnown = room.getKnownEvent(id);
      const target = room.addKnownEvent(event);
      if (!alreadyKnown && room.getKnownEvent(id) === target) owned.set(id, target);
      watch(target);
      return target;
    };
    const releaseTargets = (keep: (event: MatrixEvent) => boolean = () => false) => {
      for (const target of watched) {
        if (keep(target)) continue;
        target.off(MatrixEventEvent.BeforeRedaction, onBeforeRedaction);
        watched.delete(target);
      }
      for (const [id, event] of owned) {
        if (keep(event)) continue;
        if (room.getKnownEvent(id) === event) room.forgetKnownEvent(id);
        owned.delete(id);
      }
    };
    const adjudicate = (target: MatrixEvent, id: string, redaction: MatrixEvent) => {
      if (!target.isRedacted()) {
        // Room versions 11+ can carry the target only in content; the SDK applies the legacy field.
        const normalized = redaction.event.redacts
          ? redaction
          : new MatrixEvent({ ...redaction.event, redacts: id });
        // A nonempty batch asks the patched SDK to check authority. Do not emit a new sync event.
        room.tryApplyRedaction(normalized, [normalized], false);
      }
      forgetRedacted(target, id);
    };
    const onRedaction = (redaction: MatrixEvent) => {
      const id: unknown = redaction.event.redacts ?? redaction.getWireContent().redacts;
      if (redaction.status || !redaction.getSender() || typeof id !== 'string' || deleted.has(id))
        return;
      const target = byId.get(id) ?? detached.get(id) ?? visible.get(id);
      if (target) return adjudicate(register(target, id), id, redaction);
      if (historyComplete) return;
      // The target might still be in flight via /relations. An unauthorised redaction is not a tombstone.
      const candidates = pendingRedactions.get(id) ?? new Set();
      candidates.add(redaction);
      pendingRedactions.set(id, candidates);
    };
    const catchUpRedactions = (event: MatrixEvent, id: string) => {
      const candidates = pendingRedactions.get(id);
      if (candidates) {
        pendingRedactions.delete(id);
        for (const redaction of candidates) adjudicate(event, id, redaction);
      }
      return event;
    };
    const track = (event: MatrixEvent, id: string) => {
      const target = register(event, id);
      detached.set(id, target);
      return catchUpRedactions(target, id);
    };
    const remember = (event: MatrixEvent) => {
      const run = readSilentRun(event);
      if (
        !run ||
        deleted.has(run.id) ||
        byId.has(run.id) ||
        !silentRunTargets(event).includes(threadId)
      )
        return;
      const target = pendingRedactions.has(run.id)
        ? catchUpRedactions(register(event, run.id), run.id)
        : event;
      if (target.isRedacted()) return;
      watch(target);
      byId.set(run.id, target);
    };
    const ingest = (event: MatrixEvent) => {
      if (event.getRoomId() !== room.roomId) return;
      if (matchesEnum(event.getWireType(), EventType.RoomRedaction)) return onRedaction(event);
      remember(event);
      const id = event.getId();
      if (
        id &&
        event.isEncrypted() &&
        !event.getClearContent() &&
        !event.isRedacted() &&
        !deleted.has(id) &&
        !requested.has(event) &&
        silentRunWireReference(event) === threadId
      ) {
        requested.add(event);
        const target = track(event, id);
        if (!target.isRedacted()) void mx.decryptEventIfNeeded(target).catch(() => undefined);
      }
    };
    const publishLive = (event: MatrixEvent) => {
      const id = event.getId();
      const audit = id && byId.get(id);
      if (id && audit && visible.get(id) !== audit) {
        visible.set(id, audit);
        publish();
      }
    };
    const onEvent = (event: MatrixEvent) => {
      if (event.getRoomId() !== room.roomId) return;
      ingest(event);
      publishLive(event);
    };
    const onDecrypted = (event: MatrixEvent) => {
      const id = event.getId();
      if (
        event.getType() === SILENT_SCHEDULE_RUN_EVENT_TYPE &&
        event.getRoomId() === room.roomId &&
        id
      ) {
        if (requested.has(event) || room.findTimelineEventById(id) === event) onEvent(event);
        else if (detached.get(id) === event) {
          remember(event);
          if (historyComplete || failed) publishLive(event);
        }
      }
    };

    const map = mx.getEventMapper({ decrypt: false });
    const seenTokens = new Set<string>();
    let from: string | undefined;
    let failed = false;
    let reconnects = 0;
    // Only exhausted history can replace the snapshot. Partial history adds verified runs
    // without dropping earlier rows or their redaction listeners.
    const publishHistory = (exhausted = false) => {
      if (!exhausted && !byId.size) return;
      if (exhausted) {
        visible.clear();
        releaseTargets((event) => {
          const id = event.getId();
          return !!id && (byId.get(id) === event || detached.get(id) === event);
        });
      }
      for (const [id, event] of byId) visible.set(id, event);
      publish();
    };
    const load = async (signal: AbortSignal) => {
      do {
        // eslint-disable-next-line no-await-in-loop
        const page = await fetchThreadRelationPage(
          mx,
          room.roomId,
          threadId,
          RelationType.Reference,
          { from, signal, limit: 100 }
        );
        if (signal.aborted) return;
        const events = page.chunk
          .filter(
            ({ event_id: id, type, content }) =>
              !deleted.has(id) &&
              !byId.has(id) &&
              (type === SILENT_SCHEDULE_RUN_EVENT_TYPE || isSilentScheduledContent(content))
          )
          .map((raw) => track(map({ ...raw, room_id: room.roomId }), raw.event_id))
          .filter((event) => !event.isRedacted());
        // eslint-disable-next-line no-await-in-loop
        await Promise.allSettled(events.map((event) => mx.decryptEventIfNeeded(event)));
        if (signal.aborted) return;
        events.forEach(remember);
        from = page.next_batch ?? undefined;
        if (!from || seenTokens.has(from)) {
          historyComplete = true;
          pendingRedactions.clear();
          publishHistory(!from);
          return;
        }
        seenTokens.add(from);
      } while (!signal.aborted);
    };
    const start = () => {
      failed = false;
      const attempt = reconnects;
      const { signal } = controller;
      void load(signal).catch(() => {
        if (signal.aborted) return;
        failed = true;
        publishHistory();
        // A reconnect can also arrive while the old request is still rejecting.
        if (attempt !== reconnects) start();
      });
    };
    const onSync = (state: SyncState, previous: SyncState | null) => {
      if (state !== SyncState.Syncing || previous === SyncState.Syncing) return;
      reconnects += 1;
      if (failed) start();
    };
    const onReset: RoomEventHandlerMap[RoomEvent.TimelineReset] = (_room, timelineSet) => {
      if (timelineSet !== room.getUnfilteredTimelineSet()) return;
      controller.abort();
      controller = new AbortController();
      for (const [id, event] of visible) forgetRedacted(event, id);
      releaseTargets((event) => visible.get(event.getId() ?? '') === event);
      byId.clear();
      detached.clear();
      pendingRedactions.clear();
      historyComplete = false;
      requested = new WeakSet();
      seenTokens.clear();
      from = undefined;
      room.getLiveTimeline().getEvents().forEach(ingest);
      start();
    };
    room.on(RoomEvent.Timeline, onEvent);
    room.on(RoomEvent.Redaction, onEvent);
    room.on(RoomEvent.TimelineReset, onReset);
    mx.on(ClientEvent.Event, onEvent);
    mx.on(MatrixEventEvent.Decrypted, onDecrypted);
    mx.on(ClientEvent.Sync, onSync);
    room.getLiveTimeline().getEvents().forEach(ingest);
    publishHistory();
    start();
    return () => {
      controller.abort();
      room.off(RoomEvent.Timeline, onEvent);
      room.off(RoomEvent.Redaction, onEvent);
      room.off(RoomEvent.TimelineReset, onReset);
      mx.off(ClientEvent.Event, onEvent);
      mx.off(MatrixEventEvent.Decrypted, onDecrypted);
      mx.off(ClientEvent.Sync, onSync);
      releaseTargets();
    };
  }, [mx, room, threadId]);
  return snapshot?.room === room && snapshot.threadId === threadId ? snapshot.events : EMPTY;
}

/** Keep the fork prefix and root in place; merge the audits into the thread's own rows only. */
export const projectThreadSilentRuns = (
  rows: MatrixEvent[],
  runs: MatrixEvent[],
  rootId: string,
  forkEnd: MatrixEvent | undefined,
  ignored: ReadonlySet<string>
) => {
  const ordinary = rows.filter((event) => !isSilentScheduledEvent(event));
  const rootAt = ordinary.findIndex((event) => event.getId() === rootId);
  const auditEvents = runs.filter(
    (event) =>
      !ignored.has(event.getSender() ?? '') &&
      !!readSilentRun(event) &&
      (!forkEnd || compareThreadRenderOrder(event, forkEnd) < 0)
  );
  const events = [
    ...ordinary.slice(0, rootAt + 1),
    ...ordinary
      .slice(rootAt + 1)
      .concat(auditEvents)
      .sort(compareThreadRenderOrder),
  ];
  const view = viewMembershipFolds(
    [],
    () => false,
    planSilentRunFolds(events, () => false)
  );
  return { ...projectRoomRows(events, [], view), view };
};
