/**
 * Cleanroom Myers O(ND) line diff and unified patch generator.
 */

export interface DiffHunkLine {
  type: 'context' | 'add' | 'del';
  text: string;
}

const MAX_MYERS_EDIT_DISTANCE = 2000;

function fallbackPrefixSuffixDiff(a: string[], b: string[]): DiffHunkLine[] {
  const n = a.length;
  const m = b.length;
  const out: DiffHunkLine[] = [];
  let commonPrefix = 0;
  while (commonPrefix < n && commonPrefix < m && a[commonPrefix] === b[commonPrefix]) {
    commonPrefix++;
  }
  let commonSuffix = 0;
  while (
    commonSuffix < n - commonPrefix &&
    commonSuffix < m - commonPrefix &&
    a[n - 1 - commonSuffix] === b[m - 1 - commonSuffix]
  ) {
    commonSuffix++;
  }
  for (let i = 0; i < commonPrefix; i++) out.push({ type: 'context', text: a[i]! });
  for (let i = commonPrefix; i < n - commonSuffix; i++) out.push({ type: 'del', text: a[i]! });
  for (let j = commonPrefix; j < m - commonSuffix; j++) out.push({ type: 'add', text: b[j]! });
  for (let i = n - commonSuffix; i < n; i++) out.push({ type: 'context', text: a[i]! });
  return out;
}

/** Computes Myers shortest edit script ops (`' '='|' '+'|'-'`) between line arrays `a` and `b`. */
function myersDiffOps(a: string[], b: string[]): DiffHunkLine[] {
  const n = a.length;
  const m = b.length;
  if (n === 0 && m === 0) return [];
  if (n === 0) return b.map((text) => ({ type: 'add', text }));
  if (m === 0) return a.map((text) => ({ type: 'del', text }));

  // Bound DP table on huge pathological inputs (>8000 combined lines)
  if (n + m > 8000) {
    return fallbackPrefixSuffixDiff(a, b);
  }

  const max = n + m;
  const maxD = Math.min(max, MAX_MYERS_EDIT_DISTANCE);
  const offset = max;
  const v = new Int32Array(2 * max + 1);
  v.fill(-1);
  v[offset + 1] = 0;
  const trace: Int32Array[] = [];

  let foundD = -1;
  outer: for (let d = 0; d <= maxD; d++) {
    // Store only the active [-d, +d] diagonal window so trace grows quadratically in d, not d * (n + m)
    trace.push(v.subarray(offset - d, offset + d + 1).slice());
    for (let k = -d; k <= d; k += 2) {
      const kIdx = offset + k;
      let x: number;
      if (k === -d || (k !== d && v[kIdx - 1]! < v[kIdx + 1]!)) {
        x = v[kIdx + 1]!;
      } else {
        x = v[kIdx - 1]! + 1;
      }
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x++;
        y++;
      }
      v[kIdx] = x;
      if (x >= n && y >= m) {
        foundD = d;
        break outer;
      }
    }
  }

  if (foundD < 0) {
    return fallbackPrefixSuffixDiff(a, b);
  }

  const rev: DiffHunkLine[] = [];
  let x = n;
  let y = m;
  for (let d = foundD; d >= 0; d--) {
    if (d === 0) {
      while (x > 0 && y > 0) {
        rev.push({ type: 'context', text: a[x - 1]! });
        x--;
        y--;
      }
      break;
    }
    const prevV = trace[d]!;
    const k = x - y;
    const prevK =
      k === -d || (k !== d && prevV[d + k - 1]! < prevV[d + k + 1]!)
        ? k + 1
        : k - 1;
    const prevX = prevV[d + prevK]!;
    const prevY = prevX - prevK;

    while (x > prevX && y > prevY) {
      rev.push({ type: 'context', text: a[x - 1]! });
      x--;
      y--;
    }
    if (x > prevX) {
      rev.push({ type: 'del', text: a[x - 1]! });
    } else if (y > prevY) {
      rev.push({ type: 'add', text: b[y - 1]! });
    }
    x = prevX;
    y = prevY;
  }

  rev.reverse();
  return rev;
}

/**
 * Generates a unified diff string (`@@ -oldStart,oldLen +newStart,newLen @@` hunks)
 * with configurable surrounding context lines (default 3).
 */
export function computeUnifiedDiff(
  fromText: string,
  toText: string,
  opts: { contextLines?: number; fromLabel?: string; toLabel?: string; includeHeader?: boolean } = {},
): string {
  const fromNorm = fromText.replace(/\r\n/g, '\n');
  const toNorm = toText.replace(/\r\n/g, '\n');
  if (fromNorm === toNorm) return '';

  const a = fromNorm === '' ? [] : fromNorm.split('\n');
  const b = toNorm === '' ? [] : toNorm.split('\n');
  const ops = myersDiffOps(a, b);
  const ctx = Math.max(0, opts.contextLines ?? 3);

  const changeIndices: number[] = [];
  for (let i = 0; i < ops.length; i++) {
    if (ops[i]!.type !== 'context') changeIndices.push(i);
  }
  if (changeIndices.length === 0) return '';

  // Group nearby changes into unified hunks
  const ranges: Array<{ start: number; end: number }> = [];
  for (const idx of changeIndices) {
    const start = Math.max(0, idx - ctx);
    const end = Math.min(ops.length - 1, idx + ctx);
    const prev = ranges[ranges.length - 1];
    if (prev && start <= prev.end + 1) {
      prev.end = Math.max(prev.end, end);
    } else {
      ranges.push({ start, end });
    }
  }

  const out: string[] = [];
  if (opts.includeHeader) {
    out.push(`--- ${opts.fromLabel ?? 'a'}`);
    out.push(`+++ ${opts.toLabel ?? 'b'}`);
  }

  // Compute starting 1-based line numbers at each op index
  let oldLineAt = 1;
  let newLineAt = 1;
  const oldPos = new Int32Array(ops.length);
  const newPos = new Int32Array(ops.length);
  for (let i = 0; i < ops.length; i++) {
    oldPos[i] = oldLineAt;
    newPos[i] = newLineAt;
    const t = ops[i]!.type;
    if (t === 'context' || t === 'del') oldLineAt++;
    if (t === 'context' || t === 'add') newLineAt++;
  }

  for (const r of ranges) {
    const slice = ops.slice(r.start, r.end + 1);
    const oldCount = slice.filter((o) => o.type !== 'add').length;
    const newCount = slice.filter((o) => o.type !== 'del').length;
    const oldStart = oldCount === 0 ? Math.max(0, oldPos[r.start]! - 1) : oldPos[r.start]!;
    const newStart = newCount === 0 ? Math.max(0, newPos[r.start]! - 1) : newPos[r.start]!;
    out.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`);
    for (const op of slice) {
      const prefix = op.type === 'add' ? '+' : op.type === 'del' ? '-' : ' ';
      out.push(`${prefix}${op.text}`);
    }
  }

  return out.join('\n');
}
