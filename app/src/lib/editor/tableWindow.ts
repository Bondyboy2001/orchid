import { precomputedColumnWidths, type Table } from "./blocks";
import { INLINE_SYNTAX } from "./widgets";

const MARGIN = 24;

// Reserve column space from the whole table. Native auto layout can still
// expand a column for a wider glyph instead of clipping the text.
export function columnWidths({ header, rows }: Table): number[] | null {
  if (rows.length < 500 || !header.some(Boolean)) return null;
  const pre = precomputedColumnWidths(header, rows);
  if (pre !== undefined) return pre;
  const widths = header.map(() => 0);
  for (const row of rows) {
    if (row.every((text) => !text)) return null;
    for (let i = 0; i < row.length; i++) {
      const text = row[i];
      if (text.length > 32 || INLINE_SYNTAX.test(text) || /[\t\r\n]/.test(text)) return null;
      let em = 0;
      for (const c of text) em += c >= "0" && c <= "9" ? 0.65 : c === " " ? 0.35 : /[a-z.,:;-]/.test(c) ? 0.68 : 1;
      widths[i] = Math.max(widths[i], em);
    }
  }
  return header.every((text) => text.length <= 32 && !INLINE_SYNTAX.test(text)) ? widths : null;
}

export class TableWindow {
  private first = 0;
  private last = 0;
  private height = 0;
  private readonly mounted = new Map<number, HTMLTableRowElement>();

  constructor(
    private readonly body: HTMLTableSectionElement,
    private readonly count: number,
    private readonly render: (index: number) => HTMLTableRowElement,
    private readonly repaint: () => void,
  ) {
    this.draw(0, MARGIN * 3);
  }

  cell(row: number, col: number) {
    const index = row - 1;
    if (index < 0 || index >= this.count) return null;
    if (!this.mounted.has(index)) this.draw(index - MARGIN, index + MARGIN + 1);
    return this.mounted.get(index)?.cells[col] ?? null;
  }

  /** Every row, to print. */
  drawAll() {
    this.draw(0, this.count);
  }

  measure(top: number, bottom: number, scale: number) {
    const height = this.mounted.get(this.first)?.getBoundingClientRect().height ?? 0;
    if (!height) return;
    const y = this.body.getBoundingClientRect().top;
    const start = Math.max(0, Math.min(this.count - 1, Math.floor((top - y) / height)));
    const end = Math.max(start + 1, Math.min(this.count, Math.ceil((bottom - y) / height)));
    if (this.height === height / scale &&
      (this.first === 0 || start >= this.first + MARGIN / 2) &&
      (this.last === this.count || end <= this.last - MARGIN / 2)) return;
    return () => {
      this.height = height / scale;
      this.draw(start - MARGIN, end + MARGIN);
    };
  }

  private draw(from: number, to: number) {
    this.first = Math.max(0, from);
    this.last = Math.min(this.count, to);
    const indices = Array.from({ length: this.last - this.first }, (_, i) => this.first + i);
    // Never detach the focused cell, even on a jump to the other end.
    for (const [index, tr] of this.mounted) {
      if (index >= this.first && index < this.last) continue;
      if (tr.contains(document.activeElement)) {
        if (index < this.first) indices.unshift(index);
        else indices.push(index);
      } else {
        tr.remove();
        this.mounted.delete(index);
      }
    }
    for (const spacer of this.body.querySelectorAll("tr[aria-hidden]")) spacer.remove();
    let next = this.body.firstElementChild;
    let pos = 0;
    const gap = (n: number) => {
      if (!n) return;
      const spacer = document.createElement("tr");
      spacer.setAttribute("aria-hidden", "true");
      spacer.style.height = this.height ? `${n * this.height}px` : `calc(${2.1 * n}em + ${n}px)`;
      this.body.insertBefore(spacer, next);
    };
    for (const index of indices) {
      gap(index - pos);
      const existing = this.mounted.get(index);
      if (existing) next = existing.nextElementSibling;
      else {
        const tr = this.render(index);
        tr.setAttribute("aria-rowindex", String(index + 2));
        this.body.insertBefore(tr, next);
        this.mounted.set(index, tr);
      }
      pos = index + 1;
    }
    gap(this.count - pos);
    this.repaint();
  }
}
