import type { DslTextFilter } from '../../event-store/threads/threadCrossRoomFilters';
import {
  matchesTriState,
  type ThreadFilterState,
} from '../../event-store/threads/roomThreadOverviewModel';
import { getThreadRecordPeopleIds } from '../../event-store/threads/threadPeopleFilter';
import { isWaitingOnYou } from '../../event-store/threads/threadWorkflow';
import { getMxIdLocalPart } from '../../matrix/matrix';
import { isMindroomAgentUserIdForViewer } from '../../matrix/protocol/agentIdentity';
import {
  normalizeThreadSearchText,
  type CrossRoomThreadIndexEntry,
} from '../cross-room/crossRoomThreadIndex';
import type { ThreadSignals } from '../cross-room/threadSignals';
import type { ThreadRoomItem } from './roomCatalog';

const DAY_MS = 86400e3;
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
  const date = new Date(now);
  const { recency } = state;
  const duration = recency === '7d' ? 7 * DAY_MS : recency === '30d' ? 30 * DAY_MS : undefined;
  const recencyStart =
    recency === 'today'
      ? new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime()
      : duration === undefined
        ? undefined
        : now - duration;
  let wakeTs =
    recency === 'today'
      ? new Date(date.getFullYear(), date.getMonth(), date.getDate() + 1).getTime()
      : undefined;
  const wakeAt = (ts: number) => {
    if (ts > now && (wakeTs === undefined || ts < wakeTs)) wakeTs = ts;
  };
  const inTerms = compileTerms(state.inTerms, normalizeRoomTerm);
  const fromTerms = compileTerms(state.fromTerms);
  const searchNames = fromTerms.some(({ value }) => value !== 'me');
  const waiting = state.waiting ?? 'any';
  const dm = state.dm ?? 'any';
  const agent = state.agent ?? 'any';
  const roomMatches = new Map<string, boolean>();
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
      recencyStart !== undefined ||
      inTerms.length > 0 ||
      fromTerms.length > 0 ||
      waiting !== 'any' ||
      dm !== 'any' ||
      agent !== 'any',
    matches(entry: CrossRoomThreadIndexEntry) {
      const room = roomsById.get(entry.roomId);
      if (!matchesRoom(entry, room)) return false;
      if (recencyStart !== undefined && entry.lastActivityTs < recencyStart) return false;
      if (duration !== undefined) wakeAt(entry.lastActivityTs + duration + 1);
      if (agent !== 'any' || fromTerms.length > 0) {
        const people = [
          ...new Set(
            [entry.rootSenderId, ...getThreadRecordPeopleIds(entry.threadRecord)].filter(
              (id): id is string => !!id
            )
          ),
        ];
        if (
          !matchesTriState(
            room?.kind === 'agent-dm' ||
              people.some((id) => isMindroomAgentUserIdForViewer(id, viewerUserId)),
            agent
          )
        )
          return false;
        if (fromTerms.length > 0) {
          const { lastSenderId, lastSenderDisplayName } = entry.threadRecord.presentation;
          const names = searchNames
            ? people.flatMap((id) =>
                [
                  id,
                  getMxIdLocalPart(id),
                  room?.room?.getMember?.(id)?.name,
                  userDisplayName?.(id),
                  id === lastSenderId ? lastSenderDisplayName : undefined,
                ]
                  .filter((name): name is string => !!name)
                  .map(normalizeThreadSearchText)
              )
            : [];
          if (
            !fromTerms.every(({ value, state: mode }) =>
              matchesTriState(
                value === 'me'
                  ? people.some((id) => id === viewerUserId)
                  : names.some((name) => name.includes(value)),
                mode
              )
            )
          )
            return false;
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
