import { type ReactNode, type RefObject, useRef } from 'react';
import { Text } from 'folds';
import { useTranslation } from 'react-i18next';
import type { CrossRoomThreadIndexEntry } from '../../threads/cross-room/crossRoomThreadIndex';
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

const NOOP_REORDER = () => undefined;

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
  onReorderSections?: (order: CompactThreadSectionId[]) => void;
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
  const { t } = useTranslation();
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
      {pinError && (
        <Text role="alert" size="T200">
          {t('thread.pinFailed')}
        </Text>
      )}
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
          getCompactColumnSignal(section, (key, status) => {
            const entry = entryByKey.get(key);
            return (status === 'isUnread' && entry?.isUnread) || entry?.threadRecord.status[status];
          })
        }
        fixedDone={fixedDone}
        onToggleFold={onToggleSectionFold}
        onReorder={onReorderSections ?? NOOP_REORDER}
        renderCard={renderCard}
      />
    </div>
  );
}
