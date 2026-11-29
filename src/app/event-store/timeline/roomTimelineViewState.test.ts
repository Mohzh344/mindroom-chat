import { describe, expect, it } from 'vitest';
import {
  createDefaultRoomThreadFilterState,
  createDefaultThreadFilterState,
  effectiveIgnoredFilter,
} from '../threads/roomThreadOverviewModel';
import {
  DIRECT_ROOM_TIMELINE_FILTER_STATE,
  NATURAL_ROOM_TIMELINE_FILTER_STATE,
  listedThreadFilterState,
  resolveRoomTimelineViewState,
  THREAD_OVERVIEW_METADATA_CACHE_LIMIT,
} from './roomTimelineViewState';

describe('listedThreadFilterState', () => {
  it('lifts flat exclusions for Later and Done without mutating the stored filter', () => {
    const compact = createDefaultRoomThreadFilterState('compact');
    expect(listedThreadFilterState(compact, true)).toEqual(createDefaultThreadFilterState());
    expect(compact).toMatchObject({ snoozed: 'exclude', resolved: 'exclude' });
    expect(listedThreadFilterState(compact, false)).toBe(compact);
    expect(effectiveIgnoredFilter(listedThreadFilterState(compact, true))).toBe('exclude');
  });

  it('preserves explicit inclusions while lifting the other exclusion', () => {
    const compact = createDefaultRoomThreadFilterState('compact');
    expect(listedThreadFilterState({ ...compact, resolved: 'include' }, true)).toMatchObject({
      resolved: 'include',
      snoozed: 'any',
    });
    expect(listedThreadFilterState({ ...compact, snoozed: 'include' }, true)).toMatchObject({
      resolved: 'any',
      snoozed: 'include',
    });
    const ordinary = createDefaultThreadFilterState();
    expect(listedThreadFilterState(ordinary, true)).toBe(ordinary);
  });
});

describe('resolveRoomTimelineViewState', () => {
  it('keeps the overview controls in compact mode', () => {
    const requested = createDefaultThreadFilterState();

    expect(
      resolveRoomTimelineViewState({
        eventId: '$event',
        focusEventInRoom: true,
        threadFilterState: requested,
        threadId: undefined,
        viewMode: 'compact',
      })
    ).toEqual({
      focusedRoomOverviewRequested: false,
      requestedThreadFilterState: requested,
      showRoomThreadOverviewControls: true,
    });
  });

  it('requests room overview focus for a linked event in threaded mode', () => {
    const requested = createDefaultThreadFilterState();

    expect(
      resolveRoomTimelineViewState({
        eventId: '$event',
        focusEventInRoom: true,
        threadFilterState: requested,
        threadId: undefined,
        viewMode: 'threaded',
      })
    ).toEqual({
      focusedRoomOverviewRequested: true,
      requestedThreadFilterState: requested,
      showRoomThreadOverviewControls: true,
    });
  });

  it('does not request room overview focus inside an active thread', () => {
    const requested = createDefaultThreadFilterState();

    expect(
      resolveRoomTimelineViewState({
        eventId: '$event',
        focusEventInRoom: true,
        threadFilterState: requested,
        threadId: '$thread',
        viewMode: 'threaded',
      })
    ).toMatchObject({
      focusedRoomOverviewRequested: false,
      showRoomThreadOverviewControls: false,
    });
  });

  it('uses neutral filters and hides overview controls in classic mode', () => {
    const requested = {
      ...createDefaultThreadFilterState(),
      freeText: 'needle',
    };

    expect(
      resolveRoomTimelineViewState({
        eventId: undefined,
        focusEventInRoom: false,
        threadFilterState: requested,
        threadId: undefined,
        viewMode: 'classic',
      })
    ).toEqual({
      focusedRoomOverviewRequested: false,
      requestedThreadFilterState: DIRECT_ROOM_TIMELINE_FILTER_STATE,
      showRoomThreadOverviewControls: false,
    });
  });

  it('shows ignored threads only in the direct chronological timeline by default', () => {
    expect(effectiveIgnoredFilter(DIRECT_ROOM_TIMELINE_FILTER_STATE)).toBe('any');
    expect(effectiveIgnoredFilter(NATURAL_ROOM_TIMELINE_FILTER_STATE)).toBe('exclude');
  });

  it('keeps the overview metadata cache limit explicit', () => {
    expect(THREAD_OVERVIEW_METADATA_CACHE_LIMIT).toBe(64);
  });
});
