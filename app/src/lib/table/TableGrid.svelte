<script lang="ts" module>
  import type { TableMeta, TableRow, TableWindow } from "../ipc";

  /** What a table that can be changed does with each change; rows and
   *  columns are counted in the file, the header row being row 0. Each
   *  change resolves once the table behind it has taken it (and shown the
   *  new shape), so a change that follows another can await the first. */
  export interface TableEdits {
    cell(row: number, column: number, value: string): Promise<void>;
    clearRange(rows: number[], colStart: number, colEnd: number): Promise<void>;
    insertRow(row: number): Promise<void>;
    deleteRow(row: number): Promise<void>;
    /** Left out, the columns are the table's own: they and their names stay. */
    insertColumn?(column: number): Promise<void>;
    deleteColumn?(column: number): Promise<void>;
  }

  /** Windowed table data backed by Rust (Parquet or CSV/TSV). */
  export interface WindowedTable {
    meta: TableMeta;
    version: number;
    fetchWindow(offset: number, limit: number, sortCol: number | null, descending: boolean): Promise<TableWindow>;
    copyRange(rowStart: number, rowEnd: number, colStart: number, colEnd: number, sortCol: number | null, descending: boolean): Promise<string>;
  }
</script>

<script lang="ts">
  import { gridOrder } from "../wasm/textWasm";
  // A table of rows (the first is the header, kept in view), drawn only
  // where it's scrolled to and fetched in windows from Rust, so a multi-GB
  // Parquet or huge CSV stays quick. Click a cell to pick it; type, Enter or
  // double-click to edit it, as in a spreadsheet. A changed table always
  // shows one empty next row past the last real one: typing in it adds it
  // to the file, so the grid runs on like the CSV it shows. ⇧Enter in a
  // cell commits it, adds a row below and edits that row's cell, for
  // writing lists down one row at a time. Column sorting is on screen
  // only: the file keeps its order.
  import { type Snippet, tick, untrack } from "svelte";
  import { focusKeptElsewhere } from "../ui/keepsFocus";
  import FindBar from "../pdf/FindBar.svelte";
  import Icon from "../ui/Icon.svelte";
  import ContextMenu from "../primitives/ContextMenu.svelte";
  import { runMenuItem } from "../primitives/menu";
  import { commonAlign, inRange, rangeBounds, selectedColumns, type CellAlign, type CellRange } from "./selection";
  import TableMenuItems, { type TableMenuActions } from "./TableMenuItems.svelte";

  let {
    source,
    edits = null,
    focused = false,
    plain = false,
    gutter: rowHead,
    onCopyFailed,
    onReadFailed,
  }: {
    source: WindowedTable;
    edits?: TableEdits | null;
    focused?: boolean;
    /** Without the lines between cells, its header in the file's colour. */
    plain?: boolean;
    /** What each row starts with, in place of its number. */
    gutter?: Snippet<[TableRow]>;
    onCopyFailed: () => void;
    onReadFailed: (reason: unknown) => void;
  } = $props();

  /** Rows drawn beyond those on screen, each way. */
  const OVERSCAN = 24;
  /** Horizontal overscan in pixels when column virtualization is active. */
  const COL_OVERSCAN_PX = 300;
  /** Virtualize columns horizontally above this column count. */
  const COL_VIRT_THRESHOLD = 24;
  /** Rows fetched per window from Rust. */
  const PAGE = 200;
  /** Maximum rows retained in the client-side viewport cache. */
  const MAX_CACHE = 2400;

  const meta = $derived(source.meta);
  const header = $derived(meta.headers);
  const columns = $derived(Math.max(1, meta.columns));
  const totalRows = $derived(meta.totalRows);
  /** A table that can be changed always shows one empty row past the last
   *  real one, as a spreadsheet does: typing in it adds it to the file.
   *  Shown indexes run 0..shownRows-1, the last of them this next row. */
  const phantom = $derived(edits !== null);
  const shownRows = $derived(totalRows + (phantom ? 1 : 0));
  const numeric = $derived(meta.numeric);
  const widths = $derived(meta.widths);
  const gutter = $derived(String(shownRows + 1).length + 1);

  let sort = $state<{ column: number; descending: boolean } | null>(null);
  /** When the sort arrow was last pressed by mouse, so the click that
   *  follows its mousedown doesn't sort twice. Sorting on the mousedown
   *  (not the click) means the first press always lands: a click can be
   *  lost between down and up when focus or an edit commit moves things. */
  let sortPressedAt = 0;
  /** A re-order (sort clicked) whose rows haven't arrived yet: dimmed below. */
  let sortPending = $state(false);

  let scroller: HTMLDivElement;
  let rowHeight = $state(30);
  let scrollTop = $state(0);
  let scrollLeft = $state(0);
  let viewHeight = $state(600);
  let viewWidth = $state(900);
  let chPx = $state(8);
  let emPx = $state(13.5);
  const first = $derived(Math.max(0, Math.floor(scrollTop / rowHeight) - OVERSCAN));
  const last = $derived(Math.min(shownRows, Math.ceil((scrollTop + viewHeight) / rowHeight) + OVERSCAN));
  const visible = $derived.by(() => {
    const out: number[] = [];
    for (let i = first; i < last; i++) out.push(i);
    return out;
  });

  /** A cell's padding, both sides, in em (`th, td` below). */
  const CELL_PAD_EM = 1.5;
  const colWidthsPx = $derived(
    widths.map((w) => Math.max(40, Math.ceil(w * chPx + CELL_PAD_EM * emPx))),
  );
  const colRange = $derived.by(() => {
    if (columns <= COL_VIRT_THRESHOLD) {
      return { start: 0, end: columns, leftSpacer: 0, rightSpacer: 0 };
    }
    const minX = Math.max(0, scrollLeft - COL_OVERSCAN_PX);
    const maxX = scrollLeft + viewWidth + COL_OVERSCAN_PX;
    let x = 0;
    let start = 0;
    let end = columns;
    let leftSpacer = 0;
    let rightSpacer = 0;
    let foundStart = false;
    for (let c = 0; c < columns; c++) {
      const w = colWidthsPx[c] ?? 80;
      if (!foundStart) {
        if (x + w > minX) {
          start = c;
          leftSpacer = x;
          foundStart = true;
        }
      }
      if (foundStart && x > maxX) {
        end = c;
        for (let k = c; k < columns; k++) rightSpacer += colWidthsPx[k] ?? 80;
        break;
      }
      x += w;
    }
    if (!foundStart) {
      start = Math.max(0, columns - 1);
      leftSpacer = Math.max(0, x - (colWidthsPx[start] ?? 80));
    }
    return { start, end, leftSpacer, rightSpacer };
  });
  const visCols = $derived.by(() => {
    const out: number[] = [];
    for (let c = colRange.start; c < colRange.end; c++) out.push(c);
    return out;
  });

  /** Cached rows keyed by displayed row index (0..totalRows-1). */
  let cache = $state.raw(new Map<number, TableRow>());
  let cacheKey = "";
  /** True while `cache` holds rows from a previous sort/version awaiting the fresh window. */
  let staleCache = false;
  let requestSeq = 0;
  /** First row index past a short fetch response, so we don't re-fetch past EOF. */
  let exhaustedFrom = Infinity;

  $effect(() => {
    const key = `${source.version}:${sort ? `${sort.column}:${sort.descending}` : "none"}`;
    const isReset = key !== cacheKey;
    if (isReset) {
      cacheKey = key;
      exhaustedFrom = Infinity;
      if (!sort && first < meta.initial.length) {
        const base = new Map<number, TableRow>();
        for (let i = 0; i < meta.initial.length; i++) base.set(i, meta.initial[i]);
        staleCache = false;
        cache = base;
      } else {
        // Keep the previous rows on screen until the new window arrives so
        // sorting or editing doesn't flash the grid blank.
        staleCache = true;
      }
    }

    // Check if the currently visible range has any uncached rows (the
    // phantom next row is never fetched: it isn't in the file yet).
    const checkTo = Math.min(last, exhaustedFrom, totalRows);
    let missing = staleCache;
    if (!missing) {
      const currentCache = untrack(() => cache);
      for (let i = first; i < checkTo; i++) {
        if (!currentCache.has(i)) {
          missing = true;
          break;
        }
      }
    }
    if (!missing) {
      sortPending = false;
      return;
    }

    const pageStart = Math.floor(first / PAGE) * PAGE;
    const limit = Math.max(PAGE, Math.ceil((last - pageStart) / PAGE) * PAGE);
    const seq = ++requestSeq;
    const sortCol = sort?.column ?? null;
    const descending = sort?.descending ?? false;

    void source
      .fetchWindow(pageStart, limit, sortCol, descending)
      .then((win) => {
        if (seq !== requestSeq || key !== cacheKey) return;
        sortPending = false;
        if (win.rows.length < limit) {
          exhaustedFrom = Math.min(exhaustedFrom, win.offset + win.rows.length);
        }
        const next = staleCache ? new Map<number, TableRow>() : new Map(untrack(() => cache));
        if (staleCache && !sort) {
          for (let i = 0; i < meta.initial.length; i++) next.set(i, meta.initial[i]);
        }
        staleCache = false;
        for (let i = 0; i < win.rows.length; i++) next.set(win.offset + i, win.rows[i]);
        if (next.size > MAX_CACHE) {
          const keepFrom = Math.max(0, first - PAGE);
          const keepTo = last + PAGE;
          for (const k of next.keys()) {
            if (k < keepFrom || k > keepTo) next.delete(k);
          }
        }
        cache = next;
      })
      .catch((e) => {
        if (seq === requestSeq && key === cacheKey) {
          sortPending = false;
          onReadFailed(e);
        }
      });
  });

  /** The picked cell range: `row` is a place in the shown order, -1 the header. */
  let picked = $state<CellRange | null>(null);
  const pickBox = $derived(picked ? rangeBounds(picked) : null);
  let aligns = $state<Record<number, CellAlign>>({});
  let editing = $state<{ row: number; col: number; value: string } | null>(null);
  let menu = $state<{ x: number; y: number; row: number; col: number; back: HTMLElement } | null>(null);

  const fileRow = (shown: number) => (shown < 0 ? 0 : (cache.get(shown)?.index ?? shown + 1));
  const valueAt = (shown: number, col: number) => (shown < 0 ? (header[col] ?? "") : (cache.get(shown)?.cells[col] ?? ""));
  const alignOf = (col: number): CellAlign => aligns[col] ?? (numeric[col] ? "right" : "left");

  function copySelection(range: CellRange) {
    const { top, bottom, left, right } = rangeBounds(range);
    return source
      .copyRange(top, bottom, left, right, sort?.column ?? null, sort?.descending ?? false)
      .then((tsv) => navigator.clipboard.writeText(tsv));
  }

  $effect(() => {
    // Not from the tab's name box: a new file is named before it's typed in.
    if (focused && !untrack(focusKeptElsewhere)) scroller?.focus({ preventScroll: true });
  });

  function measure(el: HTMLElement) {
    const updateMetrics = () => {
      viewHeight = scroller.clientHeight;
      viewWidth = scroller.clientWidth;
      const tr = el.querySelector<HTMLElement>("tbody tr.data");
      if (tr?.offsetHeight) rowHeight = tr.offsetHeight;
      const style = getComputedStyle(el);
      const fontPx = parseFloat(style.fontSize);
      if (fontPx > 0) {
        emPx = fontPx;
        chPx = fontPx * 0.62;
      }
    };
    const observer = new ResizeObserver(updateMetrics);
    observer.observe(el);
    return () => observer.disconnect();
  }

  async function pick(row: number, col: number, extend = false) {
    const target = { row: Math.max(-1, Math.min(row, shownRows - 1)), col: Math.max(0, Math.min(col, columns - 1)) };
    picked = extend && picked ? { anchor: picked.anchor, head: target } : { anchor: target, head: target };
    const top = (target.row + 1) * rowHeight;
    if (target.row >= 0) {
      const head = rowHeight;
      if (top - head < scroller.scrollTop) scroller.scrollTop = top - head;
      else if (top + rowHeight > scroller.scrollTop + scroller.clientHeight) scroller.scrollTop = top + rowHeight - scroller.clientHeight;
    }
    await tick();
    scroller.querySelector<HTMLElement>("[data-picked]")?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }

  // Find: every cell with the words, read a stretch of rows at a time (most
  // of a big file isn't here), in the order shown.
  const FIND_ROWS = 2000;
  const FIND_MOST = 10_000;
  let findBar = $state<ReturnType<typeof FindBar> | null>(null);
  let finding = $state(false);
  let findQuery = $state("");
  let findCase = $state(false);
  let findWhole = $state(false);
  let matches = $state.raw<{ row: number; col: number }[]>([]);
  let matchAt = $state(-1);
  let findDone = $state(true);
  let findSeq = 0;
  /** The cells found, each as one number. */
  const found = $derived(finding && matches.length ? new Set(matches.map((m) => m.row * columns + m.col)) : null);
  const findStatus = $derived.by(() => {
    if (!findQuery.trim()) return "";
    if (!matches.length) return findDone ? "No matches" : "";
    const count = matches.length >= FIND_MOST ? `${FIND_MOST.toLocaleString("en")}+` : matches.length.toLocaleString("en");
    return `${(matchAt + 1).toLocaleString("en")} of ${count}`;
  });

  export async function find() {
    finding = true;
    await tick();
    findBar?.focus();
  }

  export function step(previous: boolean) {
    if (!finding || !findQuery.trim()) return void find();
    if (!matches.length) return;
    matchAt = (matchAt + (previous ? -1 : 1) + matches.length) % matches.length;
    void pick(matches[matchAt].row, matches[matchAt].col);
  }

  function closeFind() {
    findSeq++;
    finding = false;
    matches = [];
    scroller.focus({ preventScroll: true });
  }

  /** Look for the words again, going to the first match from the cell
   *  picked on, or (`stay`) leaving the table where it is. */
  async function findAll(stay = false) {
    const seq = ++findSeq;
    const words = findQuery.trim();
    matches = [];
    matchAt = -1;
    findDone = !words;
    if (!words) return;
    const plain = words.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const re = new RegExp(findWhole ? `(?<![\\p{L}\\p{N}_])(?:${plain})(?![\\p{L}\\p{N}_])` : plain, findCase ? "u" : "iu");
    const from = picked?.head ?? { row: -1, col: 0 };
    let here: { row: number; col: number }[] = [];
    const look = (row: number, cells: readonly string[]) => {
      for (let col = 0; col < columns; col++) if (re.test(cells[col] ?? "")) here.push({ row, col });
    };
    /** Show what `here` adds; the first at or past `from` is gone to. */
    const add = () => {
      const before = matches.length;
      if (here.length) matches = matches.concat(here).slice(0, FIND_MOST);
      if (matchAt < 0) {
        const at = here.findIndex((m) => m.row > from.row || (m.row === from.row && m.col >= from.col));
        if (at >= 0 && before + at < matches.length) go(before + at);
      }
      here = [];
    };
    const go = (at: number) => {
      matchAt = at;
      if (!stay) void pick(matches[at].row, matches[at].col);
    };
    look(-1, header);
    try {
      for (let offset = 0; offset < totalRows && matches.length < FIND_MOST; offset += FIND_ROWS) {
        const win = await source.fetchWindow(offset, FIND_ROWS, sort?.column ?? null, sort?.descending ?? false);
        if (seq !== findSeq) return;
        win.rows.forEach((row, i) => look(win.offset + i, row.cells));
        add();
      }
    } catch {
      if (seq !== findSeq) return;
    }
    add();
    findDone = true;
    if (matchAt < 0 && matches.length) go(0);
  }

  // Sorted or changed, the matches are elsewhere.
  $effect(() => {
    void source.version;
    void sort;
    untrack(() => {
      if (finding && findQuery.trim()) void findAll(true);
    });
  });

  let dragCleanup: (() => void) | null = null;

  /** Find the cell coordinates at viewport point `(x, y)`, clamping to the
   *  nearest visible row/column when dragged past the table edges. */
  function cellAtPoint(x: number, y: number): { row: number; col: number } | null {
    const rect = scroller.getBoundingClientRect();
    const clampedX = Math.max(rect.left + 1, Math.min(x, rect.right - 1));
    const clampedY = Math.max(rect.top + 1, Math.min(y, rect.bottom - 1));
    const hit = document.elementFromPoint(clampedX, clampedY)?.closest<HTMLElement>("[data-row][data-col]");
    if (hit && scroller.contains(hit)) {
      return { row: Number(hit.dataset.row), col: Number(hit.dataset.col) };
    }
    // Pointer is over the gutter or outside the rendered cells: compute row
    // from scroll offset and find the nearest column header horizontally.
    const relY = y - rect.top + scroller.scrollTop;
    const row = Math.max(-1, Math.min(shownRows - 1, Math.floor(relY / rowHeight) - 1));
    const headers = scroller.querySelectorAll<HTMLElement>("thead th[data-col]");
    let col = 0;
    for (const th of headers) {
      const box = th.getBoundingClientRect();
      col = Number(th.dataset.col);
      if (x < box.right) break;
    }
    return { row, col: Math.max(0, Math.min(col, columns - 1)) };
  }

  /** Begin click-and-drag rectangular cell selection from `(row, col)`. */
  function startDrag(e: MouseEvent, row: number, col: number) {
    if (e.button !== 0) return;
    dragCleanup?.();
    const target = { row: Math.max(-1, Math.min(row, shownRows - 1)), col: Math.max(0, Math.min(col, columns - 1)) };
    picked = e.shiftKey && picked ? { anchor: picked.anchor, head: target } : { anchor: target, head: target };
    if (document.activeElement !== scroller && !editing) scroller.focus({ preventScroll: true });

    let lastX = e.clientX;
    let lastY = e.clientY;
    let moveRaf = 0;
    let scrollRaf = 0;

    const extendToPoint = (x: number, y: number) => {
      if (!picked) return;
      const at = cellAtPoint(x, y);
      if (!at) return;
      if (picked.head.row !== at.row || picked.head.col !== at.col) {
        picked = { anchor: picked.anchor, head: at };
      }
    };

    const tickAutoScroll = () => {
      scrollRaf = 0;
      const rect = scroller.getBoundingClientRect();
      const edge = 28;
      let dy = 0;
      let dx = 0;
      if (lastY < rect.top + rowHeight + edge) dy = -Math.max(4, Math.min(28, (rect.top + rowHeight + edge - lastY) * 0.45));
      else if (lastY > rect.bottom - edge) dy = Math.max(4, Math.min(28, (lastY - (rect.bottom - edge)) * 0.45));
      if (lastX < rect.left + edge) dx = -Math.max(4, Math.min(28, (rect.left + edge - lastX) * 0.45));
      else if (lastX > rect.right - edge) dx = Math.max(4, Math.min(28, (lastX - (rect.right - edge)) * 0.45));
      if (dy !== 0 || dx !== 0) {
        const prevTop = scroller.scrollTop;
        const prevLeft = scroller.scrollLeft;
        scroller.scrollTop += dy;
        scroller.scrollLeft += dx;
        if (scroller.scrollTop !== prevTop || scroller.scrollLeft !== prevLeft) {
          extendToPoint(lastX, lastY);
        }
        scrollRaf = requestAnimationFrame(tickAutoScroll);
      }
    };

    const onMove = (ev: MouseEvent) => {
      lastX = ev.clientX;
      lastY = ev.clientY;
      if (moveRaf) return;
      moveRaf = requestAnimationFrame(() => {
        moveRaf = 0;
        extendToPoint(lastX, lastY);
        const rect = scroller.getBoundingClientRect();
        const nearEdge =
          lastY < rect.top + rowHeight + 28 ||
          lastY > rect.bottom - 28 ||
          lastX < rect.left + 28 ||
          lastX > rect.right - 28;
        if (nearEdge && !scrollRaf) scrollRaf = requestAnimationFrame(tickAutoScroll);
      });
    };

    const stop = () => {
      cancelAnimationFrame(moveRaf);
      cancelAnimationFrame(scrollRaf);
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", stop);
      dragCleanup = null;
    };

    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", stop);
    dragCleanup = stop;
  }

  $effect(() => () => {
    // Stops a find still going through the rows.
    findSeq++;
    dragCleanup?.();
    cancelAnimationFrame(scrollRaf);
  });

  function selectAll() {
    picked = { anchor: { row: -1, col: 0 }, head: { row: totalRows - 1, col: columns - 1 } };
  }

  function startEditing(value?: string) {
    if (!edits || !picked) return;
    const { row, col } = picked.head;
    if (row < 0 && !edits.insertColumn) return;
    editing = { row, col, value: value ?? valueAt(row, col) };
  }

  /** Commit the cell being edited; resolves once the change has landed
   *  (the caller then moves on, against the table's new shape). In the
   *  phantom next row the row is added to the file first, full width,
   *  and the cell set in it. */
  async function commit(): Promise<void> {
    if (!editing || !edits) return;
    const { row, col, value } = editing;
    editing = null;
    scroller.focus({ preventScroll: true });
    if (value === valueAt(row, col)) return;
    const fileAt = fileRow(row);
    if (row >= totalRows) await edits.insertRow(fileAt);
    await edits.cell(fileAt, col, value);
  }

  function cancel() {
    editing = null;
    scroller.focus({ preventScroll: true });
  }

  function clearPicked() {
    if (!edits || !picked) return;
    const { top, bottom, left, right } = rangeBounds(picked);
    const rows: number[] = [];
    // The phantom next row (past the last real one) isn't in the file:
    // clearing it must not make it one.
    for (let r = top; r <= bottom && r < totalRows; r++) rows.push(fileRow(r));
    if (rows.length > 0) edits.clearRange(rows, left, right);
  }

  function keys(e: KeyboardEvent) {
    if (editing || menu) return;
    const mod = e.metaKey || e.ctrlKey;
    if (mod && !e.altKey && e.key.toLowerCase() === "a") {
      e.preventDefault();
      selectAll();
      return;
    }
    if (!picked) {
      if (["ArrowDown", "ArrowUp", "ArrowLeft", "ArrowRight", "Enter", "Tab"].includes(e.key)) {
        e.preventDefault();
        void pick(shownRows ? 0 : -1, 0);
      }
      return;
    }
    const { row, col } = picked.head;
    const moves: Record<string, [number, number]> = { ArrowDown: [1, 0], ArrowUp: [-1, 0], ArrowLeft: [0, -1], ArrowRight: [0, 1] };
    if (e.key in moves && !e.altKey) {
      e.preventDefault();
      const [dr, dc] = moves[e.key];
      const nextRow = mod ? (dr ? (dr > 0 ? shownRows - 1 : -1) : row) : row + dr;
      const nextCol = mod ? (dc ? (dc > 0 ? columns - 1 : 0) : col) : col + dc;
      void pick(nextRow, nextCol, e.shiftKey);
    } else if (e.key === "Tab") {
      e.preventDefault();
      void pick(row, col + (e.shiftKey ? -1 : 1));
    } else if (e.key === "Enter" && e.shiftKey && !mod && !e.altKey) {
      e.preventDefault();
      void addRowBelow({ row, col });
    } else if (e.key === "Enter" || e.key === "F2") {
      e.preventDefault();
      startEditing();
    } else if (e.key === "Escape") {
      picked = null;
    } else if ((e.key === "Backspace" || e.key === "Delete") && edits) {
      e.preventDefault();
      clearPicked();
    } else if (mod && e.key.toLowerCase() === "c") {
      e.preventDefault();
      void copySelection(picked).catch(onCopyFailed);
    } else if (e.key.length === 1 && !mod && !e.altKey && edits) {
      e.preventDefault();
      startEditing(e.key);
    }
  }

  function editKeys(e: KeyboardEvent) {
    e.stopPropagation();
    if (e.key === "Enter" && e.shiftKey && !e.altKey && !e.metaKey && !e.ctrlKey) {
      e.preventDefault();
      void addRowBelow(editing!);
    } else if (e.key === "Enter" && !e.shiftKey && !e.altKey) {
      e.preventDefault();
      const at = editing!;
      // After the commit lands: from the phantom next row, the move on is
      // to the next phantom, which only exists once this row is in the file.
      void commit().then(() => pick(at.row + 1, at.col));
    } else if (e.key === "Tab") {
      e.preventDefault();
      const at = editing!;
      void commit().then(() => pick(at.row, at.col + (e.shiftKey ? -1 : 1)));
    } else if (e.key === "Escape") {
      e.preventDefault();
      cancel();
    }
  }

  /** ⇧Enter: commit the cell being edited, add a row below it and edit the
   *  same column there. Shown in the file's order from here on, so the new
   *  row is the one below it. */
  async function addRowBelow(at: { row: number; col: number }) {
    if (!edits) return;
    const fileAt = fileRow(at.row);
    // Below a real row; on the phantom next row, the row added is that one
    // itself — unless typing there already committed it, accounted below.
    let inserted = fileAt + 1;
    if (editing?.row === at.row && editing.col === at.col) {
      const changed = editing.value !== valueAt(at.row, at.col);
      await commit();
      if (!changed && at.row >= totalRows) inserted = fileAt;
    } else if (at.row >= totalRows) inserted = fileAt;
    const shown = inserted - 1;
    await edits.insertRow(inserted);
    sort = null;
    sortPending = false;
    // The cached rows, in the file's order with the new row among them, so
    // typing there commits to the right row even before the refetch lands.
    const next = new Map<number, TableRow>();
    for (const row of untrack(() => cache).values()) {
      const place = row.index - 1;
      next.set(place >= shown ? place + 1 : place, row);
    }
    next.set(shown, { index: inserted, cells: Array.from({ length: columns }, () => "") });
    cache = next;
    await pick(shown, at.col);
    startEditing("");
  }

  /** Natural order on folded text, as the backend sorts: digit runs by
   *  value (leading zeros aside), everything else by character. */
  function naturalCmp(a: string, b: string): number {
    const isDigit = (s: string, n: number) => n < s.length && s.charCodeAt(n) >= 48 && s.charCodeAt(n) <= 57;
    let i = 0;
    let j = 0;
    while (i < a.length && j < b.length) {
      if (isDigit(a, i) && isDigit(b, j)) {
        let iEnd = i;
        let jEnd = j;
        while (isDigit(a, iEnd)) iEnd++;
        while (isDigit(b, jEnd)) jEnd++;
        let iTrim = i;
        let jTrim = j;
        while (iTrim < iEnd && a[iTrim] === "0") iTrim++;
        while (jTrim < jEnd && b[jTrim] === "0") jTrim++;
        if (iEnd - iTrim !== jEnd - jTrim) return iEnd - iTrim - (jEnd - jTrim);
        const runA = a.slice(iTrim, iEnd);
        const runB = b.slice(jTrim, jEnd);
        if (runA !== runB) return runA < runB ? -1 : 1;
        i = iEnd;
        j = jEnd;
        continue;
      }
      if (a[i] !== b[j]) return a.charCodeAt(i) - b.charCodeAt(j);
      i++;
      j++;
    }
    return a.length - i - (b.length - j);
  }

  /** Re-order the cached rows as `next` asks (blanks last either way, ties
   *  in file order), as the backend would. False when not every row is
   *  cached here, so the order must come from there instead. */
  function localReorder(next: { column: number; descending: boolean } | null): boolean {
    const rows = untrack(() => cache);
    if (rows.size !== totalRows) return false;
    for (let i = 0; i < totalRows; i++) if (!rows.has(i)) return false;
    const list = [...rows.values()];
    if (!next) {
      list.sort((a, b) => a.index - b.index);
    } else {
      const { column, descending } = next;
      const isNum = numeric[column] ?? false;
      const sorted = list.length >= (isNum ? 512 : 128) && gridOrder(list, column, descending, isNum);
      if (sorted) {
        const ordered = new Map<number, TableRow>();
        for (let i = 0; i < sorted.length; i++) ordered.set(i, list[sorted[i]!]!);
        cache = ordered;
        return true;
      }
      const order = list.map((_, i) => i);
      if (isNum) {
        const empty = new Uint8Array(list.length);
        const nums = new Float64Array(list.length);
        for (let i = 0; i < list.length; i++) {
          const v = (list[i].cells[column] ?? "").trim();
          if (!v) {
            empty[i] = 1;
          } else {
            nums[i] = Number(v.replace(/[,_%]/g, ""));
          }
        }
        order.sort((x, y) => {
          const ex = empty[x];
          const ey = empty[y];
          if (ex && ey) return list[x].index - list[y].index;
          if (ex) return 1;
          if (ey) return -1;
          const na = nums[x];
          const nb = nums[y];
          const by = Number.isNaN(na) && Number.isNaN(nb) ? 0 : Number.isNaN(na) ? 1 : Number.isNaN(nb) ? -1 : na - nb;
          return (descending ? -by : by) || list[x].index - list[y].index;
        });
      } else {
        const keys = list.map((r) => (r.cells[column] ?? "").trim().toLowerCase());
        order.sort((x, y) => {
          const a = keys[x];
          const b = keys[y];
          if (!a && !b) return list[x].index - list[y].index;
          if (!a) return 1;
          if (!b) return -1;
          const by = naturalCmp(a, b);
          return (descending ? -by : by) || list[x].index - list[y].index;
        });
      }
      cache = new Map(order.map((from, to) => [to, list[from]]));
      return true;
    }
    cache = new Map(list.map((r, i) => [i, r]));
    return true;
  }

  /** Sort as asked: instantly, from the rows already here, when the whole
   *  table is cached; else dimmed (`sortPending`) until the backend's
   *  window for the new order lands. */
  function setSort(next: { column: number; descending: boolean } | null) {
    sort = next;
    sortPending = !localReorder(next);
  }

  function sortBy(column: number) {
    if (sort?.column !== column) setSort({ column, descending: false });
    else if (!sort.descending) setSort({ column, descending: true });
    else setSort(null);
  }

  function openMenu(e: MouseEvent, row: number, col: number) {
    e.preventDefault();
    if (!inRange(picked, row, col)) void pick(row, col);
    menu = { x: e.clientX, y: e.clientY, row, col, back: scroller };
  }

  function menuActions(at: { row: number; col: number }): TableMenuActions {
    const activeRange = inRange(picked, at.row, at.col) ? picked : null;
    const cols = selectedColumns(activeRange, at.col);
    const actions: TableMenuActions = {
      sort: {
        sorted: !!sort,
        by: (dir) => setSort(dir ? { column: at.col, descending: dir === "desc" } : null),
      },
      selectAll,
      copy: () => copySelection(activeRange ?? { anchor: at, head: at }),
      align: {
        current: commonAlign(cols, alignOf),
        set: (align) => {
          const next = { ...aligns };
          for (const c of cols) next[c] = align;
          aligns = next;
        },
      },
    };
    if (edits) {
      const e = edits;
      actions.edit = {
        bodyRow: at.row >= 0,
        canDeleteColumn: columns > 1 && !!e.deleteColumn,
        insertRowAbove: () => e.insertRow(fileRow(at.row)),
        insertRowBelow: () => e.insertRow(at.row < 0 ? 1 : fileRow(at.row) + 1),
        insertColumnLeft: e.insertColumn && (() => void e.insertColumn?.(at.col)),
        insertColumnRight: e.insertColumn && (() => void e.insertColumn?.(at.col + 1)),
        deleteRow: () => e.deleteRow(fileRow(at.row)),
        deleteColumn: () => void e.deleteColumn?.(at.col),
      };
    }
    return actions;
  }

  function closeMenu() {
    menu = null;
    scroller.focus({ preventScroll: true });
  }

  function run(action: () => unknown) {
    runMenuItem(closeMenu, action, onCopyFailed);
  }

  /** Grab the edit box's text and caret when it shows. */
  function editBox(input: HTMLInputElement) {
    input.focus();
    input.setSelectionRange(input.value.length, input.value.length);
  }
  let scrollRaf = 0;
  function onGridScroll() {
    if (scrollRaf) return;
    scrollRaf = requestAnimationFrame(() => {
      scrollRaf = 0;
      if (!scroller) return;
      scrollTop = scroller.scrollTop;
      if (columns > COL_VIRT_THRESHOLD) scrollLeft = scroller.scrollLeft;
    });
  }

  function cellFromEvent(e: MouseEvent): { row: number; col: number } | null {
    const td = (e.target as Element)?.closest<HTMLElement>("td[data-row][data-col]");
    return td ? { row: Number(td.dataset.row), col: Number(td.dataset.col) } : null;
  }
</script>

{#snippet cell(
  row: number,
  column: number,
  value: string,
  pickLeft: number,
  pickRight: number,
  pickTop: boolean,
  pickBottom: boolean,
  headCol: number,
  editCol: number,
)}
  {@const isPicked = column >= pickLeft && column <= pickRight}
  {@const isHead = column === headCol}
  {@const newlineAt = value.indexOf("\n")}
  {@const firstLine = newlineAt < 0 ? value : value.slice(0, newlineAt)}
  {#if editCol === column && editing}
    <td class="editing" data-picked><input class="edit" bind:value={editing.value} onkeydown={editKeys} onblur={commit} {@attach editBox} spellcheck="false" autocomplete="off" /></td>
  {:else}
    <td
      class:number={numeric[column]}
      class:found={found?.has(row * columns + column)}
      class:picked={isPicked}
      class:pick-top={isPicked && pickTop}
      class:pick-bottom={isPicked && pickBottom}
      class:pick-left={isPicked && column === pickLeft}
      class:pick-right={isPicked && column === pickRight}
      data-align={aligns[column]}
      data-row={row}
      data-col={column}
      data-picked={isHead || undefined}
      title={value.length > (widths[column] ?? 5) || newlineAt >= 0 ? value : undefined}>{firstLine}</td
    >
  {/if}
{/snippet}

<div class="table-frame">
<div class="table-view" class:plain class:sorting={sortPending} bind:this={scroller} tabindex="0" role="grid" aria-rowcount={shownRows + 1} aria-colcount={columns} aria-busy={sortPending || undefined} onkeydown={keys} onscroll={onGridScroll} {@attach measure}>
  <table style:--gutter="{gutter}ch">
    <colgroup>
      <col class="gutter-col" />
      {#if colRange.leftSpacer > 0}<col style:width="{colRange.leftSpacer}px" />{/if}
      {#each visCols as c (c)}<col style:width={columns <= COL_VIRT_THRESHOLD ? `calc(${widths[c]}ch + ${CELL_PAD_EM}em)` : `${colWidthsPx[c]}px`} />{/each}
      {#if colRange.rightSpacer > 0}<col style:width="{colRange.rightSpacer}px" />{/if}
    </colgroup>
    <thead>
      <tr>
        <th class="gutter corner" onmousedown={(e) => e.button === 0 && selectAll()}></th>
        {#if colRange.leftSpacer > 0}<th class="col-spacer" aria-hidden="true"></th>{/if}
        {#each visCols as c (c)}
          {@const sorted = sort?.column === c}
          {@const isPicked = inRange(picked, -1, c)}
          {@const isHead = picked?.head.row === -1 && picked.head.col === c}
          {#if editing?.row === -1 && editing.col === c}
            <th class="editing" data-picked><input class="edit" bind:value={editing.value} onkeydown={editKeys} onblur={commit} {@attach editBox} spellcheck="false" autocomplete="off" /></th>
          {:else}
            <th
              class:found={found?.has(c - columns)}
              class:picked={isPicked}
              class:pick-top={isPicked && -1 === pickBox?.top}
              class:pick-bottom={isPicked && -1 === pickBox?.bottom}
              class:pick-left={isPicked && c === pickBox?.left}
              class:pick-right={isPicked && c === pickBox?.right}
              class:number={numeric[c]}
              data-align={aligns[c]}
              data-row={-1}
              data-col={c}
              data-picked={isHead || undefined}
              aria-sort={sorted ? (sort!.descending ? "descending" : "ascending") : undefined}
              onmousedown={(e) => startDrag(e, -1, c)}
              ondblclick={() => startEditing()}
              oncontextmenu={(e) => openMenu(e, -1, c)}
            >
              <span class="head">
                <span class="name">{header[c] ?? ""}</span>
                <button class="sort" class:on={sorted} class:down={sorted && sort!.descending} tabindex="-1" aria-label="Sort by {header[c] || `column ${c + 1}`}" onmousedown={(e) => { e.stopPropagation(); sortPressedAt = performance.now(); sortBy(c); }} onclick={() => { if (performance.now() - sortPressedAt > 500) sortBy(c); }} ondblclick={(e) => e.stopPropagation()}>
                  <Icon name="arrow-up" />
                </button>
              </span>
            </th>
          {/if}
        {/each}
        {#if colRange.rightSpacer > 0}<th class="col-spacer" aria-hidden="true"></th>{/if}
      </tr>
    </thead>
    <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
    <tbody
      onmousedown={(e) => {
        const at = cellFromEvent(e);
        if (at) startDrag(e, at.row, at.col);
      }}
      ondblclick={(e) => {
        if (cellFromEvent(e)) startEditing();
      }}
      oncontextmenu={(e) => {
        const at = cellFromEvent(e);
        if (at) openMenu(e, at.row, at.col);
      }}
    >
      {#if first > 0}<tr class="spacer" style:height="{first * rowHeight}px"></tr>{/if}
      {#each visible as shown (shown)}
        {@const row = cache.get(shown)}
        {@const inPick = pickBox !== null && shown >= pickBox.top && shown <= pickBox.bottom}
        {@const pickLeft = inPick ? pickBox!.left : -1}
        {@const pickRight = inPick ? pickBox!.right : -2}
        {@const pickTop = inPick && shown === pickBox!.top}
        {@const pickBottom = inPick && shown === pickBox!.bottom}
        {@const headCol = picked?.head.row === shown ? picked.head.col : -2}
        {@const editCol = editing?.row === shown ? editing.col : -2}
        <tr class="data">
          <th class="gutter" scope="row">{#if rowHead}{#if row}{@render rowHead(row)}{/if}{:else}{row ? row.index : shown + 1}{/if}</th>
          {#if colRange.leftSpacer > 0}<td class="col-spacer" aria-hidden="true"></td>{/if}
          {#each visCols as c (c)}{@render cell(shown, c, row?.cells[c] ?? "", pickLeft, pickRight, pickTop, pickBottom, headCol, editCol)}{/each}
          {#if colRange.rightSpacer > 0}<td class="col-spacer" aria-hidden="true"></td>{/if}
        </tr>
      {/each}
      {#if last < shownRows}<tr class="spacer" style:height="{(shownRows - last) * rowHeight}px"></tr>{/if}
    </tbody>
  </table>
</div>
{#if finding}
  <FindBar
    bind:this={findBar}
    bind:query={findQuery}
    bind:matchCase={findCase}
    bind:wholeWord={findWhole}
    label="Find in table"
    status={findStatus}
    hasMatches={matches.length > 0}
    onfind={(type, previous) => (type && matches.length ? step(!!previous) : void findAll())}
    onclose={closeFind}
  />
{/if}
</div>

{#if menu}
  {@const at = menu}
  <ContextMenu x={at.x} y={at.y} label="Table" back={at.back} onclose={() => (menu = null)}>
    <TableMenuItems actions={menuActions(at)} {run} />
  </ContextMenu>
{/if}

<style>
  .table-frame {
    display: flex;
    flex-direction: column;
    height: 100%;
  }
  .table-view {
    flex: 1;
    min-height: 0;
    overflow: auto;
    /* The last cells scroll clear of the copilot's button. */
    padding-bottom: var(--orb-room, 0);
    outline: none;
    background: var(--bg);
    font-family: var(--font-ui);
    font-size: calc(var(--type-md) * var(--ui-scale));
    font-variant-numeric: tabular-nums;
    color: var(--fg);
    overscroll-behavior: contain;
  }
  table {
    border-collapse: separate;
    border-spacing: 0;
    table-layout: fixed;
    width: max-content;
    min-width: 100%;
  }
  .gutter-col {
    width: calc(var(--gutter) + 2em);
  }
  th,
  td {
    height: calc(30px * var(--ui-scale, 1));
    padding: 0 0.75em;
    border-right: 1px solid var(--border);
    border-bottom: 1px solid var(--border);
    overflow: hidden;
    white-space: nowrap;
    text-overflow: ellipsis;
    text-align: left;
    vertical-align: middle;
    cursor: default;
    user-select: none;
  }
  td.number,
  th.number .name {
    text-align: right;
  }
  td[data-align="left"],
  th[data-align="left"] .name {
    text-align: left;
  }
  td[data-align="center"],
  th[data-align="center"] .name {
    text-align: center;
  }
  td[data-align="right"],
  th[data-align="right"] .name {
    text-align: right;
  }
  .corner {
    cursor: pointer;
  }
  .col-spacer {
    padding: 0;
    border-right: 0;
    pointer-events: none;
  }
  thead th {
    position: sticky;
    top: 0;
    z-index: 2;
    background: var(--bg-alt);
    font-weight: 600;
    color: var(--fg);
  }
  .head {
    display: flex;
    align-items: center;
    gap: 4px;
  }
  .name {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  th.number .head {
    flex-direction: row-reverse;
  }
  /* Out of flow at the cell's edge (full height, so it's an easy first-press
     target), not a flex sibling: the name then spans the whole cell, so a
     centred name centres over the cell — as centred cells below do — instead
     of being shifted left by the arrow's width. */
  .sort {
    position: absolute;
    top: 0;
    right: 0;
    bottom: 0;
    display: grid;
    place-items: center;
    padding: 0 10px;
    border: none;
    border-radius: var(--radius-sm);
    background: none;
    color: var(--fg-faint);
    opacity: 0;
    cursor: pointer;
    transition: transform 120ms ease;
  }
  th.number .sort {
    right: auto;
    left: 0;
  }
  /* A right-aligned (non-numeric) name ends clear of the arrow over it. */
  th[data-align="right"]:not(.number) .name {
    padding-right: 36px;
  }
  th:hover .sort,
  .sort.on {
    opacity: 1;
  }
  .sort.on {
    color: var(--fg);
  }
  .sort.down {
    transform: rotate(180deg);
  }
  .sort:hover {
    color: var(--fg);
  }
  .gutter {
    position: sticky;
    left: 0;
    z-index: 1;
    padding: 0 0.6em;
    background: var(--bg-alt);
    color: var(--fg-faint);
    font-weight: 400;
    text-align: right;
  }
  thead .gutter {
    z-index: 3;
  }
  .plain :is(th, td) {
    height: calc(var(--row-lg) * var(--ui-scale, 1));
    border: 0;
  }
  .plain thead th {
    background: var(--accent-soft);
    color: var(--accent);
  }
  .plain tbody .gutter {
    background: var(--bg);
  }
  .plain td:nth-child(2) {
    font-weight: 600;
  }
  td.found,
  thead th.found {
    background-color: var(--find-match);
  }
  td.picked,
  th.picked {
    position: relative;
    background-image: linear-gradient(var(--cell-pick), var(--cell-pick));
    --cell-pick: color-mix(in srgb, var(--accent) 12%, transparent);
  }
  .picked::after {
    content: "";
    position: absolute;
    inset: -1px;
    pointer-events: none;
    border: 0 solid var(--accent);
  }
  .pick-top::after {
    border-top-width: 2px;
  }
  .pick-right::after {
    border-right-width: 2px;
  }
  .pick-bottom::after {
    border-bottom-width: 2px;
  }
  .pick-left::after {
    border-left-width: 2px;
  }
  .editing {
    padding: 0;
  }
  .edit {
    width: 100%;
    height: 100%;
    padding: 0 0.75em;
    margin: 0;
    border: none;
    background: var(--bg);
    color: var(--fg);
    font: inherit;
    text-align: inherit;
    outline: none;
  }
  .spacer {
    border: none;
  }
  tbody {
    transition: opacity 120ms ease;
  }
  /* A sort whose rows are still coming from the backend: the click has
     landed (the header arrow shows it), these are the rows it replaces. */
  .table-view.sorting tbody {
    opacity: 0.45;
  }
</style>
