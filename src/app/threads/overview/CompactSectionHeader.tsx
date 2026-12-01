import { Button, Icon, Icons, Text } from 'folds';
import { useTranslation } from 'react-i18next';
import { CompactStaleCleanupButton, type StaleCleanupAction } from './CompactStaleThreadsDivider';
import * as css from './CompactRoomView.css';
import type { CompactThreadSectionId } from './compactThreadSections';

import {
  WorkflowBucketCount,
  WorkflowBucketIcon,
  type WorkflowBucketMotion,
} from './WorkflowBucketChrome';

export type CompactSectionHeaderProps = {
  id: CompactThreadSectionId;
  count: number;
  closed: boolean;
  emptyLabel?: string;
  onToggle?: () => void;
  motionRow?: string;
  motion?: WorkflowBucketMotion;
  staleAction?: StaleCleanupAction;
};

/** Collapsible workflow section header shared by Compact room views and Space Threads. */
export function CompactSectionHeader({
  id,
  count,
  closed,
  emptyLabel,
  onToggle,
  motionRow,
  motion,
  staleAction,
}: CompactSectionHeaderProps) {
  const { t } = useTranslation();
  const label = (
    <>
      <WorkflowBucketIcon id={id} motion={motion} />
      <Text size="B300">
        {`${t(`thread.workflow.${id}`)} · `}
        <WorkflowBucketCount id={id} value={count} motion={motion} />
      </Text>
    </>
  );
  return (
    <div className={css.SectionHeader} data-motion-row={motionRow} data-compact-section={id}>
      <Button
        as={onToggle ? 'button' : 'div'}
        size="300"
        variant="Secondary"
        fill="None"
        radii="300"
        aria-expanded={onToggle ? !closed : undefined}
        onClick={onToggle}
        before={
          onToggle && (
            <Icon
              size="100"
              src={closed ? Icons.ChevronRight : Icons.ChevronBottom}
              data-directional={closed || undefined}
            />
          )
        }
      >
        {label}
      </Button>
      {emptyLabel && (
        <Text
          as="span"
          size="T200"
          priority="300"
          className={css.SectionEmptyHint}
          data-compact-section-empty={id}
        >
          {emptyLabel}
        </Text>
      )}
      {id === 'quiet' && staleAction && staleAction.count > 0 && (
        <CompactStaleCleanupButton action={staleAction} trigger="quiet-header" />
      )}
    </div>
  );
}
