import type { AnnotationEntry } from '../../matrix/protocol/reactionAnnotations';

/** Keep a pill in place when its count changes, in the order each emoji first appeared. */
export const byFirstUse = (annotations: AnnotationEntry[]): AnnotationEntry[] =>
  annotations
    .map((annotation) => {
      let first = Infinity;
      annotation[1].forEach((event) => {
        first = Math.min(first, event.getTs());
      });
      return { annotation, first };
    })
    .sort((a, b) => a.first - b.first)
    .map(({ annotation }) => annotation);
