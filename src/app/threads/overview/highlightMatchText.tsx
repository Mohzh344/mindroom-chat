import type { ReactNode } from 'react';
import * as css from './CompactThreadCard.css';

/** Literal, case-insensitive matches. Prefer the longer term when two start at the same offset. */
export function highlightMatchText(text: string, terms: readonly string[]): ReactNode {
  if (terms.length === 0) return text;
  const pattern = new RegExp(
    [...new Set(terms)]
      .sort((a, b) => b.length - a.length)
      .map((term) => term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
      .join('|'),
    'giu'
  );
  const parts: ReactNode[] = [];
  let offset = 0;
  for (const { 0: match, index } of text.matchAll(pattern)) {
    parts.push(
      text.slice(offset, index),
      <mark key={index} className={css.SearchHighlight}>
        {match}
      </mark>
    );
    offset = index + match.length;
  }
  if (!parts.length) return text;
  parts.push(text.slice(offset));
  return parts;
}
