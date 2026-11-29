import { useMemo, useRef, useState, type ReactNode } from 'react';
import { useAtomValue } from 'jotai';
import { getSpaceThreadsDraftKey, spaceThreadsHasDraftAtom } from '../../composer/roomInputDrafts';
import {
  addTagFilter,
  removeTagFilter,
  selectThreadWorkflowTab,
  type ThreadFilterState,
} from '../../event-store/threads/roomThreadOverviewModel';
import { toggleThreadPerson } from '../../event-store/threads/threadPeopleFilter';
import { Page } from '../../ui/page/Page';
import { RoomThreadOverview } from '../overview/RoomThreadOverview';
import { ThreadPeopleFilter } from '../overview/ThreadPeopleFilter';
import { useCompactColumnsAvailable } from '../overview/useCompactColumnsAvailable';
import { AllThreadsComposer } from './AllThreadsComposer';
import { AllThreadsHeader } from './AllThreadsHeader';
import { AllThreadsList } from './AllThreadsList';
import { ScopeRoomFilter } from './ScopeRoomFilter';
import { ActiveFilterChips } from './ActiveFilterChips';
import { toggleScopeRule } from './roomScopeGroups';
import type { AllThreadsScope } from './roomCatalog';
import { useAllThreadsController } from './useAllThreadsController';
import { RecencyFilter } from './RecencyFilter';
import { PresetsAndSavedViewsMenu } from './PresetsAndSavedViewsMenu';
import * as css from './SpaceThreads.css';

type ViewProps = { scope: AllThreadsScope; onboardingSlot?: ReactNode };

export function AllThreadsView(props: ViewProps) {
  const controller = useAllThreadsController(props.scope);
  return <AllThreadsContent {...props} controller={controller} />;
}

export function AllThreadsContent({
  scope,
  onboardingSlot,
  controller,
  showRoomControls = true,
}: ViewProps & {
  showRoomControls?: boolean;
  controller: ReturnType<typeof useAllThreadsController>;
}) {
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
    singleBucketTab,
    snoozeNow,
    metaVersion,
    isSettled,
    showLoading,
    emptyKey,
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
  const columnsOffered = hasMindroomAgents && columnsAvailable && !singleBucketTab;
  const columnsEnabled = sectionsEnabled && columnsOffered && compactSections.columns;
  const { memberLookupRooms, hydratePeopleRooms, loadedMembersVersion, onRoomMounted } =
    threadMembers;
  const { effectiveFilterState } = result;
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
        {showRoomControls && (rooms.length > 0 || effectiveFilterState.scope) && (
          <div className={css.OverviewSlot}>
            <RoomThreadOverview
              crossRoomDsl
              recencyFilter={
                <RecencyFilter
                  value={effectiveFilterState.recency}
                  onChange={(recency) => updateFilter((prev) => ({ ...prev, recency }))}
                />
              }
              roomsFilter={
                <ScopeRoomFilter
                  appWide={scope.kind === 'all'}
                  groups={scopeGroups}
                  rules={effectiveFilterState.scope}
                  roomCounts={result.roomCounts}
                  onClear={() => updateFilter((prev) => ({ ...prev, scope: undefined }))}
                  onToggle={(id, mode) =>
                    updateFilter((prev) => ({
                      ...prev,
                      scope: toggleScopeRule(prev.scope, mode, id),
                    }))
                  }
                />
              }
              peopleFilter={
                <ThreadPeopleFilter
                  rooms={memberLookupRooms}
                  onShown={hydratePeopleRooms}
                  membersVersion={loadedMembersVersion}
                  records={result.scopedRecords}
                  selected={result.effectiveFilterState.people}
                  onToggle={(userId) =>
                    updateFilter((prev) => ({
                      ...prev,
                      people: toggleThreadPerson(prev.people, userId),
                    }))
                  }
                  onClear={() => updateFilter((prev) => ({ ...prev, people: undefined }))}
                />
              }
              roomId={scopeKey}
              hasMindroomAgents={hasMindroomAgents}
              threadCount={displayKeys.length}
              totalThreadCount={result.scopedTotalCount}
              statusCounts={result.statusCounts}
              bucketCounts={result.bucketCounts}
              countsSettled={isSettled}
              hideEmptyState={showLoading}
              onSelectTab={(tab) => updateFilter((prev) => selectThreadWorkflowTab(prev, tab))}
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
              onToggleUnresolvedOnly={() =>
                updateFilter((prev) => ({
                  ...prev,
                  resolved: prev.resolved === 'exclude' ? 'any' : 'exclude',
                }))
              }
              onToggleForMe={() => updateFilter((prev) => ({ ...prev, forMe: !prev.forMe }))}
              onReset={resetAll}
              onAddTag={(tag) => updateFilter((prev) => addTagFilter(prev, tag))}
              onRemoveTag={(tag) => updateFilter((prev) => removeTagFilter(prev, tag))}
              onClearTags={() => updateFilter((prev) => ({ ...prev, tags: new Map() }))}
              onSearchQueryChange={search}
              searchResetKey={searchResetKey}
              threadSections={sectionsEnabled}
              onToggleThreadSections={
                hasMindroomAgents
                  ? () =>
                      updateCompactSections({
                        type: 'SET_ON',
                        on: columnsEnabled ? true : !compactSections.on,
                      })
                  : undefined
              }
              threadColumns={columnsEnabled}
              onToggleThreadColumns={
                columnsOffered
                  ? () =>
                      updateCompactSections({
                        type: 'SET_COLUMNS',
                        columns: !compactSections.columns,
                      })
                  : undefined
              }
            />
            <ActiveFilterChips
              state={effectiveFilterState}
              groups={scopeGroups}
              rooms={memberLookupRooms}
              onChange={updateFilter}
              onReset={resetAll}
            />
          </div>
        )}

        <AllThreadsList
          entryKeys={displayKeys}
          entryByKey={result.entryByKey}
          sections={sectionsEnabled ? result.sections : undefined}
          foldedSections={compactSections.folded}
          sectionOrder={compactSections.order}
          columns={columnsEnabled}
          singleBucketTab={singleBucketTab}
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

        {showRoomControls && (rooms.length > 0 || effectiveFilterState.scope || hasDraft) && (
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
