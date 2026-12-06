/** Text helpers for recorded content: markdown to plain text, and line diffs. */

/** Markdown reduced to readable plain text, for clamped previews. Keeps code spans' text. */
export function plainText(markdown: string): string {
  return markdown
    .replace(/```[a-z0-9_-]*\n?/gi, '')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/(^|[^*])\*([^*\n]+)\*/g, '$1$2')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/^\s*[-*]\s+/gm, '· ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export type DiffLine = { op: 'same' | 'add' | 'del'; text: string };

/**
 * Line diff by longest common subsequence. Inputs past `limit` lines fall back
 * to whole-block replace, which keeps a pathological pair from stalling the UI.
 */
export function diffLines(before: string, after: string, limit = 1500): DiffLine[] {
  const a = before.split('\n');
  const b = after.split('\n');
  if (a.length > limit || b.length > limit) {
    return [...a.map((text) => ({ op: 'del' as const, text })), ...b.map((text) => ({ op: 'add' as const, text }))];
  }
  const m = a.length;
  const n = b.length;
  const lcs: number[][] = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0));
  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) lcs[i]![j] = a[i] === b[j] ? lcs[i + 1]![j + 1]! + 1 : Math.max(lcs[i + 1]![j]!, lcs[i]![j + 1]!);
  }
  const out: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (a[i] === b[j]) {
      out.push({ op: 'same', text: a[i]! });
      i++;
      j++;
    } else if (lcs[i + 1]![j]! >= lcs[i]![j + 1]!) out.push({ op: 'del', text: a[i++]! });
    else out.push({ op: 'add', text: b[j++]! });
  }
  while (i < m) out.push({ op: 'del', text: a[i++]! });
  while (j < n) out.push({ op: 'add', text: b[j++]! });
  return out;
}

/** Collapse runs of unchanged lines longer than `context * 2` to a marker. */
export function foldDiff(lines: DiffLine[], context = 2): Array<DiffLine | { op: 'fold'; count: number }> {
  const out: Array<DiffLine | { op: 'fold'; count: number }> = [];
  let k = 0;
  while (k < lines.length) {
    if (lines[k]!.op !== 'same') {
      out.push(lines[k++]!);
      continue;
    }
    let end = k;
    while (end < lines.length && lines[end]!.op === 'same') end++;
    const run = end - k;
    const head = k === 0 ? 0 : context;
    const tail = end === lines.length ? 0 : context;
    if (run > head + tail + 1) {
      out.push(...lines.slice(k, k + head));
      out.push({ op: 'fold', count: run - head - tail });
      out.push(...lines.slice(end - tail, end));
    } else out.push(...lines.slice(k, end));
    k = end;
  }
  return out;
}
