import type { IEvent } from 'matrix-js-sdk';
import { isRecord } from '../../../lib/isRecord';
import { getSameSenderBundledEdit } from '../../../matrix/editEvent';
import { CALL_ROW_KEY } from '../../../matrix/protocol/callRow';
import { isSilentScheduledContent } from '../../../matrix/protocol/silentScheduleRun';
import { openCacheStore } from './cacheStoreDb';
import { runScopedCursor, yieldMacrotask } from './cacheStoreEvents';
import { hasUnsavedRoomCacheGap } from './cacheStoreGap';
import { readRoomOfflineProgress } from './cacheStoreMeta';
import {
  isOtherRoomEvent,
  isRawLocalEchoEventPublic,
  type CursorAnchor,
} from './cacheStoreNormalize';
import { ROOM_SCOPE } from './cacheStoreSchema';

export const hasBundledThreadReplies = (unsigned: IEvent['unsigned'] | undefined): boolean => {
  const thread = unsigned?.['m.relations']?.['m.thread'];
  if (!thread || typeof thread !== 'object') return false;
  return typeof thread.count !== 'number' || thread.count > 0 || !!thread.latest_event;
};

export const isConfirmedRoomRawEvent = (
  raw: Partial<IEvent>,
  roomId: string
): raw is Partial<IEvent> & Pick<IEvent, 'event_id'> =>
  typeof raw.event_id === 'string' &&
  raw.event_id.length > 0 &&
  raw.state_key === undefined &&
  !isRawLocalEchoEventPublic(raw) &&
  (raw.room_id === undefined || typeof raw.room_id === 'string') &&
  !isOtherRoomEvent(raw, roomId);

/** Shared by the room-scope cursor and the filtered history reader, before SDK mapping. */
export const isRawStandaloneRootCandidate = (
  raw: Partial<IEvent>,
  roomId: string
): raw is Partial<IEvent> & Pick<IEvent, 'event_id'> => {
  const relation = raw.content?.['m.relates_to']?.rel_type;
  const replacement = getSameSenderBundledEdit(raw)?.content?.['m.new_content'];
  const content = isRecord(replacement) ? replacement : raw.content;
  const unmarkedNotice =
    content?.msgtype === 'm.notice' &&
    content['io.mindroom.conversation'] !== true &&
    !content[CALL_ROW_KEY];
  return (
    ((raw.type === 'm.room.message' && !unmarkedNotice) || raw.type === 'm.room.encrypted') &&
    !isSilentScheduledContent(raw.content) &&
    !raw.unsigned?.redacted_because &&
    !hasBundledThreadReplies(raw.unsigned) &&
    relation !== 'm.thread' &&
    relation !== 'm.replace' &&
    isConfirmedRoomRawEvent(raw, roomId)
  );
};

export const MAX_STANDALONE_ROOTS = 2_000;

export const loadCachedStandaloneRootsForRoom = async ({
  sessionId,
  roomId,
  maxRoots = MAX_STANDALONE_ROOTS,
  before,
  signal,
}: {
  sessionId: string;
  roomId: string;
  maxRoots?: number;
  before?: CursorAnchor | undefined;
  signal?: AbortSignal;
}) => {
  if (!(await openCacheStore(sessionId))) return undefined;
  const events: (Partial<IEvent> & Pick<IEvent, 'event_id'>)[] = [];
  let nextBefore = before;
  let hasGap = false;
  /* eslint-disable no-await-in-loop -- Release IndexedDB between bounded room-scope pages. */
  while (!signal?.aborted && events.length < maxRoots) {
    const page = await runScopedCursor({
      sessionId,
      roomId,
      scope: ROOM_SCOPE,
      limit: 128,
      ...(nextBefore ? { upperBound: nextBefore } : {}),
      shouldSkip: () => false,
    });
    if (signal?.aborted) return undefined;
    hasGap = !!page.meta?.tailDiscontinuity;
    const candidates = page.events.filter((raw) => isRawStandaloneRootCandidate(raw, roomId));
    const available = maxRoots - events.length;
    events.push(...candidates.slice(0, available));
    const pageTail = page.events.at(-1);
    const last = candidates.length >= available ? candidates[available - 1] : pageTail;
    nextBefore =
      last && (page.hasMoreBefore || last !== pageTail)
        ? { ts: last.origin_server_ts, eventId: last.event_id }
        : undefined;
    if (!nextBefore || events.length >= maxRoots) break;
    await yieldMacrotask();
  }
  /* eslint-enable no-await-in-loop */
  if (signal?.aborted) return undefined;
  const offline = await readRoomOfflineProgress(sessionId, roomId);
  return signal?.aborted
    ? undefined
    : {
        events,
        nextBefore,
        offline,
        hasGap: hasGap || hasUnsavedRoomCacheGap(sessionId, roomId),
      };
};
