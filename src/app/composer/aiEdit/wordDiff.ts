export type DiffPart = { kind: 'same' | 'removed' | 'added'; text: string };

/** Exact LCS over words, punctuation and whitespace; bound the matrix for very large drafts. */
export const wordDiff = (before: string, after: string): DiffPart[] => {
  const tokenize = (text: string) => text.match(/[\p{L}\p{N}\p{M}_]+|\s+|[^\s]/gu) ?? [];
  const a = tokenize(before);
  const b = tokenize(after);
  const parts: DiffPart[] = [];
  const push = (kind: DiffPart['kind'], text: string) => {
    if (!text) return;
    const last = parts.at(-1);
    if (last?.kind === kind) last.text += text;
    else parts.push({ kind, text });
  };
  let i = 0;
  let j = 0;
  while (i < a.length && a[i] === b[j]) {
    push('same', a[i++]!);
    j += 1;
  }
  let m = a.length;
  let n = b.length;
  while (m > i && n > j && a[m - 1] === b[n - 1]) {
    m -= 1;
    n -= 1;
  }
  const width = n - j + 1;
  const cells = (m - i + 1) * width;
  if (cells > 1_000_000) {
    push('removed', a.slice(i, m).join(''));
    push('added', b.slice(j, n).join(''));
  } else {
    const lcs = new Uint32Array(cells);
    const index = (x: number, y: number) => (x - i) * width + y - j;
    for (let x = m - 1; x >= i; x -= 1) {
      for (let y = n - 1; y >= j; y -= 1) {
        lcs[index(x, y)] =
          a[x] === b[y]
            ? 1 + lcs[index(x + 1, y + 1)]!
            : Math.max(lcs[index(x + 1, y)]!, lcs[index(x, y + 1)]!);
      }
    }
    let x = i;
    let y = j;
    while (x < m || y < n) {
      if (x < m && y < n && a[x] === b[y]) {
        push('same', a[x++]!);
        y += 1;
      } else if (x < m && (y === n || lcs[index(x + 1, y)]! >= lcs[index(x, y + 1)]!))
        push('removed', a[x++]!);
      else push('added', b[y++]!);
    }
  }
  push('same', a.slice(m).join(''));
  return parts;
};
