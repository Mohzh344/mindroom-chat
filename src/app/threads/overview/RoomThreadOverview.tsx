import type {
  ThreadWorkflowTab,
  ThreadWorkflowCounts,
} from '../../event-store/threads/threadWorkflow';
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { Box, Icons, Text, Tooltip, toRem } from 'folds';
import { TooltipProvider } from '../../ui/directional';
import { useTranslation } from 'react-i18next';
import { IconFilter, IconLock, IconLockOpen } from '@tabler/icons-react';
import classNames from 'classnames';
import { useLiquidGlass } from '../../ui/glass/liquid/useLiquidGlass';
import { useSetting } from '../../preferences/useSetting';
import { settingsAtom } from '../../preferences/settings';
import * as css from './RoomThreadOverview.css';
import { ThreadTagFilter } from './ThreadTagFilter';
import { WorkflowTabs } from './WorkflowTabs';
import { ColumnsThreadsIcon } from './ColumnsThreadsIcon';
import { GroupThreadsIcon } from './GroupThreadsIcon';
import { ThreadCountBadge, ThreadFilterSummary, ThreadInfoPopover } from './ThreadOverviewCounts';
import { ThreadBarToggle, ThreadSortControl } from './ThreadOverviewControls';
import { ThreadSearchBar } from './ThreadSearchBar';
import {
  type ThreadFilterState,
  type ThreadFilterKey,
  type StatusCounts,
  applyThreadSearchQuery,
  hasSearchOnlyThreadFilters,
  showsFilteredEmptyState,
  THREAD_FILTER_KEYS,
  normalizeThreadSearchText,
} from '../../event-store/threads/roomThreadOverviewModel';
import {
  applyParsedThreadFilterQuery,
  parseThreadFilterQuery,
  serializeThreadFilterQuery,
} from '../../event-store/threads/threadFilterDsl';

export type { ThreadFilterState, ThreadFilterKey };

export type RoomThreadOverviewProps = {
  /** The room shown: a new one starts the workflow tabs afresh, without motion. */
  roomId?: string;
  hasMindroomAgents: boolean;
  threadCount: number;
  totalThreadCount: number;
  statusCounts?: StatusCounts;
  bucketCounts?: ThreadWorkflowCounts;
  /** Whether `bucketCounts` stopped loading, so their changes may move (WorkflowTabs). */
  countsSettled?: boolean;
  onSelectTab?: (tab: ThreadWorkflowTab) => void;
  tagCounts?: Record<string, number>;
  state: ThreadFilterState;
  availableTags: string[];
  isThreadSortFrozen?: boolean;
  onSortDirectionChange: () => void;
  onToggleThreadSortFreeze: () => void;
  /** Simple mode: hide resolved threads or show them all. */
  onToggleUnresolvedOnly?: () => void;
  onToggleForMe?: () => void;
  onReset: () => void;
  onAddTag: (tag: string) => void;
  onRemoveTag: (tag: string) => void;
  /** The Tags dropdown's Clear: drops every tag filter. */
  onClearTags: () => void;
  onSearchQueryChange: (query: string) => void;
  /** Changes when an external Reset discards locally typed search text. */
  searchResetKey?: number;
  /** The room scope picker, shown in multi-room thread overviews. */
  roomsFilter?: ReactNode;
  /** The Activity recency picker, available in either filter mode. */
  recencyFilter?: ReactNode;
  /** Expose cross-room search (including in simple mode) and its DSL hint. */
  crossRoomDsl?: boolean;
  /** The People dropdown (ThreadPeopleFilter), shown with the advanced filters. */
  peopleFilter?: ReactNode;
  /** The cards show in sections (Needs you, Working, Later, Done), each in its own order. */
  threadSections?: boolean;
  /** Turns the sections on or off; the switch shows beside the sort only when given (Compact). */
  onToggleThreadSections?: () => void;
  /** The cards transpose workflow sections into side-by-side columns (wide Compact views). */
  threadColumns?: boolean;
  /** Turns Columns mode on or off; shown right beside Group only when provided. */
  onToggleThreadColumns?: () => void;
  /** Suppress the toolbar's inline empty-filter row when the room canvas renders its own empty state. */
  hideEmptyState?: boolean;
  /** Overrides the stored `simpleThreadFilters` preference when defined (used by the tour). */
  simpleModeOverride?: boolean;
};

export function RoomThreadOverview({
  roomId,
  hasMindroomAgents,
  threadCount,
  totalThreadCount,
  statusCounts,
  bucketCounts,
  countsSettled = false,
  onSelectTab,
  tagCounts,
  state,
  availableTags,
  isThreadSortFrozen = false,
  onSortDirectionChange,
  onToggleThreadSortFreeze,
  onToggleUnresolvedOnly,
  onToggleForMe,
  onReset,
  onAddTag,
  onRemoveTag,
  onClearTags,
  onSearchQueryChange,
  searchResetKey,
  roomsFilter,
  recencyFilter,
  crossRoomDsl = false,
  peopleFilter,
  threadSections = false,
  onToggleThreadSections,
  threadColumns = false,
  onToggleThreadColumns,
  hideEmptyState = false,
  simpleModeOverride,
}: RoomThreadOverviewProps) {
  const glassRef = useLiquidGlass<HTMLDivElement>();
  const { t } = useTranslation();
  const [storedSimpleMode, setSimpleMode] = useSetting(settingsAtom, 'simpleThreadFilters');
  const simpleMode = simpleModeOverride ?? storedSimpleMode;
  const canonicalSearchQuery = crossRoomDsl
    ? serializeThreadFilterQuery(state, { crossRoom: true })
    : serializeThreadFilterQuery(state);
  const [searchQueryDraft, setSearchQueryDraft] = useState(canonicalSearchQuery);
  const pendingSearchCanonicalRef = useRef<{ query: string; resetKey?: number }>(undefined);

  useEffect(() => {
    const pending = pendingSearchCanonicalRef.current;
    pendingSearchCanonicalRef.current = undefined;
    if (pending?.query === canonicalSearchQuery && pending.resetKey === searchResetKey) return;
    setSearchQueryDraft(canonicalSearchQuery);
  }, [canonicalSearchQuery, searchResetKey]);
  const handleSort = useCallback(() => {
    onSortDirectionChange();
  }, [onSortDirectionChange]);

  const handleSearch = useCallback(
    (query: string) => {
      setSearchQueryDraft(query);
      pendingSearchCanonicalRef.current = {
        resetKey: searchResetKey,
        query: crossRoomDsl
          ? serializeThreadFilterQuery(
              applyThreadSearchQuery(state, query, hasMindroomAgents, { crossRoom: true }),
              { crossRoom: true }
            )
          : hasMindroomAgents
            ? serializeThreadFilterQuery(
                applyParsedThreadFilterQuery(state, parseThreadFilterQuery(query))
              )
            : normalizeThreadSearchText(query),
      };
      onSearchQueryChange(query);
    },
    [crossRoomDsl, hasMindroomAgents, onSearchQueryChange, searchResetKey, state]
  );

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
    <ThreadFilterSummary
      state={state}
      threadCount={threadCount}
      totalThreadCount={totalThreadCount}
      simpleMode={simpleMode}
      isThreadSortFrozen={isThreadSortFrozen}
    />
  );
  const countBadge = (
    <ThreadCountBadge threadCount={threadCount} totalThreadCount={totalThreadCount} />
  );
  const searchBar = (
    <ThreadSearchBar
      crossRoomDsl={crossRoomDsl}
      searchQuery={searchQueryDraft}
      filtering={hasSearchOnlyThreadFilters(state)}
      onSearchQueryChange={handleSearch}
    />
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

  // Switches the bar between its simple controls and all of them; the stored filter keeps both.
  const advancedFiltersLabel = t('mindroomUi.threads.roomThreadOverview.advancedFilters');
  const filterModeSwitch = (
    <TooltipProvider
      position="Bottom"
      align="Center"
      tooltip={
        <Tooltip style={{ maxWidth: toRem(220) }}>
          <Text size="T200">{advancedFiltersLabel}</Text>
        </Tooltip>
      }
    >
      {(triggerRef) => (
        <button
          ref={triggerRef}
          type="button"
          className={classNames(css.ToggleButton, !simpleMode && css.PauseButtonActive)}
          aria-label={advancedFiltersLabel}
          aria-pressed={!simpleMode}
          onClick={() => setSimpleMode(!simpleMode)}
          data-thread-filter-mode-switch="true"
        >
          <IconFilter size={14} stroke={1.8} aria-hidden="true" />
        </button>
      )}
    </TooltipProvider>
  );

  const columnsActive = Boolean(onToggleThreadColumns && threadColumns);
  const grouped = threadSections || columnsActive;
  // Sections order their cards themselves, so the sort and its lock make way for the switches.
  const sectionsSwitch = onToggleThreadSections && (
    <ThreadBarToggle
      sections
      label={t('threadNav.group')}
      hint={t('threadNav.groupHint')}
      icon={GroupThreadsIcon}
      on={threadSections && !columnsActive}
      onToggle={onToggleThreadSections}
    />
  );
  const columnsSwitch = onToggleThreadColumns && (
    <ThreadBarToggle
      columns
      label={t('threadNav.columns')}
      hint={t('threadNav.columnsHint')}
      icon={ColumnsThreadsIcon}
      on={columnsActive}
      onToggle={onToggleThreadColumns}
    />
  );
  const forMeSwitch = onToggleForMe && (
    <ThreadBarToggle
      label={t('threadNav.forMe')}
      hint={t('threadNav.roomForMeHint')}
      icon={Icons.User}
      on={state.forMe === true}
      onToggle={onToggleForMe}
    />
  );

  // In simple mode, cross-room overviews still expose search alongside the simple toggles.
  if (simpleMode) {
    const unresolvedOnly = state.resolved === 'exclude';
    return (
      <Box
        ref={glassRef}
        className={css.Overview}
        direction="Column"
        gap="200"
        data-room-thread-overview="true"
      >
        {liveRegion}
        <div
          className={css.ToolbarHeader}
          role="toolbar"
          aria-label={t('mindroomUi.threads.roomThreadOverview.threadFilters')}
        >
          {hasMindroomAgents && (
            <>
              {countBadge}
              <TooltipProvider
                position="Bottom"
                align="Center"
                tooltip={
                  <Tooltip style={{ maxWidth: toRem(220) }}>
                    <Text size="T200">
                      {unresolvedOnly
                        ? t('mindroomUi.threads.roomThreadOverview.includeResolvedThreads')
                        : t('mindroomUi.threads.roomThreadOverview.hideResolvedThreads')}
                    </Text>
                  </Tooltip>
                }
              >
                {(triggerRef) => (
                  <button
                    ref={triggerRef}
                    type="button"
                    className={classNames(css.SortButton, unresolvedOnly && css.SortButtonActive)}
                    aria-pressed={unresolvedOnly}
                    onClick={onToggleUnresolvedOnly}
                    data-simple-unresolved-toggle="true"
                  >
                    <Text size="T200">{t('thread.simpleFilter.unresolved')}</Text>
                  </button>
                )}
              </TooltipProvider>
            </>
          )}
          {roomsFilter}
          {recencyFilter}
          {!grouped && <ThreadSortControl state={state} onChange={handleSort} />}
          {sectionsSwitch}
          {columnsSwitch}
          {forMeSwitch}
          {crossRoomDsl && searchBar}
          {filterModeSwitch}
        </div>
        {emptyFilteredState}
      </Box>
    );
  }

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
        className={css.ToolbarHeader}
        role="toolbar"
        aria-label={t('mindroomUi.threads.roomThreadOverview.threadFilters')}
      >
        {/* Count */}
        {hasMindroomAgents && countBadge}

        {hasMindroomAgents && (
          <WorkflowTabs
            key={roomId}
            active={
              state.tab ??
              (THREAD_FILTER_KEYS.some((key) => state[key] !== 'any') ? undefined : 'all')
            }
            counts={bucketCounts}
            countsSettled={countsSettled}
            onSelect={onSelectTab}
          />
        )}
        {/* Info */}
        {hasMindroomAgents && (
          <ThreadInfoPopover
            statusCounts={statusCounts}
            tagCounts={tagCounts}
            threadCount={threadCount}
            totalThreadCount={totalThreadCount}
          />
        )}
        {roomsFilter}
        {recencyFilter}
        {peopleFilter}
        {hasMindroomAgents && (state.tags.size > 0 || availableTags.length > 0) && (
          <ThreadTagFilter
            tags={availableTags}
            counts={tagCounts}
            selected={state.tags}
            onAdd={onAddTag}
            onRemove={onRemoveTag}
            onClear={onClearTags}
          />
        )}

        {!grouped && <ThreadSortControl state={state} onChange={handleSort} />}
        {sectionsSwitch}
        {columnsSwitch}
        {forMeSwitch}
        {searchBar}
        {hasMindroomAgents && !grouped && state.sortBy !== 'natural' && (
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
                  <IconLockOpen size={14} stroke={1.8} aria-hidden="true" />
                ) : (
                  <IconLock size={14} stroke={1.8} aria-hidden="true" />
                )}
              </button>
            )}
          </TooltipProvider>
        )}
        {filterModeSwitch}
      </div>

      {emptyFilteredState}
    </Box>
  );
}
