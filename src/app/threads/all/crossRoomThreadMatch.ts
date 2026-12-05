import {
  threadFreeTextTerms,
  threadRecordHasMatrixUserId,
  threadRecordSearchNames,
  threadRecordSearchText,
} from '../../event-store/threads/threadFreeText';
import type { DslTextFilter } from '../../event-store/threads/threadCrossRoomFilters';
import {
  matchesTriState,
  type ThreadFilterState,
} from '../../event-store/threads/roomThreadOverviewModel';
import { matchesThreadTimeFilter } from '../../event-store/threads/threadRecordOverview';
import {
  collectThreadPeopleIds,
  getThreadRecordPeopleIds,
  isAgentThread,
} from '../../event-store/threads/threadPeopleFilter';
import { isWaitingOnYou } from '../../event-store/threads/threadWorkflow';
import { getMxIdLocalPart } from '../../matrix/matrix';
import { getMemberDisplayName } from '../../matrix/room';
import {
  normalizeThreadSearchText,
  type CrossRoomThreadIndexEntry,
} from '../cross-room/crossRoomThreadIndex';
import type { ThreadSignals } from '../cross-room/threadSignals';
import type { ThreadRoomItem } from './roomCatalog';

const normalizeRoomTerm = (value: string) => normalizeThreadSearchText(value).replace(/^#/, '');
export type ThreadSearchRoom = Pick<ThreadRoomItem, 'name'> &
  Partial<Pick<ThreadRoomItem, 'kind' | 'room' | 'searchNames'>>;

const compileTerms = (terms: DslTextFilter[] | undefined, normalize = normalizeThreadSearchText) =>
  (terms ?? [])
    .map(({ state, value }) => ({ state, value: normalize(value) }))
    .filter(({ value }) => value);

const matchesTerms = (terms: readonly DslTextFilter[], values: readonly string[]): boolean =>
  terms.every(({ state, value }) =>
    matchesTriState(
      values.some((candidate) => candidate.includes(value)),
      state
    )
  );

export const createCrossRoomThreadMatcher = ({
  state,
  now,
  roomsById,
  viewerUserId,
  userDisplayName,
  signalsOf,
}: {
  state: ThreadFilterState;
  now: number;
  roomsById: ReadonlyMap<string, ThreadSearchRoom>;
  viewerUserId?: string;
  userDisplayName?: (userId: string) => string | undefined;
  signalsOf?: (entry: CrossRoomThreadIndexEntry) => ThreadSignals | undefined;
}) => {
  let wakeTs: number | undefined;
  const wakeAt = (ts: number) => {
    if (ts > now && (wakeTs === undefined || ts < wakeTs)) wakeTs = ts;
  };
  const searchTokens = threadFreeTextTerms(state.freeText);
  const inTerms = compileTerms(state.inTerms, normalizeRoomTerm);
  const fromTerms = compileTerms(state.fromTerms);
  const searchNames = fromTerms.some(({ value }) => value !== 'me');
  const waiting = state.waiting ?? 'any';
  const dm = state.dm ?? 'any';
  const agent = state.agent ?? 'any';
  const filterRooms = inTerms.length > 0 || dm !== 'any';
  const roomMatches = new Map<string, boolean>();
  const roomDisplayNames = new Map<string, string | undefined>();
  const matchesRoom = (entry: CrossRoomThreadIndexEntry, room?: ThreadSearchRoom): boolean => {
    const known = roomMatches.get(entry.roomId);
    if (known !== undefined) return known;
    const result =
      matchesTriState(room?.kind === 'dm' || room?.kind === 'agent-dm', dm) &&
      (inTerms.length === 0 ||
        matchesTerms(
          inTerms,
          [entry.roomId, room?.name ?? entry.roomName, ...(room?.searchNames ?? [])].map(
            normalizeRoomTerm
          )
        ));
    roomMatches.set(entry.roomId, result);
    return result;
  };

  return {
    active:
      searchTokens.length > 0 ||
      state.time !== undefined ||
      filterRooms ||
      fromTerms.length > 0 ||
      waiting !== 'any' ||
      agent !== 'any',
    matches(entry: CrossRoomThreadIndexEntry) {
      const room = roomsById.get(entry.roomId);
      if (searchTokens.length > 0) {
        const roomName = room?.name ?? entry.roomName;
        const roomDisplayName = (id: string) => {
          if (!room?.room) return undefined;
          const key = `${entry.roomId}\u0000${id}`;
          if (!roomDisplayNames.has(key))
            roomDisplayNames.set(key, getMemberDisplayName(room.room, id));
          return roomDisplayNames.get(key);
        };
        const names = threadRecordSearchNames(
          entry.threadRecord,
          (id) => roomDisplayName(id) ?? userDisplayName?.(id),
          entry.rootSenderId
        );
        // Room member profiles can arrive without rebuilding the index entry.
        const text = threadRecordHasMatrixUserId(entry.threadRecord)
          ? threadRecordSearchText(entry.threadRecord, roomDisplayName)
          : entry.searchableText;
        const haystack = normalizeThreadSearchText(`${text} ${roomName} ${names.join(' ')}`);
        if (!searchTokens.every((token) => haystack.includes(token))) return false;
      }
      if (filterRooms && !matchesRoom(entry, room)) return false;
      if (!matchesThreadTimeFilter(entry.lastActivityTs || undefined, state.time, now))
        return false;
      if (agent !== 'any' || fromTerms.length > 0) {
        const people = collectThreadPeopleIds(
          entry.rootSenderId,
          getThreadRecordPeopleIds(entry.threadRecord)
        );
        if (!matchesTriState(isAgentThread(people, viewerUserId, room?.kind === 'agent-dm'), agent))
          return false;
        if (fromTerms.length > 0) {
          const { lastSenderId, lastSenderDisplayName } = entry.threadRecord.presentation;
          const names = searchNames
            ? people
                .flatMap((id) => [
                  id,
                  getMxIdLocalPart(id),
                  room?.room?.getMember?.(id)?.name,
                  userDisplayName?.(id),
                  id === lastSenderId ? lastSenderDisplayName : undefined,
                ])
                .filter((name): name is string => !!name)
                .map(normalizeThreadSearchText)
            : [];
          for (const { value, state: mode } of fromTerms) {
            const matches =
              value === 'me'
                ? people.some((id) => id === viewerUserId)
                : names.some((name) => name.includes(value));
            if (!matchesTriState(matches, mode)) return false;
          }
        }
      }
      if (waiting !== 'any') {
        const signals = signalsOf?.(entry);
        if (signals?.waitsUntil !== undefined) wakeAt(signals.waitsUntil);
        if (!matchesTriState(isWaitingOnYou(signals ?? {}, entry), waiting)) return false;
      }
      return true;
    },
    wakeAt,
    nextWakeTs: () => wakeTs,
  };
};
