import { useEffect, useMemo, useRef } from 'react';
import { EventStatus, RelationType, type MatrixEvent } from 'matrix-js-sdk';
import { useForceUpdate } from '../lib/hooks/useForceUpdate';
import { isMindroomAgentUserId } from '../matrix/protocol/agentIdentity';
import {
  MODEL_RESULT,
  MODEL_SELECTION,
  MODEL_TIMEOUT,
  parseModelSelectionResult,
  type ModelSelectionResult,
} from '../models/modelProtocol';

/** A thread's pending or applied model change, as its one line shows it. */
export type ModelChange = {
  /** The command, whose own row hides once applied. */
  command: MatrixEvent;
  pending?: true;
  operation: 'set' | 'reset';
  /** The reference a set chose, `key` or `key@level`; a reset names none. */
  model?: string;
  /** Who sent the command. */
  senderId: string;
  threadId: string;
  /** Only the runtime selected by the picker or named by the result can supply the model label. */
  runtimeUserId?: string;
  runtimeDeviceId?: string;
};

/**
 * One line at the local echo while pending, then at the acknowledgement, with the command hidden.
 */
export type ModelChangePlan = {
  hiddenEventIds: ReadonlySet<string>;
  byMarkerId: ReadonlyMap<string, ModelChange>;
  nextExpiry?: number;
};

export const NO_MODEL_CHANGES: ModelChangePlan = {
  hiddenEventIds: new Set(),
  byMarkerId: new Map(),
};

/**
 * The root of the thread a message is in by the relation the event itself was sent with, which no
 * edit of it carries; undefined for a root.
 */
const threadRootOf = (event: MatrixEvent): string | undefined => {
  const relation = event.getWireContent()['m.relates_to'];
  return relation?.rel_type === RelationType.Thread ? relation.event_id : undefined;
};

/** What a typed `!model <arg>` or `/model <arg>` names, as MindRoom's command parser reads it. */
const TYPED_MODEL_COMMAND = /^[!/]model[^\S\n]+(\S[^\n]*)$/i;
const RESET_ARGUMENTS = new Set(['reset', 'clear']);
const LIST_ARGUMENTS = new Set(['list', 'show']);
const argumentOf = (content: Record<string, unknown>) =>
  content.msgtype === 'm.text' && typeof content.body === 'string'
    ? TYPED_MODEL_COMMAND.exec(content.body.trim())?.[1]?.trim()
    : undefined;

// The SDK keeps the local event object when it substitutes the server ID and local timestamp.
const pendingExpiries = new WeakMap<MatrixEvent, number>();

type CommandSelection = {
  operation?: unknown;
  model?: unknown;
  runtime_user_id?: unknown;
  runtime_device_id?: unknown;
};

/**
 * Whether a message, as its row shows it, is the change `result` says was applied and
 * nothing else: its text is the command with its one argument (the model's exact reference for a
 * set, `reset` or `clear` for a reset; a model with one of those names is a set, as the backend
 * decides). A picker's structured command must agree with the result's change and runtime,
 * even when a text-only edit no longer carries the structured content.
 */
const isAppliedCommand = (
  command: MatrixEvent,
  content: Record<string, unknown>,
  result: ModelSelectionResult
) => {
  for (const version of [command.getOriginalContent<Record<string, unknown>>(), content]) {
    if (!(MODEL_SELECTION in version)) continue;
    const selection = version[MODEL_SELECTION] as CommandSelection | null;
    if (
      selection?.operation !== result.operation ||
      selection.model !== result.model ||
      selection.runtime_user_id !== result.runtime_user_id ||
      selection.runtime_device_id !== result.runtime_device_id
    )
      return false;
  }
  const argument = argumentOf(content);
  if (argument === undefined) return false;
  return result.operation === 'set'
    ? argument === result.model
    : RESET_ARGUMENTS.has(argument.toLowerCase());
};

const pendingChange = (
  command: MatrixEvent,
  senderId: string,
  content: Record<string, unknown>
) => {
  const threadId = threadRootOf(command);
  const argument = argumentOf(content);
  const original = command.getOriginalContent<Record<string, unknown>>();
  if (!threadId || !argument || argument !== argumentOf(original)) return undefined;
  const selection = original[MODEL_SELECTION] as CommandSelection | undefined;
  if (!selection && LIST_ARGUMENTS.has(argument.toLowerCase())) return undefined;
  const operation =
    selection?.operation ?? (RESET_ARGUMENTS.has(argument.toLowerCase()) ? 'reset' : 'set');
  if (operation !== 'set' && operation !== 'reset') return undefined;
  return {
    command,
    pending: true,
    operation,
    model: operation === 'set' ? argument : undefined,
    senderId,
    threadId,
    runtimeUserId:
      typeof selection?.runtime_user_id === 'string' ? selection.runtime_user_id : undefined,
    runtimeDeviceId:
      typeof selection?.runtime_device_id === 'string' ? selection.runtime_device_id : undefined,
  } satisfies ModelChange;
};

/**
 * Which model changes of `events` (an open thread's rows) show as one line. A change counts when
 * every part of it is proven by the events themselves, never by what a reply's text says:
 *
 * - a trusted account sent the acknowledgement (the room's binding or a joined account from
 *   its roster, excluding ignored accounts), and it is not redacted;
 * - its content, as its row shows it (`getContent`, which counts only the sender's own edits),
 *   holds an applied result (`parseModelSelectionResult`) for this room, for the thread the event
 *   itself was sent in, in the sender's own name;
 * - the command the result names is among `events`: a message in that thread (not its root), not
 *   redacted, from a sender who is neither ignored nor a MindRoom account (in the trusted set
 *   or named like an agent), and answered encrypted when it was encrypted. An agent may send
 *   the command for somebody else, whom the line could not name;
 * - that message, as its row shows it, is that change (`isAppliedCommand`).
 *
 * Only this client's fresh local echoes can show a pending line. A matching rejection or
 * a trusted plain reply (older backend, or a failed typed command) restores the raw command.
 * Other replies and commands keep their rows, including pairs where either row must stay as it is
 * (`keeps`): one the route or a jump opened, one a plugin hides, or one a fork links to.
 */
export const planModelChanges = ({
  events,
  getContent,
  trustedAccountIds,
  ignored,
  keeps,
  viewerId,
  now = Date.now(),
}: {
  events: readonly MatrixEvent[];
  getContent: (event: MatrixEvent) => Record<string, unknown>;
  trustedAccountIds: ReadonlySet<string>;
  ignored: ReadonlySet<string>;
  keeps: (eventId: string) => boolean;
  viewerId?: string;
  now?: number;
}): ModelChangePlan => {
  if (trustedAccountIds.size === 0) return NO_MODEL_CHANGES;
  const pending = new Map<string, { change: ModelChange; expiresAt: number }>();
  if (
    viewerId &&
    !ignored.has(viewerId) &&
    !trustedAccountIds.has(viewerId) &&
    !isMindroomAgentUserId(viewerId)
  ) {
    for (const command of events) {
      const id = command.getId();
      if (
        !id ||
        command.getSender() !== viewerId ||
        !command.getTxnId() ||
        command.getType() !== 'm.room.message' ||
        command.isRedacted() ||
        command.status === EventStatus.NOT_SENT ||
        command.status === EventStatus.CANCELLED ||
        keeps(id)
      )
        continue;
      const existingExpiry = pendingExpiries.get(command);
      if (existingExpiry === undefined && !command.status) continue;
      const expiresAt = existingExpiry ?? now + MODEL_TIMEOUT;
      if (expiresAt <= now) continue;
      const change = pendingChange(command, viewerId, getContent(command));
      if (!change) continue;
      if (existingExpiry === undefined) pendingExpiries.set(command, expiresAt);
      pending.set(id, { change, expiresAt });
    }
  }
  // Every version of an acknowledgement carries the result, so the cheap read of the first finds them.
  const acks = events.filter((event) => {
    const sender = event.getSender();
    return (
      (MODEL_RESULT in event.getOriginalContent() || (pending.size > 0 && !!event.replyEventId)) &&
      !event.isRedacted() &&
      !!sender &&
      trustedAccountIds.has(sender) &&
      !ignored.has(sender)
    );
  });
  if (acks.length === 0 && pending.size === 0) return NO_MODEL_CHANGES;
  const byId = new Map(events.map((event) => [event.getId(), event]));
  const hiddenEventIds = new Set<string>();
  const byMarkerId = new Map<string, ModelChange>();
  acks.forEach((ack) => {
    if (!(MODEL_RESULT in ack.getOriginalContent())) {
      const replyId = ack.replyEventId;
      const change = replyId ? pending.get(replyId)?.change : undefined;
      if (
        replyId &&
        change &&
        ack.getType() === 'm.room.message' &&
        ack.getRoomId() === change.command.getRoomId() &&
        threadRootOf(ack) === change.threadId &&
        !ack.getWireContent()['m.relates_to']?.is_falling_back &&
        (!change.command.isEncrypted() || ack.isEncrypted()) &&
        (!change.runtimeUserId || change.runtimeUserId === ack.getSender())
      )
        pending.delete(replyId);
      return;
    }
    const ackId = ack.getId();
    const ackContent = getContent(ack);
    const result = parseModelSelectionResult(ackContent[MODEL_RESULT]);
    if (
      !ackId ||
      !result ||
      !result.thread_id ||
      result.room_id !== ack.getRoomId() ||
      result.thread_id !== threadRootOf(ack) ||
      result.runtime_user_id !== ack.getSender() ||
      result.command_event_id === ackId ||
      hiddenEventIds.has(result.command_event_id)
    )
      return;
    const command = byId.get(result.command_event_id);
    const senderId = command?.getSender();
    if (
      !command ||
      !senderId ||
      command.getType() !== 'm.room.message' ||
      command.isRedacted() ||
      command.getRoomId() !== result.room_id ||
      ignored.has(senderId) ||
      trustedAccountIds.has(senderId) ||
      isMindroomAgentUserId(senderId) ||
      (command.isEncrypted() && !ack.isEncrypted()) ||
      threadRootOf(command) !== result.thread_id ||
      !isAppliedCommand(command, getContent(command), result)
    )
      return;
    pending.delete(result.command_event_id);
    if (result.status !== 'applied' || keeps(ackId) || keeps(result.command_event_id)) return;
    hiddenEventIds.add(result.command_event_id);
    byMarkerId.set(ackId, {
      command,
      operation: result.operation,
      model: result.model,
      senderId,
      threadId: result.thread_id,
      runtimeUserId: result.runtime_user_id,
      runtimeDeviceId: result.runtime_device_id,
    });
  });
  let nextExpiry: number | undefined;
  for (const [id, { change, expiresAt }] of pending) {
    byMarkerId.set(id, change);
    nextExpiry = Math.min(expiresAt, nextExpiry ?? expiresAt);
  }
  return byMarkerId.size === 0 ? NO_MODEL_CHANGES : { hiddenEventIds, byMarkerId, nextExpiry };
};

/** Whether two plans draw the same: the timeline keeps the older, so its rows do not redraw. */
export const sameModelChangePlan = (a: ModelChangePlan, b: ModelChangePlan): boolean =>
  a.nextExpiry === b.nextExpiry &&
  a.byMarkerId.size === b.byMarkerId.size &&
  [...a.byMarkerId].every(([id, change]) => {
    const other = b.byMarkerId.get(id);
    return (
      !!other &&
      other.command === change.command &&
      other.pending === change.pending &&
      other.operation === change.operation &&
      other.model === change.model &&
      other.threadId === change.threadId &&
      other.runtimeUserId === change.runtimeUserId &&
      other.runtimeDeviceId === change.runtimeDeviceId
    );
  });

/** The caller changes its input when the rows change; an equivalent plan keeps its identity. */
export const useModelChangePlan = (
  input: Parameters<typeof planModelChanges>[0]
): ModelChangePlan => {
  const last = useRef(NO_MODEL_CHANGES);
  const [clockTick, tick] = useForceUpdate();
  const plan = useMemo(() => {
    void clockTick;
    const plan = planModelChanges(input);
    if (!sameModelChangePlan(plan, last.current)) last.current = plan;
    return last.current;
  }, [input, clockTick]);
  useEffect(() => {
    const deadline = plan.nextExpiry;
    if (deadline === undefined) return undefined;
    let timer = setTimeout(
      function wake() {
        const remaining = deadline - Date.now();
        if (remaining > 0) timer = setTimeout(wake, remaining);
        else tick();
      },
      Math.max(0, deadline - Date.now())
    );
    return () => clearTimeout(timer);
  }, [plan.nextExpiry, tick]);
  return plan;
};
