import { useMemo, useRef, useState, type ReactNode } from 'react';
import { useAtomValue } from 'jotai';
import { useTranslation } from 'react-i18next';
import { Text } from 'folds';
import { getSpaceThreadsDraftKey, spaceThreadsHasDraftAtom } from '../../composer/roomInputDrafts';
import {
  addTagFilter,
  removeTagFilter,
  type ThreadFilterState,
} from '../../event-store/threads/roomThreadOverviewModel';
import {
  getScopeRuleChips,
  hasThreadScopeRules,
} from '../../event-store/threads/threadFilterScope';
import { toggleThreadPerson } from '../../event-store/threads/threadPeopleFilter';
import { Page } from '../../ui/page/Page';
import { RoomThreadOverview } from '../overview/RoomThreadOverview';
import type { CompactThreadLayout } from '../overview/compactRoomSections';
import { useCompactColumnsAvailable } from '../overview/useCompactColumnsAvailable';
import { AllThreadsComposer } from './AllThreadsComposer';
import { AllThreadsHeader } from './AllThreadsHeader';
import { AllThreadsList } from './AllThreadsList';
import { ScopeRoomFilter } from './ScopeRoomFilter';
import { getScopeRuleLabel, SCOPE_GROUP_LABELS, toggleScopeRule } from './roomScopeGroups';
import type { AllThreadsScope } from './roomCatalog';
import { useAllThreadsController } from './useAllThreadsController';
import { PresetsAndSavedViewsMenu } from './PresetsAndSavedViewsMenu';
import * as overviewCss from '../overview/RoomThreadOverview.css';
import * as css from './SpaceThreads.css';

type ViewProps = {
  scope: AllThreadsScope;
  onboardingSlot?: ReactNode;
  showBackToHome?: boolean;
};

export function AllThreadsView(props: ViewProps) {
  const controller = useAllThreadsController(props.scope);
  return <AllThreadsContent {...props} controller={controller} />;
}

export function AllThreadsContent({
  scope,
  onboardingSlot,
  controller,
  showRoomControls = true,
  showBackToHome,
}: ViewProps & {
  showRoomControls?: boolean;
  controller: ReturnType<typeof useAllThreadsController>;
}) {
  const { t } = useTranslation();
  const {
    myUserId,
    threadMembers,
    scopeKey,
    rooms,
    roomsById,
    scopeGroups,
    hasMindroomAgents,
    result,
    activeRoomIds,
    displayKeys,
    compactSections,
    pinnedByRoom,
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
    handleOpenThread,
    handleThreadCreated,
    scrollMemory,
  } = controller;
  const pageRef = useRef<HTMLDivElement>(null);
  const columnsAvailable = useCompactColumnsAvailable(pageRef);
  const columnsOffered = hasMindroomAgents && columnsAvailable;
  const columnsEnabled = sectionsEnabled && columnsOffered && compactSections.columns;
  const { memberLookupRooms, hydratePeopleRooms, loadedMembersVersion, onRoomMounted } =
    threadMembers;
  const { effectiveFilterState } = result;
  const { scope: scopeRules, resolved, sortBy, sortDirection, statusMode } = effectiveFilterState;
  const scopeActive = hasThreadScopeRules(scopeRules);
  const layout: CompactThreadLayout = columnsEnabled
    ? 'columns'
    : sectionsEnabled
      ? 'group'
      : 'list';
  const roomsFacet =
    scopeGroups.spaces.length > 0 || scopeGroups.categories.length > 0 || scopeActive
      ? {
          labels: new Map(
            getScopeRuleChips(scopeRules).map(({ id }) => [
              id,
              getScopeRuleLabel(id, scopeGroups.options, (group) => t(SCOPE_GROUP_LABELS[group])),
            ])
          ),
          panel: (
            <ScopeRoomFilter
              appWide={scope.kind === 'all'}
              groups={scopeGroups}
              rules={scopeRules}
              roomCounts={result.roomCounts}
              onToggle={(id, mode) =>
                updateFilter((prev) => ({ ...prev, scope: toggleScopeRule(prev.scope, mode, id) }))
              }
            />
          ),
        }
      : undefined;
  const draftKey = getSpaceThreadsDraftKey(myUserId, scopeKey);
  const hasDraft = useAtomValue(useMemo(() => spaceThreadsHasDraftAtom(draftKey), [draftKey]));
  const [searchResetKey, setSearchResetKey] = useState(0);
  const resetAll = () => {
    setSearchResetKey((key) => key + 1);
    resetFilters();
  };
  const applySelectedView = (state: ThreadFilterState) => {
    setSearchResetKey((key) => key + 1);
    applyView(state);
  };
  return (
    <Page ref={pageRef} data-space-threads-page={scope.kind === 'space' ? scopeKey : undefined}>
      <AllThreadsHeader
        scope={scope}
        activeRoomCount={showRoomControls ? activeRoomIds.length : undefined}
        totalRoomCount={showRoomControls ? rooms.length : undefined}
        showSpaceSwitcher
        showBackToHome={showBackToHome}
        viewsMenu={
          showRoomControls ? (
            <PresetsAndSavedViewsMenu
              userId={myUserId}
              onApply={applySelectedView}
              getCurrentState={getCurrentViewState}
            />
          ) : undefined
        }
      />

      <div className={css.PageBody}>
        {onboardingSlot}
        {showRoomControls && (rooms.length > 0 || scopeActive) && (
          <div className={css.OverviewSlot}>
            <RoomThreadOverview
              crossRoomDsl
              view="space"
              roomsFacet={roomsFacet}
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
              onReset={resetAll}
              onAddTag={(tag) => updateFilter((prev) => addTagFilter(prev, tag))}
              onRemoveTag={(tag) => updateFilter((prev) => removeTagFilter(prev, tag))}
              onUpdateFilters={updateFilter}
              onSearchQueryChange={search}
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
          entryKeys={displayKeys}
          entryByKey={result.entryByKey}
          sections={sectionsEnabled ? result.sections : undefined}
          needsYouActivityTs={sectionsEnabled ? result.needsYouActivityTs : undefined}
          foldedSections={compactSections.folded}
          sectionOrder={compactSections.order}
          columns={columnsEnabled}
          expandDone={resolved === 'include' && statusMode !== 'or'}
          timeBands={
            sortBy === 'lastReply' && sortDirection === 'desc' && !effectiveSortFreezeState
          }
          countsSettled={isSettled}
          filterScopeKey={sortControlSignature}
          ignoredFilter={effectiveFilterState.ignored}
          onToggleSectionFold={(id) => updateCompactSections({ type: 'TOGGLE_FOLD', id })}
          onReorderSections={(order) => updateCompactSections({ type: 'REORDER_SECTIONS', order })}
          roomsById={roomsById}
          pinnedByRoom={pinnedByRoom}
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
          indexPending={!isSettled}
          onOpenThread={handleOpenThread}
        />

        {showRoomControls && (rooms.length > 0 || scopeActive || hasDraft) && (
          <AllThreadsComposer
            scope={scope}
            rooms={rooms}
            roomsById={roomsById}
            activeRoomIds={activeRoomIds}
            fileDropContainerRef={pageRef}
            onThreadCreated={handleThreadCreated}
          />
        )}
      </div>
    </Page>
  );
}
