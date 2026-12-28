// Shared rectangular cell selection helpers for both spreadsheet tables
// (CSV/TSV/Parquet in TableGrid.svelte) and Markdown tables (tables.ts).

export type CellAlign = "left" | "center" | "right";

export interface CellPos {
  row: number;
  col: number;
}

export interface CellRange {
  anchor: CellPos;
  head: CellPos;
}

interface RangeBounds {
  top: number;
  bottom: number;
  left: number;
  right: number;
}

/** Normalized inclusive row/column bounds from `anchor` to `head`. */
export function rangeBounds({ anchor, head }: CellRange): RangeBounds {
  return {
    top: Math.min(anchor.row, head.row),
    bottom: Math.max(anchor.row, head.row),
    left: Math.min(anchor.col, head.col),
    right: Math.max(anchor.col, head.col),
  };
}

/** Whether (`row`, `col`) lies inside `range`. */
export function inRange(range: CellRange | null, row: number, col: number): boolean {
  if (!range) return false;
  const b = rangeBounds(range);
  return row >= b.top && row <= b.bottom && col >= b.left && col <= b.right;
}

/** All column indices covered by `range`, or `[fallbackCol]` when no range covers it. */
export function selectedColumns(range: CellRange | null, fallbackCol: number): number[] {
  if (!range) return [fallbackCol];
  const { left, right } = rangeBounds(range);
  const cols: number[] = [];
  for (let c = left; c <= right; c++) cols.push(c);
  return cols;
}

/** Common alignment across `cols` (null if mixed or unset). */
export function commonAlign(cols: readonly number[], alignOf: (col: number) => CellAlign | null): CellAlign | null {
  if (!cols.length) return null;
  const first = alignOf(cols[0]);
  if (!first) return null;
  return cols.every((c) => alignOf(c) === first) ? first : null;
}

/** Format a rectangular range of cells as TSV (rows by newline, cells by tab). */
export function formatCellsTsv(range: CellRange, valueAt: (row: number, col: number) => string): string {
  const { top, bottom, left, right } = rangeBounds(range);
  const lines: string[] = [];
  for (let r = top; r <= bottom; r++) {
    const cells: string[] = [];
    for (let c = left; c <= right; c++) cells.push(valueAt(r, c));
    lines.push(cells.join("\t"));
  }
  return lines.join("\n");
}
