// Unified diff по строкам (LCS): файлы стеков маленькие, внешняя зависимость не нужна.

export function unifiedDiff(oldText: string, newText: string, oldName = 'было', newName = 'стало', context = 3): string {
  const a = oldText === '' ? [] : oldText.split('\n');
  const b = newText === '' ? [] : newText.split('\n');
  // lcs[i][j] = длина LCS хвостов a[i..] и b[j..]
  const lcs = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) lcs[i][j] = a[i] === b[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
  }
  const ops: { t: ' ' | '-' | '+'; s: string }[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      ops.push({ t: ' ', s: a[i++] });
      j++;
    }
    else if (i < a.length && (j === b.length || lcs[i + 1][j] >= lcs[i][j + 1])) ops.push({ t: '-', s: a[i++] });
    else ops.push({ t: '+', s: b[j++] });
  }
  const changed = ops.flatMap((o, k) => (o.t === ' ' ? [] : [k]));
  if (!changed.length) return '';
  // ближние изменения (расстояние <= 2*context) попадают в один hunk
  const hunks: [number, number][] = [];
  for (const k of changed) {
    const last = hunks.at(-1);
    if (last && k - last[1] <= 2 * context) last[1] = k;
    else hunks.push([k, k]);
  }
  const out = [`--- ${oldName}`, `+++ ${newName}`];
  for (const [from, to] of hunks) {
    const s = Math.max(0, from - context);
    const e = Math.min(ops.length, to + context + 1);
    const slice = ops.slice(s, e);
    const before = ops.slice(0, s).filter((o) => o.t !== '+').length;
    const after = ops.slice(0, s).filter((o) => o.t !== '-').length;
    const nOld = slice.filter((o) => o.t !== '+').length;
    const nNew = slice.filter((o) => o.t !== '-').length;
    out.push(`@@ -${before + (nOld ? 1 : 0)},${nOld} +${after + (nNew ? 1 : 0)},${nNew} @@`, ...slice.map((o) => o.t + o.s));
  }
  return out.join('\n') + '\n';
}
