// A line diff for showing an agent's edit: the changed lines with a little
// context, powered by Rust `similar` via `../state/diffWasm`.

import { lineDiffHunksWasm, unifiedDiffWasm } from "../state/diffWasm";

interface DiffLine {
  op: " " | "+" | "-";
  text: string;
}

function splitLines(text: string): string[] {
  if (text === "") return [];
  const lines = text.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  return lines;
}

export type Hunk = DiffLine[] | { skipped: number };

/** The change from `a` to `b` as a unified diff (`@@ -1,3 +1,4 @@` hunks,
 *  `context` lines around each change); "" when they're the same. */
export function unifiedDiff(a: string, b: string, context = 3): string {
  return unifiedDiffWasm(a, b, context);
}

/** Where lines `from`–`to` (1-based) of `a` are in `b`, with the changes at their edges. */
export function movedLines(a: string, b: string, { from, to }: { from: number; to: number }): { from: number; to: number } {
  let start = from - 1;
  let end = to;
  for (const h of lineDiffHunksWasm(a, b)) {
    if (h.to < from - 1) start = from - 1 + h.bTo - h.to;
    else if (h.from <= from - 1) start = h.bFrom;
    if (h.to < to) end = to + h.bTo - h.to;
    else if (h.from <= to) end = h.bTo;
  }
  return { from: start + 1, to: end };
}

/** Build folded hunks and stats directly from WASM hunks without materializing
 *  DiffLine objects for skipped unchanged lines. */
export function compactDiff(a: string, b: string, context = 2): { hunks: Hunk[]; added: number; removed: number } {
  const x = splitLines(a);
  const y = splitLines(b);
  const raw = lineDiffHunksWasm(a, b);
  const out: Hunk[] = [];
  let added = 0;
  let removed = 0;
  let run: DiffLine[] = [];
  let prevTo = 0;
  let hasChange = false;

  for (const h of raw) {
    if (h.from === h.to && h.bFrom === h.bTo) continue;
    const gap = h.from - prevTo;
    if (!hasChange) {
      const leadStart = Math.max(0, h.from - context);
      if (leadStart > 0) out.push({ skipped: leadStart });
      for (let i = leadStart; i < h.from; i++) run.push({ op: " ", text: x[i] });
    } else if (gap <= 2 * context) {
      for (let i = prevTo; i < h.from; i++) run.push({ op: " ", text: x[i] });
    } else {
      const trailEnd = prevTo + context;
      for (let i = prevTo; i < trailEnd; i++) run.push({ op: " ", text: x[i] });
      out.push(run);
      run = [];
      out.push({ skipped: gap - 2 * context });
      for (let i = h.from - context; i < h.from; i++) run.push({ op: " ", text: x[i] });
    }
    for (let i = h.from; i < h.to; i++) run.push({ op: "-", text: x[i] });
    for (let j = h.bFrom; j < h.bTo; j++) run.push({ op: "+", text: y[j] });
    removed += h.to - h.from;
    added += h.bTo - h.bFrom;
    prevTo = h.to;
    hasChange = true;
  }

  if (!hasChange) {
    if (x.length > 0) out.push({ skipped: x.length });
    return { hunks: out, added: 0, removed: 0 };
  }

  const tail = x.length - prevTo;
  const trail = Math.min(tail, context);
  for (let i = prevTo; i < prevTo + trail; i++) run.push({ op: " ", text: x[i] });
  if (run.length) out.push(run);
  if (tail > context) out.push({ skipped: tail - context });
  return { hunks: out, added, removed };
}
