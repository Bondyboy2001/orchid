<script module lang="ts">
  const savedTreeScroll = new Map<string, number>();
</script>

<script lang="ts">
  import { otherKey, primaryKey, REVEAL_LABEL } from "../platform";
  // Virtualized: only rows in view (plus a margin) are in the DOM, so a
  // 50k-file vault scrolls as smoothly as a small one. Right-click for file
  // operations; drag a row onto a folder (or empty space) to move it.
  // ⌘-click toggles a row in the selection (without opening it) and Shift-click
  // selects a range of rows; picked rows then move or delete together. The
  // drag runs on pointer events: Tauri takes the window's native drag-and-drop
  // for files from Finder, so HTML drag events never reach the page. The keys
  // are in treeKeys.ts; the tree is one tab stop, the row the keyboard is on.
  import { onMount, tick, untrack } from "svelte";
  import { notifyLayers, showThrough } from "../primitives/layers";
  import type { Orchid } from "../app.svelte";
  import { fileHue, fileIcon, onExtraFileLogosLoaded } from "../icons/fileIcons";
  import FileKindIcon from "./FileKindIcon.svelte";
  import FileMenuItems from "./FileMenuItems.svelte";
  import { iconName, isHiddenPath, isText, outermost, parentOf, under } from "../paths";
  import { errorMessage } from "../primitives/errorMessage";
  import Icon from "./Icon.svelte";
  import { iconColorVar } from "../icons/iconMeta";
  import { preloadViewer, viewerOf } from "../views";
  import { editorFor } from "../editor/active";
  import { samePlace, tabPlaceAt } from "./tabDrop";
  import ContextMenu from "../primitives/ContextMenu.svelte";
  import { CLIPBOARD_FAILED } from "../primitives/menu";
  import { scrollToRow, treeStep } from "./treeKeys";
  import { FONT_SIZES } from "../fonts/fonts";
  let { app }: { app: Orchid } = $props();
  type Row = Orchid["vault"]["rows"][number];

  /** A row's height (the app's --row) and each level's indent, scaled with
   *  the interface size as the rows' text is. */
  let rowBase = $state(32);
  /** The tree's padding above the first row (the app's --list-pad). */
  let pad = $state(6);
  $effect(() => {
    const css = getComputedStyle(document.documentElement);
    rowBase = parseFloat(css.getPropertyValue("--row")) || rowBase;
    pad = parseFloat(css.getPropertyValue("--list-pad")) || pad;
  });
  let interfaceSize = $state(untrack(() => app.fontSizes.interface));
  $effect(() => {
    if (app.ui.overlay?.kind !== "theme") interfaceSize = app.fontSizes.interface;
  });
  const scale = $derived(interfaceSize / FONT_SIZES.interface.default);
  const rowHeight = $derived(Math.round(rowBase * scale));
  let extraLogosVersion = $state(0);
  $effect(() => onExtraFileLogosLoaded(() => { extraLogosVersion++; }));
  const indent = $derived(Math.round(16 * scale));
  const OVERSCAN = 10;
  /** How far the pointer moves before a press becomes a drag. */
  const DRAG_START = 4;
  /** How long a drag rests on a closed folder before it opens. */
  const OPEN_DELAY = 600;
  /** Distance from the tree's top or bottom edge that scrolls it. */
  const EDGE = 32;
  let scrollTop = $state(0);
  let height = $state(600);
  let menu = $state.raw<{ x: number; y: number; path: string | null; folder: boolean; keyboard: boolean; locked: boolean } | null>(null);
  /** The rename box's own right-click menu (cut, copy, paste). */
  let textMenu = $state<{ x: number; y: number; input: HTMLInputElement } | null>(null);
  let renaming = $state<string | null>(null);
  /** A rename that failed from Enter: its row's box shows what was typed. */
  let retry = $state<{ path: string; value: string } | null>(null);
  /** Only new source files should open in a tab after naming. */
  let openAfterRename = $state<string | null>(null);
  let dropTarget = $state<string | null>(null);
  let tree: HTMLElement;
  /** Rows picked with ⌘-click (toggled) or shift-click (a range); one plain
   *  click picks just that row. */
  let selection = $state<string[]>([]);
  /** Where a shift-click range starts: the last row clicked without shift. */
  let anchor: string | null = null;
  const picked = $derived(new Set(selection.length > 1 ? selection : []));
  /** A pressed row (and the rows it carries); `moving` once it has been
   *  dragged past DRAG_START. */
  let drag = $state<{ paths: string[]; label: string; x: number; y: number; moving: boolean } | null>(null);
  $effect(() => {
    const activeDrag = Boolean(drag?.moving);
    document.body.classList.toggle("dragging-tree", activeDrag);
    return () => document.body.classList.remove("dragging-tree");
  });
  // Its name follows the pointer, over a website too.
  $effect(() => {
    void [drag?.x, drag?.y];
    if (drag?.moving) notifyLayers();
  });
  let openTimer: ReturnType<typeof setTimeout> | undefined;
  /** The click that ends a drag must not also open the row. */
  let swallowClick = false;

  const rows = $derived(app.vault.rows);
  const start = $derived(Math.max(0, Math.floor(scrollTop / rowHeight) - OVERSCAN));
  const end = $derived(Math.min(rows.length, Math.ceil((scrollTop + height) / rowHeight) + OVERSCAN));
  const active = $derived(app.workspace.activePath);
  /** The row the keyboard is on, by path; where it was, for when that row
   *  goes (renamed or deleted). */
  let focusPath = $state<string | null>(null);
  let focusWas = 0;
  /** O(1) path -> row index lookup for focus and shift-click range selection. */
  const rowIndex = $derived.by(() => {
    const map = new Map<string, number>();
    for (let i = 0; i < rows.length; i++) map.set(rows[i].path, i);
    return map;
  });
  /** That row's index: the open file's until a row is moved to or clicked,
   *  else the first. It's always in the DOM, so it keeps focus and Tab finds
   *  the tree however far it's scrolled. */
  const focusAt = $derived.by(() => {
    const at = focusPath === null ? -1 : (rowIndex.get(focusPath) ?? -1);
    if (at >= 0) return at;
    const open = focusPath === null && active ? (rowIndex.get(active) ?? -1) : -1;
    return open >= 0 ? open : Math.min(focusWas, rows.length - 1);
  });
  /** The rows in the DOM: those in view, and the keyboard's. */
  const shown = $derived.by(() => {
    const at = [];
    for (let i = start; i < end; i++) at.push(i);
    if (focusAt >= 0 && (focusAt < start || focusAt >= end)) at.push(focusAt);
    return at;
  });
  // Opening a note from outside the tree (new note, switcher, link) moves the
  // shift-click anchor to it.
  $effect(() => {
    anchor = active;
  });

  async function attempt(action: () => Promise<unknown>) {
    try {
      await action();
    } catch (e) {
      app.notify(errorMessage(e));
    }
  }

  function click(e: MouseEvent, path: string, kind: string) {
    if (swallowClick) {
      swallowClick = false;
      return;
    }
    const from = anchor === null ? -1 : (rowIndex.get(anchor) ?? -1);
    const to = rowIndex.get(path) ?? -1;
    focusPath = path;
    focusWas = to;
    // A folder takes focus, so the keys go on from it (a click alone doesn't
    // focus a button in WebKit); a file leaves it to its editor, the open
    // one's given it back, as it isn't made again.
    if (kind === "folder") (e.currentTarget as HTMLElement | null)?.focus({ preventScroll: true });
    else if (path === active && !primaryKey(e) && !e.shiftKey) editorFor(path)?.focus();
    if (e.shiftKey && from >= 0) {
      const range = rows.slice(Math.min(from, to), Math.max(from, to) + 1).map((r) => r.path);
      // ⌘-Shift-click adds the range to what's picked; Shift-click replaces it.
      selection = primaryKey(e) ? [...new Set([...selection, ...range])] : range;
      return;
    }
    if (primaryKey(e)) {
      // ⌘-click toggles the row in the selection, as in Finder: the row isn't
      // opened (a folder isn't opened or closed either), so several rows can
      // be picked, then dragged or deleted together.
      selection = selection.includes(path) ? selection.filter((p) => p !== path) : [...selection, path];
      anchor = path;
      return;
    }
    activate(path, kind, false);
  }

  /** A row clicked, or Enter on it: a folder opens or closes, a file opens. */
  function activate(path: string, kind: string, newTab: boolean) {
    selection = [path];
    anchor = path;
    if (kind === "folder") app.vault.toggle(path);
    else app.open(path, { newTab });
  }

  function openMenu(e: MouseEvent, path: string | null, folder: boolean) {
    e.preventDefault();
    e.stopPropagation();
    showMenu(e.clientX, e.clientY, path, folder, false);
  }

  /** Whether folders were locked when last asked: a menu opens as it was then
   *  (or unlocked, as most are), so it doesn't grow once the answer is in. A
   *  locked folder can't be deleted meanwhile: the backend refuses. */
  const wasLocked = new Map<string, boolean>();

  function showMenu(x: number, y: number, path: string | null, folder: boolean, keyboard: boolean) {
    if (path === null || !picked.has(path)) selection = path === null ? [] : [path];
    const hidden = path !== null && isHiddenPath(path);
    const opened = { x, y, path, folder, keyboard, locked: folder && path !== null && !hidden ? (wasLocked.get(path) ?? false) : false };
    menu = opened;
    if (folder && path !== null && !hidden) {
      void attempt(async () => {
        const locked = await app.backend.folderLock(path);
        wasLocked.set(path, locked);
        if (menu === opened && locked !== opened.locked) menu = { ...opened, locked };
      });
    }
  }

  /** The row at `at` gets the keyboard: scrolled into view, then focused. */
  async function focusRow(at: number) {
    const row = rows[at];
    if (!row) return;
    focusPath = row.path;
    focusWas = at;
    tree.scrollTop = scrollToRow(at, rowHeight, pad, tree.scrollTop, tree.clientHeight);
    await tick();
    tree.querySelector<HTMLElement>(`.row[data-at="${at}"]`)?.focus({ preventScroll: true });
  }

  function treeKey(e: KeyboardEvent) {
    const target = e.target as HTMLElement;
    // ⌘Enter opens a file in a new tab.
    if (!target.matches("button.row") || e.isComposing || (primaryKey(e) && e.key !== "Enter") || otherKey(e) || e.altKey) return;
    const at = Number(target.dataset.at);
    const row = rows[at];
    if (!row) return;
    if (e.key === "ContextMenu" || (e.shiftKey && e.key === "F10")) {
      const box = target.getBoundingClientRect();
      showMenu(box.left + 24, box.bottom, row.path, row.kind === "folder", true);
    } else {
      const step = e.shiftKey ? null : treeStep(e.key, rows, at);
      if (!step) return;
      if ("focus" in step) void focusRow(step.focus);
      else if ("toggle" in step) app.vault.toggle(rows[step.toggle].path);
      else activate(row.path, row.kind, primaryKey(e));
    }
    e.preventDefault();
    e.stopPropagation();
  }

  function closeTextMenu() {
    if (document.activeElement?.closest("[role=menu]")) textMenu?.input.focus({ preventScroll: true });
    textMenu = null;
  }

  /** A rename box's menu item. The box keeps focus, so the rename goes on. */
  async function editName(input: HTMLInputElement, action: "cut" | "copy" | "paste" | "all") {
    textMenu = null;
    const [from, to] = [input.selectionStart ?? 0, input.selectionEnd ?? 0];
    try {
      if (action === "all") input.select();
      else if (action === "paste") {
        const text = (await navigator.clipboard.readText()).replace(/\s*[\r\n]+\s*/g, " ");
        input.setRangeText(text, from, to, "end");
      } else {
        await navigator.clipboard.writeText(input.value.slice(from, to));
        if (action === "cut") input.setRangeText("", from, to, "end");
      }
    } catch {
      app.notify(CLIPBOARD_FAILED);
    }
  }

  /** Folder that "new" items go into for the menu's row. */
  const menuFolder = $derived(menu ? (menu.path === null ? "" : menu.folder ? menu.path : parentOf(menu.path)) : "");

  // Wait for the vault event and keep the new row mounted even outside the viewport.
  $effect(() => {
    const path = app.ui.nameNew;
    if (!path) return;
    const at = rowIndex.get(path);
    if (at === undefined) return;
    app.ui.nameNew = null;
    focusPath = path;
    focusWas = at;
    openAfterRename = rows[at].kind === "folder" ? null : path;
    renaming = path;
  });

  // A tab's Show in files: its row (the folders above it already opened) is picked and focused.
  $effect(() => {
    const path = app.ui.showInFiles;
    if (!path) return;
    untrack(() => {
      app.ui.showInFiles = null;
      const at = rowIndex.get(path) ?? -1;
      if (at < 0) return;
      selection = [path];
      anchor = path;
      void focusRow(at);
    });
  });

  /** `refocus`: the keyboard goes on to the row under its new name. From
   *  Enter, a rename that fails (a name taken, say) opens the box again with
   *  what was typed, to fix. */
  function finishRename(path: string, value: string, refocus = false) {
    renaming = null;
    retry = null;
    const opening = openAfterRename === path;
    if (opening) openAfterRename = null;
    // Before the rename: after it, the vault no longer knows `path`.
    const to = app.renamedPath(path, value);
    void (async () => {
      try {
        await app.rename(path, value);
      } catch (e) {
        app.notify(errorMessage(e));
        // Not over a box opened meanwhile (another rename, a new note's).
        if (refocus && app.vault.has(path) && renaming === null && app.ui.nameNew === null) {
          if (opening) openAfterRename = path;
          retry = { path, value };
          renaming = path;
        } else if (opening) app.openNew(path, { newTab: true });
        return;
      }
      if (opening) app.openNew(app.vault.has(to) ? to : path, { newTab: true });
      if (!refocus || opening) return;
      await tick();
      void focusRow(rowIndex.get(to) ?? -1);
    })();
  }

  const shownName = (row: Row) => iconName(row.path, row.kind === "folder");

  function renameKey(e: KeyboardEvent, path: string) {
    const input = e.currentTarget as HTMLInputElement;
    if (e.key === "Enter") finishRename(path, input.value, true);
    else if (e.key === "Escape") {
      renaming = null;
      retry = null;
      // A new file left unnamed keeps its name and opens.
      if (openAfterRename === path) {
        openAfterRename = null;
        app.openNew(path, { newTab: true });
      }
    }
    else return;
    // The keyboard goes back to the row (until it's renamed).
    void focusRow(rowIndex.get(path) ?? -1);
  }

  function press(e: PointerEvent, path: string, name: string) {
    if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey) return;
    // Overlap both the file read and the first editor import with the press.
    if ((app.vault.has(path) || isHiddenPath(path)) && app.vault.kind(path) !== "folder") {
      if (isText(path)) void app.docs.get(path).load();
      const viewer = viewerOf(path, app.settings.values.defaultView);
      if (viewer) void preloadViewer(viewer).catch(() => {});
    }
    if (isHiddenPath(path)) return;
    // Otherwise WebKit turns the press into a text selection and the drag
    // never starts; the click still follows.
    e.preventDefault();
    const paths = picked.has(path) ? selection : [path];
    const count = outermost(paths).length;
    const label = count > 1 ? `${count} items` : name;
    drag = { paths, label, x: e.clientX, y: e.clientY, moving: false };
  }

  /** The folder a drop at (x, y) would move `paths` into, or null if none
   *  fits: not into themselves, and not where they all already are. Files
   *  from Finder (no `paths`) can go into any folder. */
  function targetAt(x: number, y: number, paths: string[]): string | null {
    const el = document.elementFromPoint(x, y)?.closest<HTMLElement>("[data-drop-folder]");
    if (!el || !tree.contains(el)) return null;
    const folder = el.dataset.dropFolder ?? "";
    if (paths.some((p) => under(folder, p)) || (paths.length > 0 && paths.every((p) => parentOf(p) === folder))) return null;
    return folder;
  }

  function pointerMove(e: PointerEvent) {
    if (!drag) return;
    if (!drag.moving && Math.hypot(e.clientX - drag.x, e.clientY - drag.y) < DRAG_START) return;
    drag.moving = true;
    drag.x = e.clientX;
    drag.y = e.clientY;
    hoverAt(e.clientX, e.clientY, drag.paths);
    // Over a pane's tab bar, the files (not folders) would open there instead.
    const files = drag.paths.some((p) => app.vault.kind(p) !== "folder");
    const tab = files ? tabPlaceAt(e.clientX, e.clientY) : null;
    if (!samePlace(tab, app.ui.tabDrop)) app.ui.tabDrop = tab;
  }

  // Files dragged in from Finder: the same highlight and spring-loaded
  // folders as a drag inside the tree.
  $effect(() => {
    const at = app.ui.fileDrag;
    untrack(() => {
      if (drag) return;
      if (at) hoverAt(at.x, at.y, []);
      else {
        dropTarget = null;
        clearTimeout(openTimer);
      }
    });
  });

  /** Dragging `paths` at (x, y): scroll near the edges, highlight the folder
   *  a drop would go into, and open a closed one held over for a moment. */
  function hoverAt(x: number, y: number, paths: string[]) {
    const box = tree.getBoundingClientRect();
    if (x >= box.left && x <= box.right) {
      if (y < box.top + EDGE) tree.scrollTop -= rowHeight / 2;
      else if (y > box.bottom - EDGE) tree.scrollTop += rowHeight / 2;
    }
    const target = targetAt(x, y, paths);
    if (target === dropTarget) return;
    dropTarget = target;
    clearTimeout(openTimer);
    if (target && app.vault.kind(target) === "folder") {
      openTimer = setTimeout(() => {
        const idx = rowIndex.get(target);
        const row = idx === undefined ? undefined : rows[idx];
        if (dropTarget === target && row && !row.expanded) app.vault.toggle(target);
      }, OPEN_DELAY);
    }
  }

  function endDrag(commit: boolean) {
    const done = drag;
    const folder = dropTarget;
    drag = null;
    dropTarget = null;
    clearTimeout(openTimer);
    if (!done?.moving) return;
    // The tab-bar mark is shared (a tab dragged along its bar sets it too):
    // only this drag's own is taken.
    const tab = app.ui.tabDrop;
    app.ui.tabDrop = null;
    swallowClick = true;
    // The click that follows pointerup lands on whatever row is under the
    // pointer; if none does, don't swallow the next real one.
    setTimeout(() => (swallowClick = false));
    if (commit && tab) app.openInPane(tab.pane, done.paths, tab.index);
    else if (commit && folder !== null) {
      selection = [];
      void attempt(() => app.moveAll(done.paths, folder));
    }
  }
  onMount(() => {
    const root = app.vault.info?.root;
    const saved = root ? savedTreeScroll.get(root) : undefined;
    if (saved && tree) {
      tree.scrollTop = saved;
      scrollTop = saved;
    }
    return () => {
      if (scrollRaf) cancelAnimationFrame(scrollRaf);
    };
  });

  let scrollRaf = 0;
  function onTreeScroll(e: Event) {
    const top = (e.currentTarget as HTMLElement).scrollTop;
    const root = app.vault.info?.root;
    if (root) savedTreeScroll.set(root, top);
    if (scrollRaf) return;
    scrollRaf = requestAnimationFrame(() => {
      scrollRaf = 0;
      scrollTop = tree ? tree.scrollTop : top;
    });
  }
</script>

<!-- A row's indent guides, folder chevron and icon. -->
{#snippet lead(row: Row)}
  {@const kind = (void extraLogosVersion, fileIcon(row.path, row.kind, row.expanded))}
  {@const tint = iconColorVar(app.icons.color(row.path))}
  {#each { length: row.depth } as _, d (d)}<span class="guide" style:left="{6 + d * indent + Math.round(7 * scale)}px" aria-hidden="true"></span>{/each}
  <span class="chevron" class:open={row.expanded} aria-hidden="true">{#if row.kind === "folder"}<Icon name="chevron-right" />{/if}</span>
  <span class="kind" class:folder={row.kind === "folder"} data-tone={"tone" in kind ? kind.tone : undefined} style:color={tint} style:opacity={tint && 1} aria-hidden="true"><FileKindIcon icon={kind} custom={app.icons.get(row.path)} /></span>
{/snippet}

<svelte:window
  onkeydown={(e) => {
    if (e.key !== "Escape") return;
    if (drag) endDrag(false);
    else selection = [];
  }}
  onpointermove={pointerMove}
  onpointerup={() => endDrag(true)}
  onpointercancel={() => endDrag(false)}
/>

<!-- Clicking empty space clears the selection (Escape does too). The rows'
     keys (arrows, Enter) are handled here. -->
<!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_noninteractive_element_interactions -->
<nav
  class="tree"
  aria-label="Files"
  bind:clientHeight={height}
  onscroll={onTreeScroll}
  oncontextmenu={(e) => openMenu(e, null, true)}
  bind:this={tree}
  onclick={(e) => e.target === e.currentTarget || (e.target as HTMLElement).classList.contains("spacer") ? (selection = []) : undefined}
  onkeydown={treeKey}
  class:dragging={drag?.moving}
  data-drop-folder=""
>
  <div class="spacer" class:drop-root={dropTarget === ""} style:height="{rows.length * rowHeight}px" style:--row-px="{rowHeight}px" role="tree">
    {#each shown as at (rows[at].path)}
      {@const row = rows[at]}
      {@const addable = row.kind === "folder" && !isHiddenPath(row.path)}
      <!-- The rows are drawn a slice at a time: each says where it is. -->
      <div
        class="item"
        style:transform="translateY({at * rowHeight}px)"
        role="treeitem"
        aria-level={row.depth + 1}
        aria-posinset={row.pos}
        aria-setsize={row.size}
        aria-expanded={row.kind === "folder" ? row.expanded : undefined}
        aria-selected={picked.has(row.path) || row.path === active}
      >
        {#if renaming === row.path}
          <!-- Renamed in place, as in Obsidian: the row keeps its icon, only the
               name before the extension is shown and edited (the icon says
               the kind; hovering the row gives the whole name). -->
          <div class="row renaming" style:padding-left="{6 + row.depth * indent}px">
            {@render lead(row)}
            <input
              class="rename"
              aria-label="New name for {row.name}"
              value={retry?.path === row.path ? retry.value : shownName(row)}
              spellcheck="false"
              autocomplete="off"
              autocorrect="off"
              autocapitalize="off"
              onkeydown={(e) => renameKey(e, row.path)}
              oncontextmenu={(e) => {
                e.preventDefault();
                e.stopPropagation();
                menu = null;
                textMenu = { x: e.clientX, y: e.clientY, input: e.currentTarget };
              }}
              onblur={(e) => {
                // The arrow keys took focus into the box's own menu: the rename goes on.
                if (textMenu && (e.relatedTarget as Element | null)?.closest("[role=menu]")) return;
                if (renaming === row.path) finishRename(row.path, e.currentTarget.value);
              }}
              {@attach (el: HTMLInputElement) => {
                el.focus();
                el.select();
              }}
            />
          </div>
        {:else}
          <button
            class="row"
            class:folder={row.kind === "folder"}
            class:hidden-item={isHiddenPath(row.path)}
            class:active={row.path === active}
            class:picked={picked.has(row.path)}
            class:drop={dropTarget === row.path}
            class:drop-inside={dropTarget !== null && dropTarget !== "" && row.path.startsWith(`${dropTarget}/`)}
            style:padding-left="{6 + row.depth * indent}px"
            class:addable
            aria-label={row.name}
            tabindex={at === focusAt ? 0 : -1}
            data-at={at}
            data-hue={row.kind === "folder" ? undefined : fileHue(row.path)}
            aria-expanded={row.kind === "folder" ? row.expanded : undefined}
            onfocus={() => {
              focusPath = row.path;
              focusWas = at;
            }}
            onclick={(e) => click(e, row.path, row.kind)}
            oncontextmenu={(e) => openMenu(e, row.path, row.kind === "folder")}
            onpointerdown={(e) => press(e, row.path, row.name)}
            data-drop-folder={row.kind === "folder" ? (isHiddenPath(row.path) ? undefined : row.path) : (isHiddenPath(parentOf(row.path)) ? undefined : parentOf(row.path))}
          >
            {@render lead(row)}
            <span class="name">{shownName(row)}</span>
          </button>
          {#if addable}
            <!-- Over the row's right end, not in it: a button can't hold
                 another. The keys
                 and screen readers have the + in the row's menu (New note). -->
            <div class="side" aria-hidden="true">
              <button
                class="add"
                tabindex="-1"
                data-drop-folder={row.path}
                onclick={() => attempt(() => app.newNote(row.path))}
                oncontextmenu={(e) => openMenu(e, row.path, true)}
              ><Icon name="plus" /></button>
            </div>
          {/if}
        {/if}
      </div>
    {/each}
  </div>
</nav>

{#if drag?.moving}
  <div class="drag-label" style:left="{drag.x + 12}px" style:top="{drag.y + 8}px" aria-hidden="true" {@attach showThrough}>{drag.label}</div>
{/if}


{#if menu}
  {@const target = menu.path}
  {@const locked = menu.locked}
  {@const hidden = target !== null && isHiddenPath(target)}
  <ContextMenu x={menu.x} y={menu.y} label="File actions" keyboard={menu.keyboard} onclose={() => (menu = null)}>
    {#if hidden}
      <button role="menuitem" tabindex="-1" onclick={() => attempt(() => app.revealInFinder(target))}>{REVEAL_LABEL}</button>
      <button role="menuitem" tabindex="-1" onclick={() => attempt(() => app.copyPath(target))}>Copy path</button>
      {#if !menu.folder}
        <div class="menu-sep" role="separator"></div>
        <button role="menuitem" tabindex="-1" onclick={() => attempt(async () => app.workspace.splitOpen(target, app.workspace.activePane, "right"))}>Split right</button>
        <button role="menuitem" tabindex="-1" onclick={() => attempt(async () => app.workspace.splitOpen(target, app.workspace.activePane, "left"))}>Split left</button>
        {#if !target.split("/").at(-1)?.startsWith(".") && !/(^|\/)\.(orchid|git|hg|svn|trash)(\/|$)/i.test(target)}
          <div class="menu-sep" role="separator"></div>
          <button role="menuitem" tabindex="-1" class="danger" onclick={() => attempt(() => app.remove(target))}>Delete</button>
        {/if}
      {/if}
    {:else}
      {#if menu.folder}
        <button role="menuitem" tabindex="-1" onclick={() => attempt(() => app.newNote(menuFolder))}>New note</button>
        <button role="menuitem" tabindex="-1" onclick={() => app.chooseSourceKind(menuFolder)}>New source file</button>
        <button role="menuitem" tabindex="-1" onclick={() => attempt(() => app.newDrawing(menuFolder))}>New drawing</button>
        <button role="menuitem" tabindex="-1" onclick={() => app.chooseNotebookLanguage(menuFolder)}>New notebook</button>
        <button role="menuitem" tabindex="-1" onclick={() => app.chooseLanguage(menuFolder)}>New language</button>
        <button role="menuitem" tabindex="-1" onclick={() => app.chooseWebLink(menuFolder)}>New website</button>
        <button role="menuitem" tabindex="-1" onclick={() => attempt(() => app.newFolder(menuFolder))}>New folder</button>
        {#if target === null}
          <div class="menu-sep" role="separator"></div>
          <button role="menuitem" tabindex="-1" onclick={() => attempt(() => app.vault.toggleHidden(""))}>{app.vault.showsHidden?.("") ? "Hide hidden" : "Show hidden"}</button>
        {/if}
      {/if}
      {#if target !== null && picked.has(target) && locked === false}
        {@const paths = outermost(selection)}
        <div class="menu-sep" role="separator"></div>
        <button role="menuitem" tabindex="-1" class="danger" onclick={() => attempt(() => app.removeAll(paths).then((done) => done && (selection = [])))}>Delete {paths.length} items</button>
      {:else if target !== null}
        <FileMenuItems {app} path={target} folder={menu.folder} pane={app.workspace.activePane} run={attempt} rename={() => (renaming = target)} />
        {#if menu.folder}
          <button role="menuitem" tabindex="-1" onclick={() => attempt(() => app.vault.toggleHidden(target))}>{app.vault.showsHidden?.(target) ? "Hide hidden" : "Show hidden"}</button>
          <button role="menuitem" tabindex="-1" onclick={() => attempt(() => app.setFolderLocked(target, !locked).then(() => wasLocked.set(target, !locked)))}>{locked ? "Unlock folder" : "Lock folder"}</button>
        {/if}
        {#if locked === false}
          <div class="menu-sep" role="separator"></div>
          <button role="menuitem" tabindex="-1" class="danger" onclick={() => attempt(() => app.remove(target))}>Delete</button>
        {/if}
      {/if}
    {/if}
  </ContextMenu>
{/if}

{#if textMenu && renaming !== null}
  {@const input = textMenu.input}
  <ContextMenu x={textMenu.x} y={textMenu.y} label="Edit name" onclose={closeTextMenu}>
    <button role="menuitem" tabindex="-1" onclick={() => editName(input, "cut")}>Cut</button>
    <button role="menuitem" tabindex="-1" onclick={() => editName(input, "copy")}>Copy</button>
    <button role="menuitem" tabindex="-1" onclick={() => editName(input, "paste")}>Paste</button>
    <div class="menu-sep" role="separator"></div>
    <button role="menuitem" tabindex="-1" onclick={() => editName(input, "all")}>Select all</button>
  </ContextMenu>
{/if}

<style>
  .tree {
    height: 100%;
    overflow-y: auto;
    padding: var(--list-pad) 0;
  }
  .spacer {
    position: relative;
    min-height: 100%;
  }
  .dragging,
  .dragging .row {
    cursor: grabbing;
  }
  /* No text gets selected while a row is dragged across the window. */
  :global(body.dragging-tree) {
    user-select: none;
    -webkit-user-select: none;
  }
  .drag-label {
    position: fixed;
    z-index: 50;
    max-width: 240px;
    padding: 3px 8px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    pointer-events: none;
    color: var(--fg);
    background: var(--bg-raised);
    border-radius: var(--radius-md);
    box-shadow: var(--shadow-float);
  }
  .drop-root {
    outline: 2px dashed var(--accent);
    outline-offset: -4px;
    background: var(--accent-soft);
  }
  .item {
    position: absolute;
    top: 0;
    left: var(--list-pad);
    right: var(--list-pad);
    height: var(--row-px);
    will-change: transform;
  }
  .row {
    user-select: none;
    -webkit-user-select: none;
    position: absolute;
    inset: 0;
    display: flex;
    align-items: center;
    gap: 2px;
    border: 0;
    border-radius: var(--radius-md);
    background: none;
    padding-right: var(--row-pad);
    color: var(--fg);
    cursor: pointer;
    text-align: left;
    white-space: nowrap;
  }
  /* Room for the + while it shows. */
  .item:hover .row.addable {
    padding-right: calc(var(--row-pad) + var(--icon-size) + 10px);
  }
  .side {
    position: absolute;
    inset: 0 var(--row-pad) 0 auto;
    display: flex;
    align-items: center;
    gap: 4px;
    pointer-events: none;
  }
  .add {
    display: flex;
    visibility: hidden;
    padding: 4px;
    border: 0;
    border-radius: var(--radius-sm);
    background: none;
    color: var(--fg-muted);
    cursor: pointer;
    pointer-events: auto;
  }
  .item:hover .add {
    visibility: visible;
  }
  .dragging .item .add {
    visibility: hidden;
  }
  .add:hover {
    color: var(--fg);
  }
  /* The + is beside the row, not in it: the row stays lit under it. */
  .item:hover .row:not(.active, .picked, .drop, .drop-inside) {
    color: var(--accent);
  }
  .row.hidden-item {
    opacity: 0.65;
  }
  .row.hidden-item:hover,
  .row.hidden-item.active {
    opacity: 1;
  }
  .row.active {
    background: color-mix(in srgb, var(--accent) 18%, var(--bg-sidebar));
    color: var(--h1);
    font-weight: 600;
  }
  /* The row the keyboard is on. */
  .row:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: -2px;
  }
  /* ⌘-/Shift-click selection: every picked row alike, the open one included. */
  .row.picked {
    background: color-mix(in srgb, var(--accent) 22%, var(--bg-sidebar));
  }
  /* The folder a drag would move into: its row and everything in it. */
  .row.drop,
  .row.drop-inside {
    background: var(--accent-soft);
  }
  .row.drop {
    color: var(--accent);
    outline: 2px solid var(--accent);
    outline-offset: -2px;
  }
  .row.drop .name {
    color: var(--accent);
    font-weight: 600;
  }
  .row.renaming {
    background: var(--bg);
    outline: 2px solid var(--accent);
    outline-offset: -2px;
    cursor: text;
  }
  .rename {
    flex: 1;
    min-width: 0;
    height: 100%;
    margin: 0;
    padding: 0;
    border: 0;
    outline: none;
    background: none;
    font: inherit;
    color: var(--fg);
    caret-color: var(--accent);
    user-select: text;
    -webkit-user-select: text;
  }
  .name {
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .folder .name {
    color: var(--fg);
  }
  /* One vertical line per enclosing folder, under that folder's chevron. */
  .guide {
    position: absolute;
    top: 0;
    bottom: 0;
    width: 1px;
    /* A tint of the text, so it shows on the sidebar. */
    background: color-mix(in srgb, var(--fg) 16%, transparent);
  }
  .chevron {
    display: flex;
    justify-content: center;
    width: var(--icon-size);
    flex-shrink: 0;
    color: var(--fg-faint);
    transition: transform 0.1s;
  }
  .chevron.open {
    transform: rotate(90deg);
  }
  /* The file-kind icon: the format's logo in its own colours; folders, and
     line icons, in the theme's. */
  .kind {
    display: flex;
    margin: 0 6px 0 1px;
    color: var(--tone, var(--fg-faint));
  }
  .kind.folder {
    color: var(--accent);
    opacity: 0.75;
  }
  .row.active .kind {
    color: var(--accent);
    opacity: 1;
  }
</style>
