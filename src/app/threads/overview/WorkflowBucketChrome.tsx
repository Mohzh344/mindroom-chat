import { useState } from 'react';
import { IconBell, IconCheck, IconClock, IconLoader, IconZzz } from '@tabler/icons-react';
import { useTranslation } from 'react-i18next';
import { localDigits } from '../../lib/localDigits';
import { motionAllowed } from '../../ui/listMotion';
import { iconSizeStyle } from '../../ui/iconSize';
import { COMPACT_THREAD_SECTION_ORDER, type CompactThreadSectionId } from './compactThreadSections';
import * as css from './WorkflowBucketChrome.css';

const WORKFLOW_BUCKET_ICONS = {
  needsYou: IconBell,
  working: IconLoader,
  later: IconClock,
  quiet: IconZzz,
  done: IconCheck,
} satisfies Record<CompactThreadSectionId, typeof IconBell>;

type BucketMotion = { count: number; prevCount?: number; turn: number };

type BucketSnapshot = {
  scopeKey: string;
  settled: boolean;
  buckets: ReadonlyMap<CompactThreadSectionId, BucketMotion>;
};

const isGrowing = (bucket: BucketMotion | undefined): boolean =>
  bucket?.prevCount !== undefined && bucket.count > bucket.prevCount;

export function useWorkflowBucketMotion({
  scopeKey,
  counts,
  countsSettled,
}: {
  scopeKey: string;
  counts: ReadonlyMap<CompactThreadSectionId, number>;
  countsSettled: boolean;
}) {
  const snapshot = (previous?: BucketSnapshot): BucketSnapshot => {
    const canAnimate =
      previous?.scopeKey === scopeKey && previous.settled && countsSettled && motionAllowed();
    return {
      scopeKey,
      settled: countsSettled,
      buckets: new Map(
        COMPACT_THREAD_SECTION_ORDER.map((id) => {
          const count = counts.get(id) ?? 0;
          const before = previous?.buckets.get(id);
          if (!canAnimate || !before) return [id, { count, turn: 0 }];
          if (before.count === count) return [id, before];
          return [id, { count, prevCount: before.count, turn: before.turn + 1 }];
        })
      ),
    };
  };
  const [seen, setSeen] = useState(() => snapshot());
  // Resolve new scopes and settling transitions before the headers commit, not in an effect.
  let current = seen;
  if (
    seen.scopeKey !== scopeKey ||
    seen.settled !== countsSettled ||
    COMPACT_THREAD_SECTION_ORDER.some((id) => seen.buckets.get(id)?.count !== (counts.get(id) ?? 0))
  ) {
    current = snapshot(seen);
    setSeen(current);
  }

  return current.buckets;
}

export type WorkflowBucketMotion = ReturnType<typeof useWorkflowBucketMotion>;

type BucketChromeProps = { id: CompactThreadSectionId; motion?: WorkflowBucketMotion };

export function WorkflowBucketIcon({ id, motion }: BucketChromeProps) {
  const Icon = WORKFLOW_BUCKET_ICONS[id];
  const bucket = motion?.get(id);
  return (
    <span
      className={css.BucketIcon}
      data-workflow-bucket-icon={id}
      data-gesture={isGrowing(bucket) || undefined}
      aria-hidden="true"
    >
      <Icon key={bucket?.turn} className={css.Glyph} style={iconSizeStyle(16)} />
    </span>
  );
}

export function WorkflowBucketCount({ id, value, motion }: BucketChromeProps & { value: number }) {
  const { i18n } = useTranslation();
  const bucket = motion?.get(id);
  const from = bucket?.prevCount;
  const turn = bucket?.turn ?? 0;
  const digits = (count: number) => localDigits(String(count), i18n?.language);
  return (
    <span className={css.CountSlot}>
      <span
        className={css.WorkflowCount}
        data-workflow-count={id}
        data-roll={from === undefined ? undefined : from < value ? 'up' : 'down'}
      >
        {from !== undefined && (
          <span key={`out-${turn}`} className={css.RollOut} aria-hidden="true">
            {digits(from)}
          </span>
        )}
        <span key={`in-${turn}`} className={from === undefined ? undefined : css.RollIn}>
          {digits(value)}
        </span>
      </span>
      {id === 'needsYou' && isGrowing(bucket) && (
        <span
          key={`ping-${turn}`}
          className={css.PingDot}
          data-workflow-ping="true"
          aria-hidden="true"
        />
      )}
    </span>
  );
}
