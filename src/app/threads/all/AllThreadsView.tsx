import { useThreadListFind } from '../overview/useThreadListFind';
import { useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { Text, config } from 'folds';
import { addTagFilter, removeTagFilter } from '../../event-store/threads/roomThreadOverviewModel';
import type { ScopeRuleId } from '../../event-store/threads/threadFilterScope';
import { toggleThreadPerson } from '../../event-store/threads/threadPeopleFilter';
import { usePanePaused, usePassivePeek } from '../../lib/hooks/usePaneCollapsed';
import { NoticeSlot } from '../../ui/noticeSlots';
import { Page } from '../../ui/page/Page';
import { RoomThreadOverview } from '../overview/RoomThreadOverview';
import type { CompactThreadLayout } from '../overview/compactRoomSections';
import { isNeedsYouEmptyFiltered } from '../overview/compactThreadSections';
import { useCompactColumnsAvailable } from '../overview/useCompactColumnsAvailable';
import { AllThreadsComposer } from './AllThreadsComposer';
import { AllThreadsHeader } from './AllThreadsHeader';
import { AllThreadsList } from './AllThreadsList';
import { ScopeRoomFilter } from './ScopeRoomFilter';
import { getScopeRuleLabel, SCOPE_GROUP_LABELS, toggleScopeRule } from './roomScopeGroups';
import type { AllThreadsScope } from './roomCatalog';
import { useAllThreadsController } from './useAllThreadsController';
import * as overviewCss from '../overview/RoomThreadOverview.css';
import * as css from './SpaceThreads.css';

export function AllThreadsView({ scope }: { scope: AllThreadsScope }) {
  const { t } = useTranslation();
  const passive = usePassivePeek();
  const paused = usePanePaused();
  const {
    threadMembers,
    scopeKey,
    scopeActive,
    draftKey,
    hasDraft,
    rooms,
    roomsById,
    scopeGroups,
    hasMindroomAgents,
    result,
    activeRoomIds,
    displayKeys,
    matchedRoomIds,
    roomLatestActivityTs,
    compactSections,
    pinnedKeys,
    sectionsEnabled,
    snoozeNow,
    metaVersion,
    isSettled,
    showLoading,
    emptyKey,
    allIgnored,
    effectiveSortFreezeState,
    sortControlSignature,
    setThreadSortFreezeState,
    updateFilter,
    updateCompactSections,
    resetFilters,
    applyView,
    getCurrentViewState,
    search,
    flushSearch,
    searchResetKey,
    handleOpenThread,
    handleThreadCreated,
    scrollMemory,
  } = useAllThreadsController(scope);
  const pageRef = useRef<HTMLDivElement>(null);
  const find = useThreadListFind({
    containerRef: pageRef,
    enabled: !paused && (rooms.length > 0 || scopeActive),
    scopeKey,
    flushSearch,
  });
  const columnsAvailable = useCompactColumnsAvailable(pageRef);
  const columnsOffered = hasMindroomAgents && columnsAvailable;
  const columnsEnabled = sectionsEnabled && columnsOffered && compactSections.columns;
  const { memberLookupRooms, hydratePeopleRooms, loadedMembersVersion, onRoomMounted } =
    threadMembers;
  const { effectiveFilterState } = result;
  const { scope: scopeRules, resolved, sortBy, sortDirection, statusMode } = effectiveFilterState;
  const layout: CompactThreadLayout = columnsEnabled
    ? 'columns'
    : sectionsEnabled
      ? 'group'
      : 'list';
  const labelOf = (id: ScopeRuleId) =>
    getScopeRuleLabel(id, scopeGroups.options, (group) => t(SCOPE_GROUP_LABELS[group]));
  const roomsFacet =
    scopeGroups.spaces.length > 0 || scopeGroups.categories.length > 0 || scopeActive
      ? {
          labelOf,
          panel: (
            <ScopeRoomFilter
              appWide={scope.kind === 'all'}
              groups={scopeGroups}
              labelOf={labelOf}
              rules={scopeRules}
              roomCounts={result.roomCounts}
              onToggle={(id, mode) =>
                updateFilter((prev) => ({ ...prev, scope: toggleScopeRule(prev.scope, mode, id) }))
              }
            />
          ),
        }
      : undefined;
  return (
    <Page ref={pageRef} data-space-threads-page={scope.kind === 'space' ? scopeKey : undefined}>
      <AllThreadsHeader
        scope={scope}
        activeRoomCount={activeRoomIds.length}
        totalRoomCount={rooms.length}
      />

      <div className={css.ThreadListHost}>
        {(rooms.length > 0 || scopeActive) && (
          <div className={css.OverviewSlot}>
            <RoomThreadOverview
              key={scopeKey}
              crossRoomDsl
              view="space"
              roomsFacet={roomsFacet}
              savedViewsControls={{
                // Natural timeline order is room-only.
                onApplyView: (state) =>
                  applyView(state.sortBy === 'natural' ? { ...state, sortBy: 'lastReply' } : state),
                getCurrentViewState,
              }}
              peopleFacet={{
                rooms: memberLookupRooms,
                onShown: hydratePeopleRooms,
                membersVersion: loadedMembersVersion,
                records: result.scopedRecords,
                selected: effectiveFilterState.people,
                onToggle: (userId) =>
                  updateFilter((prev) => ({
                    ...prev,
                    people: toggleThreadPerson(prev.people, userId),
                  })),
              }}
              hasMindroomAgents={hasMindroomAgents}
              threadCount={displayKeys.length}
              totalThreadCount={result.scopedTotalCount}
              statusCounts={result.statusCounts}
              ignoredCount={result.ignoredCount}
              hideEmptyState={showLoading || allIgnored}
              tagCounts={result.tagCounts}
              state={result.effectiveFilterState}
              availableTags={Object.keys(result.tagCounts)}
              isThreadSortFrozen={Boolean(effectiveSortFreezeState)}
              onSortDirectionChange={() => {
                setThreadSortFreezeState(null);
                updateFilter((prev) => ({
                  ...prev,
                  sortBy: 'lastReply',
                  sortDirection: prev.sortDirection === 'desc' ? 'asc' : 'desc',
                }));
              }}
              onToggleThreadSortFreeze={() =>
                setThreadSortFreezeState((cur) =>
                  cur
                    ? null
                    : {
                        controlSignature: sortControlSignature,
                        orderedRootIds: result.orderedKeys,
                      }
                )
              }
              onToggleForMe={() => updateFilter((prev) => ({ ...prev, forMe: !prev.forMe }))}
              showAgentsOnlyToggle={hasMindroomAgents}
              onReset={resetFilters}
              onAddTag={(tag) => updateFilter((prev) => addTagFilter(prev, tag))}
              onRemoveTag={(tag) => updateFilter((prev) => removeTagFilter(prev, tag))}
              onUpdateFilters={updateFilter}
              onSearchQueryChange={search}
              searchRef={find.searchRef}
              onSearchSubmit={find.submitSearch}
              onSearchToggleCollapse={find.concealSearch}
              onSearchEscape={find.escapeSearch}
              searchResetKey={searchResetKey}
              layout={layout}
              showColumns={columnsOffered}
              onSelectLayout={
                hasMindroomAgents
                  ? (nextLayout) =>
                      updateCompactSections({ type: 'SET_LAYOUT', layout: nextLayout })
                  : undefined
              }
            />
          </div>
        )}

        {allIgnored && (
          <div className={overviewCss.EmptyState} data-space-threads-empty="all-ignored">
            <Text size="T200">{t('allThreads.allIgnored')}</Text>
            <button
              type="button"
              className={overviewCss.ResetLink}
              onClick={() => updateFilter((prev) => ({ ...prev, ignored: 'any' }))}
            >
              <Text size="T200">{t('threadFilters.showIgnored')}</Text>
            </button>
          </div>
        )}

        <AllThreadsList
          findListRef={find.listRef}
          freeText={effectiveFilterState.freeText}
          entryKeys={displayKeys}
          entryByKey={result.entryByKey}
          sections={sectionsEnabled ? result.sections : undefined}
          emptyNeedsYouFiltered={isNeedsYouEmptyFiltered(effectiveFilterState)}
          needsYouActivityTs={sectionsEnabled ? result.needsYouActivityTs : undefined}
          foldedSections={compactSections.folded}
          sectionOrder={compactSections.order}
          columns={columnsEnabled}
          expandDone={resolved === 'include' && statusMode !== 'or'}
          timeBands={
            sortBy === 'lastReply' && sortDirection === 'desc' && !effectiveSortFreezeState
          }
          isSettled={isSettled}
          filterScopeKey={sortControlSignature}
          ignoredFilter={effectiveFilterState.ignored}
          onToggleSectionFold={(id) => updateCompactSections({ type: 'TOGGLE_FOLD', id })}
          onReorderSections={(order) => updateCompactSections({ type: 'REORDER_SECTIONS', order })}
          roomsById={roomsById}
          pinnedKeys={pinnedKeys}
          showRoomBadge={scope.kind === 'all' || activeRoomIds.length > 1}
          snoozeNow={snoozeNow}
          metaVersion={metaVersion}
          loadedMembersVersion={loadedMembersVersion}
          onRoomMounted={onRoomMounted}
          appWide={scope.kind === 'all'}
          showLoading={showLoading}
          emptyKey={emptyKey}
          scrollMemory={scrollMemory}
          scrollMemoryKey={scopeKey}
          onOpenThread={handleOpenThread}
        />

        {(rooms.length > 0 || scopeActive || hasDraft) && (
          <>
            {!passive && (
              <div className={css.ComposerNoticeAnchor}>
                <NoticeSlot place="composer" insetBlockEnd={config.space.S300} />
              </div>
            )}
            <AllThreadsComposer
              scope={scope}
              draftKey={draftKey}
              hasDraft={hasDraft}
              roomsById={roomsById}
              activeRoomIds={activeRoomIds}
              agentFilter={effectiveFilterState.agent}
              matchedRoomIds={matchedRoomIds}
              roomLatestActivityTs={roomLatestActivityTs}
              metaVersion={metaVersion}
              fileDropContainerRef={pageRef}
              onThreadCreated={handleThreadCreated}
            />
          </>
        )}
      </div>
    </Page>
  );
}
