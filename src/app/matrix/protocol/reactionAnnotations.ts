import type { MatrixEvent } from 'matrix-js-sdk';
import type { Relations } from 'matrix-js-sdk/lib/models/relations';

export type AnnotationEntry = [string, Set<MatrixEvent>];

export const getActiveAnnotationsByKey = (relations: Relations | undefined): AnnotationEntry[] => {
  const groupedAnnotations = relations?.getSortedAnnotationsByKey() ?? [];

  return groupedAnnotations.reduce<AnnotationEntry[]>((entries, [key, events]) => {
    if (typeof key !== 'string') return entries;

    const activeEvents = Array.from(events).filter((event) => !event.isRedacted());
    if (activeEvents.length === 0) return entries;

    entries.push([key, new Set(activeEvents)]);
    return entries;
  }, []);
};

/** A custom reaction may have a shortcode in either of the client formats we receive. */
export const reactionShortcode = (events: Iterable<MatrixEvent>): string | undefined => {
  for (const event of events) {
    const content = event.getContent?.<Record<string, unknown>>();
    const shortcode = content?.shortcode ?? content?.['com.beeper.reaction.shortcode'];
    if (typeof shortcode === 'string' && shortcode.trim()) return shortcode;
  }
  return undefined;
};
