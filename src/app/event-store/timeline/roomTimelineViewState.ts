import type { ThreadFilterState } from '../threads/roomThreadOverviewModel';
import type { RoomViewMode } from '../../navigation/roomViewMode';

export const NATURAL_ROOM_TIMELINE_FILTER_STATE: ThreadFilterState = {
  resolved: 'any',
  snoozed: 'any',
  streaming: 'any',
  scheduled: 'any',
  unread: 'any',
  idle: 'any',
  sortBy: 'natural',
  sortDirection: 'desc',
  tags: new Map(),
  freeText: '',
  unsupportedQuery: '',
  statusMode: 'and',
};

export const DIRECT_ROOM_TIMELINE_FILTER_STATE: ThreadFilterState = {
  ...NATURAL_ROOM_TIMELINE_FILTER_STATE,
  ignored: 'any',
};

export const THREAD_OVERVIEW_METADATA_CACHE_LIMIT = 64;

/**
 * Later and Done give snoozed and resolved threads a home in sections. Lift the flat-list
 * exclusions only at read time, without clearing the stored choices or lifting explicit inclusions.
 */
export const listedThreadFilterState = (
  state: ThreadFilterState,
  threadSections: boolean
): ThreadFilterState => {
  if (!threadSections || (state.snoozed !== 'exclude' && state.resolved !== 'exclude'))
    return state;
  return {
    ...state,
    snoozed: state.snoozed === 'exclude' ? 'any' : state.snoozed,
    resolved: state.resolved === 'exclude' ? 'any' : state.resolved,
  };
};

export type RoomTimelineViewState = {
  focusedRoomOverviewRequested: boolean;
  requestedThreadFilterState: ThreadFilterState;
  showRoomThreadOverviewControls: boolean;
};

export const resolveRoomTimelineViewState = ({
  eventId,
  focusEventInRoom,
  threadFilterState,
  threadId,
  viewMode,
}: {
  eventId?: string;
  focusEventInRoom?: boolean;
  threadFilterState: ThreadFilterState;
  threadId?: string;
  viewMode: RoomViewMode;
}): RoomTimelineViewState => ({
  focusedRoomOverviewRequested: Boolean(
    !threadId && focusEventInRoom && viewMode === 'threaded' && eventId
  ),
  requestedThreadFilterState:
    viewMode === 'classic' ? DIRECT_ROOM_TIMELINE_FILTER_STATE : threadFilterState,
  showRoomThreadOverviewControls: !threadId && viewMode !== 'classic',
});
