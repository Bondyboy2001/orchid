// The file tree's keys, as Finder's list has them: up and down move between
// rows; right opens a folder, or goes into one that's open; left closes it, or
// goes up to the folder a row is in; Enter opens a file or a folder.

export type TreeRow = { kind: string; depth: number; expanded: boolean };

/** What a key does at row `at`: move to a row, open or close a folder, or
 *  open the row as a click would. */
type TreeStep = { focus: number } | { toggle: number } | { open: number };

export function treeStep(key: string, rows: readonly TreeRow[], at: number): TreeStep | null {
  const row = rows[at];
  if (!row) return null;
  const folder = row.kind === "folder";
  switch (key) {
    case "ArrowDown":
      return at + 1 < rows.length ? { focus: at + 1 } : null;
    case "ArrowUp":
      return at > 0 ? { focus: at - 1 } : null;
    case "Home":
      return at > 0 ? { focus: 0 } : null;
    case "End":
      return at < rows.length - 1 ? { focus: rows.length - 1 } : null;
    case "ArrowRight":
      if (!folder) return null;
      if (!row.expanded) return { toggle: at };
      return rows[at + 1]?.depth > row.depth ? { focus: at + 1 } : null;
    case "ArrowLeft": {
      if (folder && row.expanded) return { toggle: at };
      for (let i = at - 1; i >= 0; i--) if (rows[i].depth < row.depth) return { focus: i };
      return null;
    }
    case "Enter":
      return { open: at };
    default:
      return null;
  }
}

/** The scroll that brings row `at` (each `rowHeight` tall, the first `pad`
 *  below the top) into a view `height` tall now scrolled to `scrollTop`; the
 *  same scroll if it's in view already. */
export function scrollToRow(at: number, rowHeight: number, pad: number, scrollTop: number, height: number): number {
  const top = pad + at * rowHeight;
  if (top < scrollTop) return at === 0 ? 0 : top;
  if (top + rowHeight > scrollTop + height) return top + rowHeight - height;
  return scrollTop;
}
