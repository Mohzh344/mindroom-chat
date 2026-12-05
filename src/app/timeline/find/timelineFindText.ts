const blockTags = new Set(
  'blockquote br caption details div h1 h2 h3 h4 h5 h6 hr li ol p pre section summary table tbody td th thead tr ul'.split(
    ' '
  )
);
export const isFindBlock = (tag: string): boolean => blockTags.has(tag);
export const isFindPreformatted = (tag: string): boolean => tag === 'pre' || tag === 'code';

/** Builds the rendered text projection. The same offsets can be mapped back to real text nodes. */
export function createFindText<T>(
  map?: (source: T, start: number, end: number, offset: number, length: number) => void
) {
  let text = '';
  let pendingSpace: { source?: T; offset: number; length: number } | undefined;
  const append = (value: string, source?: T, offset = 0, length = value.length) => {
    const start = text.length;
    text += value;
    if (source !== undefined) map?.(source, start, text.length, offset, length);
  };
  const flushSpace = () => {
    if (pendingSpace && text)
      append(' ', pendingSpace.source, pendingSpace.offset, pendingSpace.length);
    pendingSpace = undefined;
  };
  return {
    blockBreak: () => {
      pendingSpace ??= { offset: 0, length: 0 };
    },
    add: (value: string, preserve: boolean, source?: T) => {
      const run = (start: number, end: number) => {
        if (start === end) return;
        flushSpace();
        append(value.slice(start, end), source, start);
      };
      let offset = 0;
      if (!preserve) {
        for (const { index, 0: space } of value.matchAll(/[\t\n\f\r ]+/g)) {
          run(offset, index);
          if (pendingSpace?.length === undefined || pendingSpace.length === 0) {
            pendingSpace = { source, offset: index, length: space.length };
          }
          offset = index + space.length;
        }
      }
      run(offset, value.length);
    },
    text: () => text,
  };
}
