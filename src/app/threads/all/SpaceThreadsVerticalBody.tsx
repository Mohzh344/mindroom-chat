import { type ReactNode, type RefObject, useRef } from 'react';
import type { CrossRoomThreadIndexEntry } from '../../threads/cross-room/crossRoomThreadIndex';
import {
  CompactCardList,
  PinFailedAlert,
  renderCompactSections,
} from '../../threads/overview/CompactThreadCardChrome';
import type { CompactThreadSectionId } from '../../threads/overview/compactThreadSections';
import type { CompactBlockGroup } from '../../threads/overview/compactBlockGroups';
import { useVirtualCompactList } from '../../threads/overview/useVirtualCompactList';
import { type ScrollAnchorMemory, useScrollAnchorMemory } from '../../ui/scrollAnchorMemory';
import type { WorkflowBucketMotion } from '../../threads/overview/WorkflowBucketChrome';
import type { SpaceRoomItem } from './roomCatalog';
import * as css from './SpaceThreads.css';

export type SpaceThreadsVerticalBodyProps = {
  bucketMotion?: WorkflowBucketMotion;
  groupDescriptors: readonly CompactBlockGroup[];
  foldedSections: readonly CompactThreadSectionId[];
  entryByKey: ReadonlyMap<string, CrossRoomThreadIndexEntry>;
  roomsById: ReadonlyMap<string, SpaceRoomItem>;
  scrollMemory: ScrollAnchorMemory;
  scrollMemoryKey: string;
  menuKey?: string;
  indexPending: boolean;
  pinError: boolean;
  getRowId: (row: Element) => string | undefined;
  notice?: ReactNode;
  fixedDone: boolean;
  onToggleSectionFold: (id: CompactThreadSectionId) => void;
  renderCard: (key: string, rowScrollRef: RefObject<HTMLDivElement | null>) => ReactNode;
};

/** Vertical virtualized list body for SpaceThreadsList, mounted only when Columns mode is off. */
export function SpaceThreadsVerticalBody({
  groupDescriptors,
  foldedSections,
  bucketMotion,
  entryByKey,
  roomsById,
  scrollMemory,
  scrollMemoryKey,
  menuKey,
  indexPending,
  pinError,
  getRowId,
  notice,
  fixedDone,
  onToggleSectionFold,
  renderCard,
}: SpaceThreadsVerticalBodyProps) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const blocks = useVirtualCompactList(groupDescriptors, {
    scrollRef,
    contentRef,
    memory: scrollMemory,
    roomId: scrollMemoryKey,
    protectedId: menuKey,
    records: entryByKey,
    indexPending,
    getRowId,
  });

  useScrollAnchorMemory({
    ...blocks.scrollAnchorProps,
    ready:
      blocks.placeReady &&
      blocks.liveIds.some((key) => roomsById.has(entryByKey.get(key)?.roomId ?? '')),
  });

  return (
    <div
      ref={scrollRef}
      className={css.ThreadListScroll}
      data-space-threads-list="true"
      data-compact-card-count={blocks.ids.length}
      data-cards-pending={!blocks.extentComplete || undefined}
      tabIndex={-1}
    >
      <CompactCardList ref={contentRef} scrollRef={scrollRef} liveIds={blocks.liveIds}>
        {pinError && <PinFailedAlert />}
        {notice}
        {renderCompactSections({
          groupDescriptors,
          bucketMotion,
          rows: blocks.rows,
          folded: foldedSections,
          fixedDone,
          onToggle: onToggleSectionFold,
          scrollRef,
          renderCard: (key) => renderCard(key, scrollRef),
        })}
      </CompactCardList>
    </div>
  );
}
