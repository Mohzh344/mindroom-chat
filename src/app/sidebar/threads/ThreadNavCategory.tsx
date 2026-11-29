import { useCallback, useId, useMemo } from 'react';
import { useAtom, useAtomValue } from 'jotai';
import { useSearchParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { Button, Icon, Icons, type IconSrc, Text } from 'folds';
import {
  crossRoomThreadIndexAtom,
  type CrossRoomThreadIndexEntry,
} from '../../threads/cross-room/crossRoomThreadIndex';
import { archivedRoomsAtom, isRoomVisible } from '../../matrix/state/archivedRooms';
import {
  buildSidebarThreadEntries,
  buildSidebarThreadSections,
  matchesSidebarThreadInvolvement,
  MAX_SIDEBAR_THREADS,
  type SidebarThreadSectionId,
} from './threadNavCategoryUtils';
import { useSnoozeNow } from '../../threads/tags/useSnoozeNow';
import { useMinuteClock } from '../../lib/hooks/useMinuteClock';
import {
  collectWorkflowWakeTimes,
  overlayCrossRoomTriggers,
} from '../../event-store/threads/threadWorkflowOverlay';
import { useAllRoomTriggers } from '../../triggers/useClientTriggers';
import { useRoomSignalsVersion } from '../../threads/cross-room/useWaitingSignals';
import { useWorkflowDeadline } from '../../threads/cross-room/useWorkflowDeadline';
import { makeThreadSidebarPreferencesAtom } from '../../threads/cross-room/threadSidebarPreferences';
import { GroupThreadsIcon } from '../../threads/overview/GroupThreadsIcon';
import { getThreadSignalsReader } from '../../threads/cross-room/threadSignalsReader';
import { ThreadNavItem } from './ThreadNavItem';
import * as css from './threadNav.css';
import { NavCategory } from '../../ui/nav/NavItem';
import { NavCategoryHeader } from '../../ui/nav/NavCategoryHeader';
import { RoomNavCategoryButton } from '../room-nav/RoomNavCategoryButton';
import { useSelectedRoom } from '../../navigation/useSelectedRoom';
import { useCategoryHandler } from '../../ui/nav/useCategoryHandler';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { mDirectAtom } from '../../matrix/state/mDirectList';
import { roomToParentsAtom } from '../../matrix/state/roomToParents';
import { isThreadIgnoredIn } from '../../event-store/threads/threadIgnoreLookup';
import { effectiveIgnoredThreadsAtom } from '../../preferences/roamingIgnoredThreads';
import { isInSpace } from '../../matrix/state/spaceAncestors';
import { makeNavCategoryId } from '../../ui/nav/closedNavCategories';
import { useClosedNavCategoriesAtom } from '../../ui/nav/useClosedNavCategories';

export const THREAD_NAV_CATEGORY_ID = makeNavCategoryId('mindroom', 'threads');
/** The fold of one section of the Sections layout, kept with the sidebar's other categories. */
export const threadNavSectionCategoryId = (id: SidebarThreadSectionId): string =>
  makeNavCategoryId('mindroom', 'threads', id);

function HeaderToggle({
  label,
  hint,
  icon,
  pressed,
  onClick,
}: {
  label: string;
  hint: string;
  icon: IconSrc;
  pressed: boolean;
  onClick: () => void;
}) {
  const hintId = useId();
  return (
    <>
      <span id={hintId} hidden>
        {hint}
      </span>
      <button
        type="button"
        className={css.HeaderToggle}
        aria-label={label}
        aria-describedby={hintId}
        aria-pressed={pressed}
        onClick={onClick}
      >
        <Icon size="50" src={icon} aria-hidden />
        <span className={css.HeaderToggleLabel} aria-hidden>
          {label}
        </span>
      </button>
    </>
  );
}

type ThreadNavCategoryProps = {
  /** Shows only the threads of rooms in this space, nested ones included. */
  spaceId?: string;
};

/**
 * The sidebar's THREADS category: threads across rooms that are neither resolved nor snoozed, by
 * latest activity, the user's pinned ones first; or, with Group on, threads in Idle (Needs you),
 * Working, Later, Quiet and Resolved (Done) (`buildSidebarThreadSections`), each section folding on
 * its own.
 * Direct messages, archived rooms and personally ignored threads are left out. It collapses like
 * the ROOMS category, but starts collapsed until the person opens it (`ClientInitStorageAtom`).
 */
export function ThreadNavCategory({ spaceId }: ThreadNavCategoryProps) {
  const { t } = useTranslation();
  const mx = useMatrixClient();
  const userId = mx.getSafeUserId();
  const index = useAtomValue(crossRoomThreadIndexAtom);
  const ignoredThreads = useAtomValue(effectiveIgnoredThreadsAtom);
  const archivedRooms = useAtomValue(archivedRoomsAtom);
  const directRoomIds = useAtomValue(mDirectAtom);
  const roomToParents = useAtomValue(roomToParentsAtom);
  const preferencesAtom = useMemo(() => makeThreadSidebarPreferencesAtom(userId), [userId]);
  const [preferences, updatePreferences] = useAtom(preferencesAtom);
  const [closedCategories, setClosedCategories] = useAtom(useClosedNavCategoriesAtom());
  const handleCategoryClick = useCategoryHandler(setClosedCategories, (categoryId: string) =>
    closedCategories.has(categoryId)
  );
  const closed = closedCategories.has(THREAD_NAV_CATEGORY_ID);
  const selectedRoomId = useSelectedRoom();
  const [searchParams] = useSearchParams();
  const selectedThreadId = searchParams.get('threadId') ?? undefined;

  const { layout, involvedOnly, pinnedThreadKeys } = preferences;
  const grouped = layout === 'sections';
  const showSections = !closed && grouped;
  const triggers = useAllRoomTriggers(showSections);
  const pinned = useMemo(() => new Set(pinnedThreadKeys), [pinnedThreadKeys]);
  const visible = useMemo(
    () =>
      Array.from(index.entries.values()).filter((thread) => {
        const { roomId, threadRootId, threadRecord } = thread;
        if (
          !isRoomVisible(roomId, archivedRooms) ||
          (spaceId && !isInSpace(roomToParents, roomId, spaceId)) ||
          !matchesSidebarThreadInvolvement(thread, involvedOnly, pinned)
        ) {
          return false;
        }
        return !isThreadIgnoredIn(mx, ignoredThreads, roomId, threadRootId, threadRecord);
      }),
    [archivedRooms, ignoredThreads, index.entries, involvedOnly, mx, pinned, roomToParents, spaceId]
  );
  // The minute clock ages idle threads into Quiet; snoozes and automation have exact wake times.
  const minuteNow = useMinuteClock();
  const snoozeNow = useSnoozeNow(
    useMemo(() => collectWorkflowWakeTimes(visible, triggers), [visible, triggers])
  );
  const now = Math.max(minuteNow, snoozeNow);
  const roomIds = useMemo(() => {
    if (!showSections) return [];
    const ids = new Set<string>();
    for (const { roomId } of visible) if (!directRoomIds.has(roomId)) ids.add(roomId);
    return [...ids];
  }, [directRoomIds, showSections, visible]);
  const { version, refresh } = useRoomSignalsVersion(mx, roomIds, { enabled: showSections });
  const entries = useMemo(
    () =>
      layout === 'recent'
        ? buildSidebarThreadEntries(
            visible,
            pinnedThreadKeys,
            directRoomIds,
            MAX_SIDEBAR_THREADS,
            now
          )
        : [],
    [directRoomIds, layout, now, pinnedThreadKeys, visible]
  );
  const { sections, nextExpiryTs } = useMemo(() => {
    void version;
    if (!showSections) return { sections: [], nextExpiryTs: undefined };
    const overlaid = overlayCrossRoomTriggers(visible, triggers, now);
    const signalNow = Math.max(now, Date.now());
    const reader = getThreadSignalsReader(mx);
    let expiry: number | undefined;
    const groupedSections = buildSidebarThreadSections(
      overlaid,
      pinnedThreadKeys,
      directRoomIds,
      now,
      (entry) => {
        const room = mx.getRoom(entry.roomId);
        const signals = room ? reader.read(room, entry, userId, signalNow) : undefined;
        const waitsUntil = signals?.waitsUntil;
        if (waitsUntil !== undefined && waitsUntil > signalNow)
          expiry = Math.min(expiry ?? Infinity, waitsUntil);
        return signals;
      }
    );
    return { sections: groupedSections, nextExpiryTs: expiry };
  }, [directRoomIds, showSections, mx, now, pinnedThreadKeys, triggers, userId, version, visible]);
  useWorkflowDeadline(refresh, nextExpiryTs);
  const togglePin = useCallback(
    (threadKey: string) => updatePreferences({ type: 'TOGGLE_PIN', threadKey }),
    [updatePreferences]
  );
  const isSectionClosed = (id: SidebarThreadSectionId) =>
    closedCategories.has(threadNavSectionCategoryId(id));
  const isOpen = (entry: CrossRoomThreadIndexEntry) =>
    entry.roomId === selectedRoomId && entry.threadRootId === selectedThreadId;

  const toggle = (
    <RoomNavCategoryButton
      data-category-id={THREAD_NAV_CATEGORY_ID}
      closed={closed}
      onClick={handleCategoryClick}
      className={css.CategoryToggle}
    >
      {t('threadNav.title')}
    </RoomNavCategoryButton>
  );

  const rowsProps = { pinnedKeys: pinned, isOpen, onTogglePin: togglePin };

  return (
    <NavCategory data-testid="thread-nav-category">
      <NavCategoryHeader className={css.CategoryHeader}>
        {toggle}
        {!closed && (
          <div className={css.HeaderControls}>
            <HeaderToggle
              label={t('threadNav.group')}
              hint={t('threadNav.groupHint')}
              icon={GroupThreadsIcon}
              pressed={grouped}
              onClick={() =>
                updatePreferences({ type: 'SET_LAYOUT', layout: grouped ? 'recent' : 'sections' })
              }
            />
            <HeaderToggle
              label={t('threadNav.forMe')}
              hint={t('threadNav.forMeHint')}
              icon={Icons.User}
              pressed={involvedOnly}
              onClick={() =>
                updatePreferences({ type: 'SET_INVOLVED_ONLY', involvedOnly: !involvedOnly })
              }
            />
          </div>
        )}
      </NavCategoryHeader>
      {closed ? null : (
        <div data-testid="thread-nav-list">
          {entries.length === 0 && sections.length === 0 && (
            <Text className={css.CategoryState} as="p" priority="300" size="T200">
              {t(involvedOnly ? 'threadNav.emptyForMe' : 'threadNav.empty')}
            </Text>
          )}
          <ThreadNavRows entries={entries} {...rowsProps} />
          {sections.map(({ id, entries: sectionEntries, total }) => {
            const sectionClosed = isSectionClosed(id);
            return (
              <section key={id} aria-label={t(`threadNav.sections.${id}`)}>
                <Button
                  size="300"
                  variant="Secondary"
                  fill="None"
                  radii="300"
                  data-category-id={threadNavSectionCategoryId(id)}
                  aria-expanded={!sectionClosed}
                  onClick={handleCategoryClick}
                  before={
                    <Icon
                      size="100"
                      src={sectionClosed ? Icons.ChevronRight : Icons.ChevronBottom}
                      data-directional={sectionClosed || undefined}
                    />
                  }
                >
                  <Text size="B300">{`${t(`threadNav.sections.${id}`)} · ${total}`}</Text>
                </Button>
                {!sectionClosed && <ThreadNavRows entries={sectionEntries} {...rowsProps} />}
              </section>
            );
          })}
        </div>
      )}
    </NavCategory>
  );
}

type ThreadNavRowsProps = {
  entries: CrossRoomThreadIndexEntry[];
  pinnedKeys: ReadonlySet<string>;
  /** Whether the entry is the thread shown in the main view. */
  isOpen: (entry: CrossRoomThreadIndexEntry) => boolean;
  onTogglePin: (threadKey: string) => void;
};

/** The rows of a list of threads. */
function ThreadNavRows({ entries, pinnedKeys, isOpen, onTogglePin }: ThreadNavRowsProps) {
  return entries.map((entry) => (
    <ThreadNavItem
      key={entry.key}
      entry={entry}
      selected={isOpen(entry)}
      pinned={pinnedKeys.has(entry.key)}
      onTogglePin={() => onTogglePin(entry.key)}
    />
  ));
}
