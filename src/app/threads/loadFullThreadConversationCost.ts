import {
  ClientEvent,
  MatrixEventEvent,
  RelationType,
  RoomEvent,
  type MatrixEvent,
  type Room,
} from 'matrix-js-sdk';
import {
  readThreadHistory,
  type ThreadHistorySources,
} from '../event-store/threads/readThreadHistory';
import {
  summarizeThreadConversationCost,
  unknownRunAmounts,
} from '../event-store/threads/threadConversationCost';
import { isThreadHistoryEvent } from '../event-store/threads/threadFork';
import type { CostRead } from '../event-store/threads/useThreadConversationCost';
import { isUnreadableYet } from '../matrix/decryptionWaits';
import { isMindroomAgentUserIdForViewer } from '../matrix/protocol/agentIdentity';
import {
  getAiRunInfo,
  getAiRunTokenCounts,
  readOwnStreamStatus,
  TERMINAL_STREAM_STATUSES,
  type AiRunInfo,
} from '../matrix/protocol/aiRun';
import { resolveMessageEdits } from '../matrix/room';
import { isJoinedRoom } from '../navigation/routeVisibility';

type CostArgs = Omit<ThreadHistorySources, 'signal' | 'onThread' | 'redactions'> & {
  threadId: string;
  viewerId?: string;
  ignoredUserIds: ReadonlySet<string>;
};

const hasAmounts = (run: AiRunInfo) =>
  run.costUsd !== undefined ||
  run.subagentsCostUsd !== undefined ||
  Object.keys(getAiRunTokenCounts(run)).length > 0;

export const watchConversationCost = (
  { threadId, mx, room, viewerId, ignoredUserIds, ...sources }: CostArgs,
  lifetime: AbortSignal,
  publish: (read: CostRead) => void
) => {
  if (lifetime.aborted) return;
  let threads = new Map<string, Set<string>>();
  const redactions = new Map<string, MatrixEvent>();
  // Only IDs are queued during a drain. No sync object can extend the detached snapshot.
  const touched = new Set<string>();
  let arrival = false;
  let held: Map<string | undefined, MatrixEvent> | undefined;
  let displayed: { rows: NonNullable<typeof held>; rooms: typeof threads } | undefined;
  let editsByTarget = new Map<string | undefined, MatrixEvent[]>();
  let read: AbortController | undefined;
  const onThread = (roomId: string, id: string) => {
    const ids = threads.get(roomId);
    if (ids) ids.add(id);
    else threads.set(roomId, new Set([id]));
  };
  const refresh = ({ clear = false } = {}) => {
    if (lifetime.aborted) return;
    if (clear && displayed) {
      displayed = undefined;
      publish({ status: 'loading' });
    }
    if (read?.signal.aborted) return;
    read?.abort();
    queueMicrotask(() => void load());
  };
  const load = async () => {
    if (lifetime.aborted) return;
    read = new AbortController();
    const current = read.signal;
    arrival = false;
    touched.clear();
    held = undefined;
    threads = new Map();
    const redactionsAtStart = redactions.size;
    const history = await readThreadHistory(
      { ...sources, mx, room, signal: current, onThread, redactions: [...redactions.values()] },
      threadId
    ).catch(() => undefined);
    if (lifetime.aborted || current.aborted) return;
    if (!history || history.unavailable) {
      displayed = undefined;
      return publish({ status: history ? 'unavailable' : 'failed' });
    }

    const { events, edits, complete, parentUnavailable, supersedableIds } = history;
    held = new Map([...events, ...edits].map((event) => [event.getId(), event]));
    // Unlike an arriving edit, a known redaction must not be published in an obsolete snapshot.
    if ([...redactions.keys()].slice(redactionsAtStart).some((id) => held?.has(id)))
      return refresh({ clear: true });
    const unreadable = [...held.values()].filter(isUnreadableYet);
    unreadable.forEach((event) => event.on(MatrixEventEvent.Decrypted, onDecrypted));
    current.addEventListener(
      'abort',
      () => {
        unreadable.forEach((event) => event.off(MatrixEventEvent.Decrypted, onDecrypted));
      },
      { once: true }
    );
    editsByTarget = new Map();
    for (const edit of edits) {
      const target = edit.getRelation()?.event_id;
      const siblings = editsByTarget.get(target);
      if (siblings) siblings.push(edit);
      else editsByTarget.set(target, [edit]);
    }
    displayed = { rows: held, rooms: threads };
    publish({
      status: parentUnavailable ? 'unavailable' : complete ? undefined : 'failed',
      cost: summarizeThreadConversationCost(events, {
        historyComplete: complete,
        supersedableIds,
        ignoredUserIds,
        isTrustedSender: (userId) => isMindroomAgentUserIdForViewer(userId, viewerId),
        getEdits: (row) => editsByTarget.get(row.getId()) ?? [],
      }),
    });
    if (arrival || [...touched].some((id) => held?.has(id))) refresh();
  };
  const touch = (id: string) => {
    if (!held) touched.add(id);
    else if (held.has(id)) refresh();
  };
  const onRevision = (event: MatrixEvent) => {
    const roomId = event.getRoomId();
    if (!roomId) return;
    const ids = threads.get(roomId);
    if (event.isRedaction()) {
      if (!ids && !displayed?.rooms.has(roomId)) return;
      const redacts: unknown = event.getContent().redacts;
      const id = event.getAssociatedId() ?? (typeof redacts === 'string' ? redacts : undefined);
      if (!id || redactions.has(id)) return;
      const relevant = held?.has(id) || displayed?.rows.has(id);
      if (held && !relevant) return;
      redactions.set(id, event);
      if (relevant) refresh({ clear: true });
      return;
    }
    if (!ids) return;
    const relation = event.getRelation();
    if (relation?.rel_type === RelationType.Replace && relation.event_id) {
      const id = relation.event_id;
      const content = event.getOriginalContent();
      const run = getAiRunInfo(content);
      const edits = editsByTarget.get(id);
      const target = (held ?? displayed?.rows)?.get(id);
      const previous = target && resolveMessageEdits(target, edits ?? []).content;
      const prior = previous && getAiRunInfo(previous);
      const stream = readOwnStreamStatus(content);
      const unknown = stream === 'streaming' && previous && unknownRunAmounts(prior, previous);
      if (
        TERMINAL_STREAM_STATUSES.has(stream ?? '') ||
        run?.status !== undefined ||
        run?.costUnknown !== undefined ||
        edits?.some(isUnreadableYet) ||
        (target && isUnreadableYet(event)) ||
        (prior && (run ? hasAmounts(prior) && !hasAmounts(run) : !edits)) ||
        (unknown && (unknown.cost || unknown.usage))
      )
        touch(id);
    } else if ([...ids].some((id) => isThreadHistoryEvent(event, id))) {
      if (held) refresh();
      else arrival = true;
    }
  };
  const onEvent = (event: MatrixEvent) => {
    if (!event.isEncrypted() || !event.isRelation(RelationType.Replace)) onRevision(event);
  };
  const onDecrypted = (event: MatrixEvent) => {
    const copy = held?.get(event.getId());
    if (copy && isUnreadableYet(event)) return;
    if (copy && (event === copy || isUnreadableYet(copy))) refresh();
    else if (event.isRelation(RelationType.Replace)) onRevision(event);
  };
  const onReset = (changedRoom: Room | undefined) => {
    if (changedRoom && threads.has(changedRoom.roomId)) refresh();
  };
  const onMembership = (changedRoom: Room) => {
    const { roomId } = changedRoom;
    if (roomId !== room.roomId && (threads.has(roomId) || displayed?.rooms.has(roomId)))
      refresh({ clear: !isJoinedRoom(changedRoom) });
  };
  const onDeleteRoom = (id: string) => {
    if (threads.has(id) || displayed?.rooms.has(id)) refresh({ clear: true });
  };
  mx.on(ClientEvent.Event, onEvent);
  mx.on(RoomEvent.Redaction, onEvent);
  mx.on(RoomEvent.TimelineReset, onReset);
  mx.on(ClientEvent.Room, onMembership);
  mx.on(ClientEvent.DeleteRoom, onDeleteRoom);
  mx.on(RoomEvent.MyMembership, onMembership);
  mx.on(MatrixEventEvent.Decrypted, onDecrypted);
  lifetime.addEventListener(
    'abort',
    () => {
      read?.abort();
      mx.off(ClientEvent.Event, onEvent);
      mx.off(RoomEvent.Redaction, onEvent);
      mx.off(RoomEvent.TimelineReset, onReset);
      mx.off(ClientEvent.Room, onMembership);
      mx.off(ClientEvent.DeleteRoom, onDeleteRoom);
      mx.off(RoomEvent.MyMembership, onMembership);
      mx.off(MatrixEventEvent.Decrypted, onDecrypted);
    },
    { once: true }
  );
  publish({ status: 'loading' });
  void load();
};
