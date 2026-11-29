import { type ReactNode, type RefObject, useRef } from 'react';
import type { CrossRoomThreadIndexEntry } from '../../threads/cross-room/crossRoomThreadIndex';
import { PinFailedAlert } from '../overview/CompactThreadCardChrome';
import {
  CompactThreadColumns,
  getCompactColumnSignal,
} from '../../threads/overview/CompactThreadColumns';
import type {
  CompactThreadSection,
  CompactThreadSectionId,
} from '../../threads/overview/compactThreadSections';
import { useCompactColumnsBoard } from '../../threads/overview/useCompactColumnsBoard';
import type { ScrollAnchorMemory } from '../../ui/scrollAnchorMemory';
import type { CompactTimeBandId } from '../../threads/overview/compactTimeBands';
import type { WorkflowBucketMotion } from '../../threads/overview/WorkflowBucketChrome';
import * as css from './SpaceThreads.css';

export type SpaceThreadsColumnsBodyProps = {
  bucketMotion?: WorkflowBucketMotion;
  bandBeforeId?: ReadonlyMap<string, CompactTimeBandId>;
  sections: readonly CompactThreadSection[];
  foldedSections: readonly CompactThreadSectionId[];
  sectionOrder?: readonly CompactThreadSectionId[];
  entryByKey: ReadonlyMap<string, CrossRoomThreadIndexEntry>;
  scrollMemory: ScrollAnchorMemory;
  scrollMemoryKey: string;
  pinError: boolean;
  cardIdOf: (card: HTMLElement) => string | undefined;
  fixedDone: boolean;
  onToggleSectionFold: (id: CompactThreadSectionId) => void;
  onReorderSections: (order: CompactThreadSectionId[]) => void;
  renderCard: (key: string, rowScrollRef: RefObject<HTMLDivElement | null>) => ReactNode;
};

/**
 * Columns-mode body for SpaceThreadsList. Mounted exclusively while Columns mode is active so
 * `useVirtualCompactList` never observes or measures cards inside the multi-column board.
 */
export function SpaceThreadsColumnsBody({
  sections,
  foldedSections,
  bucketMotion,
  bandBeforeId,
  sectionOrder,
  entryByKey,
  scrollMemory,
  scrollMemoryKey,
  pinError,
  cardIdOf,
  fixedDone,
  onToggleSectionFold,
  onReorderSections,
  renderCard,
}: SpaceThreadsColumnsBodyProps) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const board = useCompactColumnsBoard({
    viewRef: scrollRef,
    scopeKey: scrollMemoryKey,
    sections,
    folded: foldedSections,
    scrollMemory,
    idOf: cardIdOf,
  });

  return (
    <div
      ref={scrollRef}
      className={css.ThreadListColumns}
      data-space-threads-list="true"
      data-compact-card-count={board.allOpenIds.length}
      tabIndex={-1}
    >
      {pinError && <PinFailedAlert />}
      <CompactThreadColumns
        boardRef={board.boardRef}
        sections={sections}
        folded={foldedSections}
        fullOrder={sectionOrder}
        columnLimits={board.limits}
        onShowMore={board.showMore}
        scrollTops={board.scrollTops}
        bucketMotion={bucketMotion}
        bandBeforeId={bandBeforeId}
        getSignal={(section) =>
          getCompactColumnSignal(section, (key, status) =>
            entryByKey.get(key)?.threadRecord.status[status]
          )
        }
        fixedDone={fixedDone}
        onToggleFold={onToggleSectionFold}
        onReorder={onReorderSections}
        renderCard={renderCard}
      />
    </div>
  );
}
