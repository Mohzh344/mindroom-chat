import { getMxIdLocalPart } from '../../matrix/matrix';
import { splitUserIdSuffix } from '../../matrix/room';
import { hasMatrixUserId, replaceMatrixUserIds } from './threadMessagePreview';
import { collectThreadPeopleIds, getThreadRecordPeopleIds } from './threadPeopleFilter';
import type { ThreadRecord } from './types';

/** Splits canonical free text. The calling filter model has already removed DSL tokens. */
export const threadFreeTextTerms = (text: string | undefined): string[] =>
  (text ?? '').toLowerCase().trim().split(/\s+/).filter(Boolean);

export const matchesAnyThreadFreeTextTerm = (value: string, terms: readonly string[]): boolean => {
  const text = value.toLowerCase();
  return terms.some((term) => text.includes(term));
};

const stripSearchNameSuffix = (name: string | undefined, userId: string): string | undefined => {
  if (name === undefined) return undefined;
  // SDK names do not isolate the ID; MindRoom labels do.
  const plainSuffix = ` (${userId})`;
  return name.length > plainSuffix.length && name.endsWith(plainSuffix)
    ? name.slice(0, -plainSuffix.length)
    : splitUserIdSuffix(name, userId)[0];
};

export const threadPersonSearchNames = (userId: string, ...names: (string | undefined)[]) =>
  [getMxIdLocalPart(userId), ...names]
    .map((name) => stripSearchNameSuffix(name, userId))
    .filter((name): name is string => !!name && name.trim() !== userId);

export const threadRecordSearchNames = (
  record: ThreadRecord,
  displayName?: (id: string) => string | undefined,
  rootSender?: string
): string[] => {
  const { lastSenderId, lastSenderDisplayName } = record.presentation;
  return collectThreadPeopleIds(rootSender, getThreadRecordPeopleIds(record)).flatMap((id) =>
    threadPersonSearchNames(
      id,
      displayName?.(id),
      id === lastSenderId ? lastSenderDisplayName : undefined
    )
  );
};

const threadRecordTextFields = (presentation: ThreadRecord['presentation']) => [
  presentation.summaryText,
  presentation.primarySummaryText,
  presentation.recentThreadSummaryText,
  presentation.rootPreviewText,
  presentation.latestReplyPreviewText,
];

export const threadRecordHasMatrixUserId = ({ presentation }: ThreadRecord): boolean =>
  threadRecordTextFields(presentation).some((text) => !!text && hasMatrixUserId(text));

export const threadRecordSearchText = (
  { presentation, status }: ThreadRecord,
  displayName?: (id: string) => string | undefined
): string => {
  const fields = threadRecordTextFields(presentation).filter((text): text is string => !!text);
  const cleanName = (id: string) => stripSearchNameSuffix(displayName?.(id), id);
  const text = displayName ? fields.map((field) => replaceMatrixUserIds(field, cleanName)) : fields;
  return [...text, ...status.tags].filter(Boolean).join(' ');
};
