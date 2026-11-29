import { memo, useCallback, useEffect, useMemo, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import type { ThreadFilterState } from '../../event-store/threads/roomThreadOverviewModel';
import { replaceMatrixUserIdsWithDisplayNames } from '../../event-store/threads/threadMessagePreview';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { useMediaAuthentication } from '../../matrix/hooks/useMediaAuthentication';
import { hasMessagePreviews, useMessagePreview } from '../../plugins/messageRenderers';
import type { CrossRoomThreadIndexEntry } from '../cross-room/crossRoomThreadIndex';
import { threadRootPluginEvent } from '../cross-room/threadSignals';
import { getThreadSignalsReader } from '../cross-room/threadSignalsReader';
import {
  CompactThreadCardRow,
  getCompactCardRowActions,
  type ThreadActionsMenuState,
} from '../../threads/overview/CompactThreadCardRow';
import {
  buildCompactThreadCardViewModelFromRecord,
  getForkedFrom,
} from '../../threads/overview/compactThreadCardViewModel';
import {
  COMPACT_THREAD_TITLE_LIMIT,
  truncateCompactThreadText,
} from '../../threads/overview/compactThreadCardUtils';
import { ownDirectionLine } from '../../ui/directional';
import { RoomDot } from './RoomDot';
import type { SpaceRoomItem, ThreadRoomItem } from './roomCatalog';
import * as css from './SpaceThreads.css';

type AllThreadCardRowProps = {
  entry: CrossRoomThreadIndexEntry;
  ignoredFilter?: ThreadFilterState['ignored'];
  roomItem: SpaceRoomItem & Partial<Pick<ThreadRoomItem, 'badgeLabel'>>;
  onRoomMounted?: (roomId: string) => () => void;
  scrollRootRef: RefObject<HTMLDivElement | null>;
  showRoomBadge: boolean;
  pinned: boolean;
  canToggle: boolean;
  canPin: boolean;
  resolving: boolean;
  pinning: boolean;
  menuOpen: boolean;
  passive: boolean;
  snoozeNow: number;
  metaVersion: number;
  onOpenThread: (roomId: string, threadRootId: string) => void;
  onSetResolved: (roomId: string, threadRootId: string, resolved: boolean) => void;
  onUnsnooze: (roomId: string, threadRootId: string) => void;
  onPin: (roomId: string, threadRootId: string, pinned: boolean) => void;
  onOpenMenu: (menu: ThreadActionsMenuState) => void;
};

export const AllThreadCardRow = memo(function AllThreadCardRow({
  entry,
  ignoredFilter,
  roomItem,
  onRoomMounted,
  scrollRootRef,
  showRoomBadge,
  pinned,
  canToggle,
  canPin,
  resolving,
  pinning,
  menuOpen,
  passive,
  snoozeNow,
  metaVersion,
  onOpenThread,
  onSetResolved,
  onUnsnooze,
  onPin,
  onOpenMenu,
}: AllThreadCardRowProps) {
  const { room, accentColor, name, badgeLabel = name } = roomItem;
  const { threadRecord } = entry;
  useEffect(() => {
    if (!passive) return onRoomMounted?.(room.roomId);
    return undefined;
  }, [onRoomMounted, passive, room.roomId]);
  const { t, i18n } = useTranslation();
  const mx = useMatrixClient();
  const myUserId = mx.getSafeUserId();
  const useAuthentication = useMediaAuthentication();
  // Use the same renderer input as Activity, including the newest readable edit.
  const viewerId = mx.getUserId() ?? undefined;
  const replyEvent = hasMessagePreviews()
    ? getThreadSignalsReader(mx).read(room, entry, myUserId, Date.now()).lastReply?.event
    : undefined;
  const replyPreview = useMessagePreview(replyEvent, viewerId);
  const replySender = replyEvent?.sender;
  const pluginTitle = useMessagePreview(threadRootPluginEvent(room, entry), viewerId);

  const viewModel = useMemo(() => {
    void metaVersion;
    const { presentation } = threadRecord;
    const { lastSenderId, lastSenderDisplayName } = presentation;
    const record =
      replyPreview && replySender
        ? {
            ...threadRecord,
            presentation: {
              ...presentation,
              latestReplyPreviewText: replyPreview,
              latestReplyPreviewLocalization: undefined,
              lastSenderId: replySender,
              lastSenderDisplayName:
                replySender === lastSenderId ? lastSenderDisplayName : undefined,
            },
          }
        : threadRecord;
    const model = buildCompactThreadCardViewModelFromRecord({
      record,
      room,
      forkedFrom: getForkedFrom(room, entry.threadRootId),
      now: snoozeNow,
      currentUserId: myUserId,
      mx,
      useAuthentication,
      t,
      locale: i18n.language,
    });
    if (!pluginTitle) return model;
    const titleText = replaceMatrixUserIdsWithDisplayNames(room, pluginTitle);
    return {
      ...model,
      titleText,
      displayTitleText: truncateCompactThreadText(titleText, COMPACT_THREAD_TITLE_LIMIT),
    };
  }, [
    entry.threadRootId,
    i18n.language,
    metaVersion,
    mx,
    myUserId,
    pluginTitle,
    replyPreview,
    replySender,
    room,
    snoozeNow,
    t,
    threadRecord,
    useAuthentication,
  ]);

  const leadingBadges = useMemo(
    () =>
      showRoomBadge ? (
        <span className={css.RoomBadge} data-space-thread-room-badge={entry.roomId}>
          <RoomDot color={accentColor} />
          <span className={css.RoomBadgeName} {...ownDirectionLine}>
            {badgeLabel}
          </span>
        </span>
      ) : undefined,
    [accentColor, badgeLabel, entry.roomId, showRoomBadge]
  );

  const handleClick = useCallback(
    (rootId: string) => onOpenThread(entry.roomId, rootId),
    [entry.roomId, onOpenThread]
  );
  const handleSetResolved = useCallback(
    (rootId: string, resolved: boolean) => onSetResolved(entry.roomId, rootId, resolved),
    [entry.roomId, onSetResolved]
  );
  const handleUnsnooze = useCallback(
    (rootId: string) => onUnsnooze(entry.roomId, rootId),
    [entry.roomId, onUnsnooze]
  );
  const handlePin = useCallback(
    (rootId: string, isPinned: boolean) => onPin(entry.roomId, rootId, isPinned),
    [entry.roomId, onPin]
  );

  const actions = getCompactCardRowActions({
    rootId: entry.threadRootId,
    isResolved: viewModel.isResolved,
    pinned,
    canToggle,
    canPin,
    resolving,
    pinning,
    menuOpen,
  });

  return (
    <CompactThreadCardRow
      room={room}
      scrollRootRef={scrollRootRef}
      viewModel={viewModel}
      threadRecord={threadRecord}
      ignoredFilter={ignoredFilter}
      roomName={showRoomBadge ? badgeLabel : undefined}
      leadingBadges={leadingBadges}
      pinned={pinned}
      {...actions}
      menuOpen={menuOpen}
      passive={passive}
      resolveLabel={t('thread.resolve')}
      reopenLabel={t('threadActions.reopen')}
      snoozeLabel={t('thread.snooze')}
      unsnoozeLabel={t('thread.unsnooze')}
      onThreadClick={handleClick}
      onSetResolved={handleSetResolved}
      onUnsnooze={handleUnsnooze}
      onPin={handlePin}
      onOpenMenu={onOpenMenu}
    />
  );
});
