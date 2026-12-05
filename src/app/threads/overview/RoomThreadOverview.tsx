import { useCallback, useEffect, useRef, useState, type Ref } from 'react';
import { Box, Text, Tooltip, toRem } from 'folds';
import { TooltipProvider } from '../../ui/directional';
import { useTranslation } from 'react-i18next';
import {
  IconCheck,
  IconLock,
  IconLockOpen,
  IconRobot,
  IconUser,
  type Icon,
} from '@tabler/icons-react';
import classNames from 'classnames';
import { useLiquidGlass } from '../../ui/glass/liquid/useLiquidGlass';
import { iconSizeStyle } from '../../ui/iconSize';
import * as css from './RoomThreadOverview.css';
import type { StaleCleanupAction } from './CompactStaleThreadsDivider';
import { ThreadLayoutPill } from './ThreadLayoutPill';
import { ThreadTimeFilter } from './ThreadTimeFilter';
import { UnifiedFiltersPopover } from './UnifiedFiltersPopover';
import { resolveSelectedPersonLabels, type ThreadPeopleFilterProps } from './ThreadPeopleFilter';
import { ThreadInfoPopover } from './ThreadInfoPopover';
import { ThreadSearchBar, type ThreadSearchBarHandle } from './ThreadSearchBar';
import { ThreadSortControl } from './ThreadSortControl';
import type { CompactThreadLayout } from './compactRoomSections';
import type { RoomsFacet, ThreadFilterView, UpdateThreadFilters } from './threadFilterFacets';
import { useSavedViewsFacet, type SavedViewsControls } from './useSavedViewsFacet';
import type {
  ThreadFilterState,
  ThreadFilterKey,
  StatusCounts,
} from '../../event-store/threads/roomThreadOverviewModel';
import {
  hasActiveThreadFilters,
  hasSearchOnlyThreadFilters,
  showsFilteredEmptyState,
  applyThreadSearchQuery,
  createDefaultRoomThreadFilterState,
  serializeThreadFilterState,
  toggleAgentsOnlyFilter,
} from '../../event-store/threads/roomThreadOverviewModel';
import { serializeThreadFilterQuery } from '../../event-store/threads/threadFilterDsl';

// How long a filter change's summary stays in the live region.
const SPOKEN_SUMMARY_MS = 5_000;
const VISUALLY_HIDDEN = {
  position: 'absolute',
  width: 1,
  height: 1,
  overflow: 'hidden',
  clip: 'rect(0,0,0,0)',
} as const;

export type { ThreadFilterState, ThreadFilterKey };

export type RoomThreadOverviewProps = {
  hasMindroomAgents: boolean;
  crossRoomDsl?: boolean;
  searchResetKey?: number | undefined;
  view?: ThreadFilterView;
  threadCount: number;
  totalThreadCount: number;
  statusCounts?: StatusCounts;
  ignoredCount?: number;
  tagCounts?: Record<string, number>;
  state: ThreadFilterState;
  availableTags: string[];
  isThreadSortFrozen?: boolean;
  onSortDirectionChange: () => void;
  onToggleThreadSortFreeze: () => void;
  onToggleForMe?: () => void;
  showAgentsOnlyToggle?: boolean;
  onReset: () => void;
  onUpdateFilters?: UpdateThreadFilters;
  onAddTag: (tag: string) => void;
  onRemoveTag: (tag: string) => void;
  onSearchQueryChange: (query: string) => void;
  searchRef?: Ref<ThreadSearchBarHandle>;
  onSearchSubmit?: (draft: string) => void;
  onSearchEscape?: (draft: string) => void;
  onSearchToggleCollapse?: () => void;
  roomsFacet?: RoomsFacet;
  peopleFacet?: ThreadPeopleFilterProps;
  savedViewsControls?: SavedViewsControls | undefined;
  layout?: CompactThreadLayout;
  showColumns?: boolean;
  onSelectLayout?: (layout: CompactThreadLayout) => void;
  /** Suppress the inline empty-filter row when the room canvas renders its own empty state. */
  hideEmptyState?: boolean;
  staleCleanup?: StaleCleanupAction;
};

const noop = () => {};

// The Time control owns the committed filter, so it isn't in the serialized search.
// Still include it in draft reconciliation: removing a Time chip must discard its old token.
const searchDraftKey = (query: string, time: ThreadFilterState['time'], resetKey: number) =>
  JSON.stringify([query, time?.kind, time?.days, resetKey]);

/** A filter-bar toggle that shows only its icon on a narrow bar. */
function ThreadBarToggle({
  label,
  hint,
  icon: Glyph,
  on,
  onToggle,
}: {
  label: string;
  hint: string;
  icon: Icon;
  on: boolean;
  onToggle: () => void;
}) {
  return (
    <TooltipProvider
      position="Bottom"
      align="Center"
      tooltip={
        <Tooltip style={{ maxWidth: toRem(220) }}>
          <Text size="T200">{hint}</Text>
        </Tooltip>
      }
    >
      {(triggerRef) => (
        <button
          ref={triggerRef}
          type="button"
          className={classNames(css.SortButton, on && css.SortButtonActive)}
          aria-pressed={on}
          onClick={onToggle}
          aria-label={label}
        >
          <Glyph style={iconSizeStyle(14)} stroke={1.8} aria-hidden="true" />
          <Text size="T200" className={css.BarToggleLabel}>
            {label}
          </Text>
        </button>
      )}
    </TooltipProvider>
  );
}

export function RoomThreadOverview({
  hasMindroomAgents,
  view = 'threads',
  crossRoomDsl = false,
  searchResetKey = 0,
  threadCount,
  totalThreadCount,
  statusCounts,
  ignoredCount = 0,
  tagCounts,
  state,
  availableTags,
  isThreadSortFrozen = false,
  onSortDirectionChange,
  onToggleThreadSortFreeze,
  onToggleForMe,
  showAgentsOnlyToggle = hasMindroomAgents,
  onReset,
  onUpdateFilters = noop,
  onAddTag,
  onRemoveTag,
  onSearchQueryChange,
  searchRef,
  onSearchSubmit,
  onSearchEscape,
  onSearchToggleCollapse,
  roomsFacet,
  peopleFacet,
  savedViewsControls,
  layout = 'list',
  showColumns = false,
  onSelectLayout,
  hideEmptyState = false,
  staleCleanup,
}: RoomThreadOverviewProps) {
  const glassRef = useLiquidGlass<HTMLDivElement>();
  const { t, i18n } = useTranslation();
  const filtersActive = hasActiveThreadFilters(state);
  const defaults = createDefaultRoomThreadFilterState(view);
  const grouped = layout !== 'list';
  const canonicalQueryOf = useCallback(
    (filters: ThreadFilterState) =>
      hasMindroomAgents || crossRoomDsl
        ? serializeThreadFilterQuery(filters, { crossRoom: crossRoomDsl })
        : filters.freeText,
    [crossRoomDsl, hasMindroomAgents]
  );
  const canonicalSearchQuery = canonicalQueryOf(state);
  const personLabels =
    peopleFacet && state.people?.length
      ? resolveSelectedPersonLabels(peopleFacet.rooms ?? [peopleFacet.room], state.people)
      : undefined;
  const searchStateKey = searchDraftKey(canonicalSearchQuery, state.time, searchResetKey);
  const [searchDraft, setSearchDraft] = useState<{
    query: string;
    baseKey: string;
    expectedKey: string;
  }>();
  useEffect(() => {
    setSearchDraft((draft) => {
      if (!draft || draft.baseKey === searchStateKey) return draft;
      return draft.expectedKey === searchStateKey
        ? { ...draft, baseKey: searchStateKey }
        : undefined;
    });
  }, [searchStateKey]);

  const handleSearch = useCallback(
    (query: string) => {
      const next = applyThreadSearchQuery(state, query, hasMindroomAgents, {
        crossRoom: crossRoomDsl,
      });
      setSearchDraft({
        query,
        baseKey: searchStateKey,
        expectedKey: searchDraftKey(canonicalQueryOf(next), next.time, searchResetKey),
      });
      onSearchQueryChange(query);
    },
    [
      canonicalQueryOf,
      crossRoomDsl,
      hasMindroomAgents,
      onSearchQueryChange,
      searchResetKey,
      searchStateKey,
      state,
    ]
  );

  // Ignore an invalidated draft in this render, before chips reconcile keyboard focus.
  const searchQuery =
    searchDraft &&
    (searchDraft.baseKey === searchStateKey || searchDraft.expectedKey === searchStateKey)
      ? searchDraft.query
      : canonicalSearchQuery;
  // Saved views match the visible query even while the list still uses committed filters.
  const savedFacet = useSavedViewsFacet(
    savedViewsControls,
    savedViewsControls && searchQuery !== canonicalSearchQuery
      ? applyThreadSearchQuery(state, searchQuery, hasMindroomAgents, { crossRoom: crossRoomDsl })
      : state,
    view,
    { crossRoomDsl, hasMindroomAgents, grouped }
  );

  const countSummary = filtersActive
    ? t('mindroomUi.threads.roomThreadOverview.showingFilteredThreads', {
        count: threadCount,
        total: totalThreadCount,
      })
    : t('mindroomUi.threads.roomThreadOverview.showingAllThreads', {
        count: threadCount,
      });
  const filterSummary = state.forMe
    ? t('mindroomUi.threads.roomThreadOverview.forMeSummary', { summary: countSummary })
    : countSummary;
  const liveSummary = isThreadSortFrozen
    ? t('mindroomUi.threads.roomThreadOverview.sortLockedSummary', {
        summary: filterSummary,
      })
    : filterSummary;
  // The live region speaks when the person changes the filters or the sort, not each time a
  // message moves the count, and empties again after a while; the summary itself stays readable.
  const filterKey = JSON.stringify([serializeThreadFilterState(state), isThreadSortFrozen, layout]);
  const spokenFilterKey = useRef(filterKey);
  const [spokenSummary, setSpokenSummary] = useState('');
  useEffect(() => {
    if (spokenFilterKey.current === filterKey) return;
    spokenFilterKey.current = filterKey;
    setSpokenSummary(liveSummary);
  }, [filterKey, liveSummary]);
  useEffect(() => {
    if (!spokenSummary) return undefined;
    const timer = setTimeout(() => setSpokenSummary(''), SPOKEN_SUMMARY_MS);
    return () => clearTimeout(timer);
  }, [spokenSummary]);
  const freezeLabel = isThreadSortFrozen
    ? t('mindroomUi.threads.roomThreadOverview.unlockSortOrder', {
        sort:
          state.sortBy === 'natural'
            ? t('mindroomUi.threads.roomThreadOverview.natural')
            : t('mindroomUi.threads.roomThreadOverview.lastReply'),
      })
    : t('mindroomUi.threads.roomThreadOverview.lockSortOrder', {
        sort:
          state.sortBy === 'natural'
            ? t('mindroomUi.threads.roomThreadOverview.natural')
            : t('mindroomUi.threads.roomThreadOverview.lastReply'),
      });

  const liveRegion = (
    <>
      <div style={VISUALLY_HIDDEN}>{liveSummary}</div>
      <div aria-live="polite" aria-atomic="true" style={VISUALLY_HIDDEN}>
        {spokenSummary}
      </div>
    </>
  );

  // Only when a filter hides threads: a Compact room with none yet has its Unresolved filter on.
  const emptyFilteredState = !hideEmptyState &&
    showsFilteredEmptyState(threadCount, totalThreadCount, state) && (
      <div className={css.EmptyState}>
        <Text size="T200">
          {t('mindroomUi.threads.roomThreadOverview.noThreadsMatchCurrentFilters')}
        </Text>
        <button
          type="button"
          className={css.ResetLink}
          onClick={onReset}
          aria-label={t('mindroomUi.threads.roomThreadOverview.resetAllThreadFilters')}
        >
          <Text size="T200">{t('mindroomUi.threads.roomThreadOverview.reset')}</Text>
        </button>
      </div>
    );

  const forMeSwitch = onToggleForMe && (
    <ThreadBarToggle
      label={t('threadNav.forMe')}
      hint={t('threadNav.roomForMeHint')}
      icon={IconUser}
      on={state.forMe === true}
      onToggle={onToggleForMe}
    />
  );

  const cleanup = staleCleanup && staleCleanup.count > 0 ? staleCleanup : undefined;
  const agentsOnlyLabel = t('allThreads.views.agentsOnly');
  const agentsOnlySwitch = showAgentsOnlyToggle && (
    <ThreadBarToggle
      label={agentsOnlyLabel}
      hint={agentsOnlyLabel}
      icon={IconRobot}
      on={state.agent === 'include'}
      onToggle={() => onUpdateFilters(toggleAgentsOnlyFilter)}
    />
  );

  return (
    <Box
      ref={glassRef}
      className={css.Overview}
      direction="Column"
      gap="200"
      data-room-thread-overview="true"
    >
      {liveRegion}
      {/* Single-line toolbar */}
      <div
        className={classNames(css.ToolbarHeader, cleanup && css.ToolbarWithCleanup)}
        role="toolbar"
        aria-label={t('mindroomUi.threads.roomThreadOverview.threadFilters')}
      >
        <ThreadInfoPopover
          statusCounts={statusCounts}
          ignoredCount={ignoredCount}
          tagCounts={tagCounts}
          threadCount={threadCount}
          totalThreadCount={totalThreadCount}
          staleCleanup={cleanup}
        />
        {onSelectLayout && (
          <ThreadLayoutPill layout={layout} showColumns={showColumns} onSelect={onSelectLayout} />
        )}
        {!grouped && <ThreadSortControl state={state} onChange={onSortDirectionChange} />}
        {!grouped && state.sortBy !== 'natural' && (
          <TooltipProvider
            position="Bottom"
            align="Center"
            tooltip={
              <Tooltip style={{ maxWidth: toRem(220) }}>
                <Text size="T200">{freezeLabel}</Text>
              </Tooltip>
            }
          >
            {(lockAnchor) => (
              <button
                type="button"
                ref={lockAnchor}
                className={classNames(
                  css.ToggleButton,
                  isThreadSortFrozen && css.PauseButtonActive
                )}
                aria-label={freezeLabel}
                aria-pressed={isThreadSortFrozen}
                onClick={onToggleThreadSortFreeze}
                data-thread-sort-freeze="true"
              >
                {isThreadSortFrozen ? (
                  <IconLockOpen style={iconSizeStyle(14)} stroke={1.8} aria-hidden="true" />
                ) : (
                  <IconLock style={iconSizeStyle(14)} stroke={1.8} aria-hidden="true" />
                )}
              </button>
            )}
          </TooltipProvider>
        )}
        {forMeSwitch}
        {agentsOnlySwitch}
        <ThreadTimeFilter
          value={state.time}
          onChange={(time) => onUpdateFilters((prev) => ({ ...prev, time }))}
        />
        <UnifiedFiltersPopover
          ignoredCount={ignoredCount}
          hasMindroomAgents={hasMindroomAgents}
          hasAgentsOnlyToggle={Boolean(agentsOnlySwitch)}
          state={state}
          view={view}
          grouped={grouped}
          roomsFacet={roomsFacet}
          peopleFacet={peopleFacet}
          personLabels={personLabels}
          savedViewsFacet={savedFacet}
          tagsFacet={{
            tags: availableTags,
            counts: tagCounts,
            selected: state.tags,
            onAdd: onAddTag,
            onRemove: onRemoveTag,
          }}
          onUpdate={onUpdateFilters}
          onClear={onReset}
        />
        {cleanup && (
          <TooltipProvider
            position="Bottom"
            align="Center"
            tooltip={
              <Tooltip style={{ maxWidth: toRem(220) }}>
                <Text size="T200">
                  {t('staleThreads.cleanUpHint', {
                    count: cleanup.count,
                    days: cleanup.days,
                  })}
                </Text>
              </Tooltip>
            }
          >
            {(triggerRef) => (
              <button
                ref={triggerRef}
                type="button"
                className={classNames(
                  css.SortButton,
                  css.CleanUpButton,
                  view === 'compact' && css.CompactCleanUpButton
                )}
                aria-label={`${t('staleThreads.cleanUp')} · ${new Intl.NumberFormat(i18n.language).format(cleanup.count)}`}
                data-stale-cleanup-trigger="toolbar"
                onClick={(event) => cleanup.onOpen(event.currentTarget)}
              >
                <IconCheck
                  style={iconSizeStyle(14)}
                  stroke={1.8}
                  className={css.CleanUpIcon}
                  aria-hidden="true"
                />
                <Text size="T200" className={css.CleanUpLabel}>
                  {t('staleThreads.cleanUp')} ·
                </Text>
                <Text size="T200">
                  {new Intl.NumberFormat(i18n.language).format(cleanup.count)}
                </Text>
              </button>
            )}
          </TooltipProvider>
        )}
        <ThreadSearchBar
          ref={searchRef}
          onSubmit={onSearchSubmit}
          onToggleCollapse={onSearchToggleCollapse}
          onEscape={(draft) => {
            setSearchDraft(undefined);
            onSearchEscape?.(draft);
          }}
          crossRoomDsl={crossRoomDsl}
          hasMindroomAgents={hasMindroomAgents}
          searchQuery={searchQuery}
          filtering={
            hasSearchOnlyThreadFilters(state) ||
            state.scheduled !== defaults.scheduled ||
            state.idle !== defaults.idle
          }
          onSearchQueryChange={handleSearch}
        />
      </div>
      {emptyFilteredState}
    </Box>
  );
}
