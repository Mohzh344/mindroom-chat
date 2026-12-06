import type { MatrixEvent, Room } from 'matrix-js-sdk';
import {
  getBundledThreadPreviews,
  getThreadPreviewRevisionTs,
} from '../../event-store/threads/threadBundledPreviews';
import type { ThreadParticipantViewModel } from '../../event-store/threads/types';
import { isRecord } from '../../lib/isRecord';
import { getThreadSummaryReply } from '../../matrix/client/unopenedThreadEdits';
import { getMxIdServer } from '../../matrix/matrix';
import {
  AGENT_USERNAME_PREFIX,
  isMindroomAgentUserId,
  isMindroomOwnerUserId,
} from '../../matrix/protocol/agentIdentity';
import { getAiRunInfo } from '../../matrix/protocol/aiRun';
import { THREAD_MODEL_KEY } from '../../matrix/protocol/threadModel';
import { getEditedEvent, getLatestMessageContent } from '../../matrix/room';
import type { RoomCatalog } from '../../models/modelCatalogStorage';
import {
  findCatalogModelEntry,
  MODEL_RESULT,
  parseModelSelectionResult,
  splitModelReference,
} from '../../models/modelProtocol';
import type { useRoomModels } from '../../models/useRoomModels';

type Model = ThreadParticipantViewModel['model'];
const modelIcon = (rawProvider?: string, rawId?: string): Model => {
  const provider = rawProvider?.trim() || undefined;
  const id = rawId?.trim() || undefined;
  return provider || id ? { provider, id } : undefined;
};

const catalogEntry = (catalog: RoomCatalog, reference: string) => {
  const { key } = splitModelReference(reference);
  return catalog.models.find((model) => model.key === key);
};

const catalogModel = (catalog: RoomCatalog, reference: string): Model => {
  const entry = catalogEntry(catalog, reference);
  return modelIcon(entry?.provider, entry?.id);
};

const inheritedBy = ({ inherited, runtime }: RoomCatalog, userId: string) =>
  inherited.find(({ user_id }) => user_id === userId) ??
  inherited.find(
    ({ entity, user_id }) =>
      !user_id && userId === `@${AGENT_USERNAME_PREFIX}${entity}:${getMxIdServer(runtime.userId)}`
  );
const manages = (catalog: RoomCatalog, userId: string) =>
  catalog.agentUserIds.includes(userId) || inheritedBy(catalog, userId) !== undefined;

type Signal = { ts: number; order: number; model?: Model; reset?: true };
const newer = (candidate: Signal, previous?: Signal): boolean =>
  !previous ||
  candidate.ts > previous.ts ||
  (candidate.ts === previous.ts && candidate.order > previous.order);

/** Read only what the SDK room and the model controller already know. */
export const resolveCompactThreadParticipantModels = (
  room: Room,
  rootId: string,
  root: MatrixEvent | undefined,
  participantIds: readonly string[],
  currentUserId: string | undefined,
  roomModels?: ReturnType<typeof useRoomModels>
): Model[] => {
  const participants = new Set(participantIds.filter((userId) => userId !== currentUserId));
  if (!participants.size) return [];
  const catalogs = roomModels?.catalogs ?? [];
  const overrides = (roomModels?.threadOverrides(rootId) ?? []).flatMap(
    ({ runtimeId, override }) => {
      const catalog = catalogs.find(({ runtime }) => runtime.id === runtimeId);
      return catalog ? [{ catalog, override }] : [];
    }
  );
  const pinned: unknown = root?.getOriginalContent()[THREAD_MODEL_KEY];
  const rootCatalog =
    currentUserId && isRecord(pinned) && pinned.version === 1 && root?.getSender() === currentUserId
      ? catalogs.find(
          ({ runtime }) =>
            runtime.userId === pinned.runtime_user_id &&
            runtime.deviceId === pinned.runtime_device_id
        )
      : undefined;
  const thread = room.getThread(rootId);
  const events = thread?.events ?? [];
  let eventsById: Map<string, MatrixEvent> | undefined;
  const summaries = new Map<string, MatrixEvent>();
  for (const event of [getBundledThreadPreviews(room, root).reply, getThreadSummaryReply(thread)]) {
    const id = event?.getId();
    if (!event || !id || event.isRedacted()) continue;
    const previous = summaries.get(id);
    if (!previous || getThreadPreviewRevisionTs(event) >= getThreadPreviewRevisionTs(previous))
      summaries.set(id, event);
  }
  const replies = new Map<string, Signal>();
  const selections = new Map<RoomCatalog, Signal>();
  const read = (event: MatrixEvent, order: number, isRoot = false) => {
    const id = isRoot ? rootId : event.getId();
    const sender = event.getSender?.();
    if (!id || !sender || (isRoot && !participants.has(sender)) || event.isRedacted()) return;
    if (!isRoot) {
      const relation = event.getRelation();
      if (id === rootId || relation?.rel_type !== 'm.thread' || relation.event_id !== rootId)
        return;
    }
    const stamp = { ts: event.getTs(), order };
    const content = event.getOriginalContent();
    if (!isRoot && MODEL_RESULT in content) {
      if (!currentUserId || !catalogs.some((catalog) => newer(stamp, selections.get(catalog))))
        return;
      const result = parseModelSelectionResult(content[MODEL_RESULT]);
      if (
        result?.status !== 'applied' ||
        result.room_id !== room.roomId ||
        result.thread_id !== rootId ||
        result.runtime_user_id !== sender
      )
        return;
      // Discovery only tells us which agents this viewer can address. Do not extrapolate
      // that to another sender's command, or to a bundled result without its requester.
      if (!eventsById) {
        eventsById = new Map();
        for (const loaded of events) {
          const loadedId = loaded.getId();
          if (loadedId) eventsById.set(loadedId, loaded);
        }
      }
      const command = eventsById.get(result.command_event_id);
      const commandRelation = command?.getRelation();
      if (
        !command ||
        command.isRedacted() ||
        command.getSender() !== currentUserId ||
        commandRelation?.rel_type !== 'm.thread' ||
        commandRelation.event_id !== rootId ||
        (command.isEncrypted() && !event.isEncrypted())
      )
        return;
      const catalog =
        catalogs.find(
          ({ runtime }) =>
            runtime.userId === sender &&
            runtime.deviceId === result.runtime_device_id &&
            (!event.isEncrypted() || event.getSenderKey() === runtime.curveKey)
        ) ?? catalogs.find((entry) => entry.runtime.userId !== sender && manages(entry, sender));
      if (!catalog || !newer(stamp, selections.get(catalog))) return;
      selections.set(
        catalog,
        result.operation === 'reset'
          ? { ...stamp, reset: true }
          : { ...stamp, model: result.model ? catalogModel(catalog, result.model) : undefined }
      );
      return;
    }
    if (!participants.has(sender) || !newer(stamp, replies.get(sender))) return;
    const timelineSet =
      (isRoot ? room.getUnfilteredTimelineSet?.() : undefined) ?? thread?.timelineSet;
    const edit = getEditedEvent(id, event, timelineSet);
    const edited = edit && getAiRunInfo(getLatestMessageContent(event, edit));
    const run =
      edited?.modelProvider || edited?.modelId || edited?.modelConfig
        ? edited
        : getAiRunInfo(content);
    const model = modelIcon(run?.modelProvider, run?.modelId);
    const config = run?.modelConfig;
    if (!model && !config) return;
    // An edit can change which model a reply names, but is not a new reply after a reset.
    replies.set(sender, {
      ...stamp,
      model:
        model ??
        (config
          ? catalogs
              .filter((catalog) => manages(catalog, sender))
              .map((catalog) => catalogModel(catalog, config))
              .find(Boolean)
          : undefined),
    });
  };
  for (let order = events.length - 1; order >= 0; order -= 1) {
    const event = events[order]!;
    const id = event.getId();
    const summary = id ? summaries.get(id) : undefined;
    if (id) summaries.delete(id);
    const useSummary =
      summary &&
      !event.isRedacted() &&
      getThreadPreviewRevisionTs(summary) > getThreadPreviewRevisionTs(event);
    read(useSummary ? summary : event, order);
  }
  summaries.forEach((event) => read(event, -1));
  if (root) read(root, -2, true);

  return participantIds.map((userId) => {
    if (!participants.has(userId)) return undefined;
    const reply = replies.get(userId);
    if (
      !reply &&
      (!isMindroomAgentUserId(userId) || isMindroomOwnerUserId(userId)) &&
      !catalogs.some((catalog) => catalog.inherited.some(({ user_id }) => user_id === userId))
    )
      return undefined;

    const live = overrides.find(({ catalog }) => manages(catalog, userId));
    if (live) return catalogModel(live.catalog, live.override);
    let latest = reply;
    selections.forEach((signal, catalog) => {
      if (manages(catalog, userId) && newer(signal, latest)) latest = signal;
    });
    if (latest && !latest.reset) return latest.model;
    if (
      !latest &&
      rootCatalog &&
      manages(rootCatalog, userId) &&
      isRecord(pinned) &&
      typeof pinned.model === 'string'
    ) {
      const entry = findCatalogModelEntry(rootCatalog.models, pinned.model);
      if (entry) return modelIcon(entry.provider, entry.id);
      if (!catalogEntry(rootCatalog, pinned.model)) return undefined;
      // A known key with an unsupported level cannot override the inherited default.
    }
    const reference = roomModels?.roomModel;
    for (const catalog of catalogs) {
      const inherited = inheritedBy(catalog, userId);
      if (!inherited && !catalog.agentUserIds.includes(userId)) continue;
      // Runtimes that do not offer the room's chosen key keep their own default.
      const roomEntry = reference ? findCatalogModelEntry(catalog.models, reference) : undefined;
      if (roomEntry) return modelIcon(roomEntry.provider, roomEntry.id);
      if (inherited && inherited.source !== 'room') {
        const model = catalogModel(catalog, inherited.model);
        if (model) return model;
      }
    }
    return undefined;
  });
};
