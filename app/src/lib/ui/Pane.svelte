<script lang="ts">
  import { tick, untrack } from "svelte";
  import type { Orchid } from "../app.svelte";
  import type { Pane } from "../state/workspace.svelte";
  import { COPILOT_PATH, isCopilotTab, isJupyter, isLanguage, isLean, isMarkdown, isNotebook, isPdf, isTerminal, isText, isVirtualTab, showsWebsite } from "../paths";
  import { errorMessage } from "../primitives/errorMessage";
  import { websiteFor } from "../website/sites";
  import { runKind } from "../notebook/run";
  import { viewerOf, viewsOf } from "../views";
  import Icon, { type IconName } from "./Icon.svelte";
  import NoteView from "./NoteView.svelte";
  import { fileHue } from "../icons/fileIcons";
  import FileCrumbs from "./FileCrumbs.svelte";
  import FileMenuItems from "./FileMenuItems.svelte";
  import PathIcon from "./PathIcon.svelte";
  import TabRename from "./TabRename.svelte";
  import ViewSwitch from "./ViewSwitch.svelte";
  import { labelKeys } from "../state/hotkeys.svelte";
  import ContextMenu from "../primitives/ContextMenu.svelte";
  import { markDrop, notifyLayers, showThrough } from "../primitives/layers";
  import { pdfSaveErrors } from "../state/pdfPanes";
  import { themeFor } from "../themes";
  import { samePlace, tabPlaceAt } from "./tabDrop";
  import { lazyComponent } from "../lazy.svelte";
  import type { ScreenPoint } from "../ipc";

  const editHistory = lazyComponent(() => import("./EditHistory.svelte"));
  const notebookActions = lazyComponent(() => import("./NotebookActions.svelte"));
  const languageActions = lazyComponent(() => import("../language/LanguageActions.svelte"));
  const terminalPanel = lazyComponent(() => import("./terminal/TerminalPanel.svelte"));
  const copilotPanel = lazyComponent(() => import("./copilot/CopilotPanel.svelte"));
  const modelPicker = lazyComponent(() => import("./copilot/ModelPicker.svelte"));
  const websiteView = lazyComponent(() => import("../website/WebsiteView.svelte"));

  let { app, pane, first }: { app: Orchid; pane: Pane; first: boolean } = $props();
  const activeTab = $derived(pane.tabs.find((t) => t.id === pane.active) ?? null);
  /** Back (-1) or Forward (1) has somewhere to go: a Web Viewer tab's own
   *  history first, then the tab's history (as `app.navigate` goes). */
  const canGo = (dir: -1 | 1) =>
    !!activeTab &&
    ((showsWebsite(activeTab.path) && !!websiteFor(activeTab.path)?.can(dir)) || (dir < 0 ? activeTab.back : activeTab.forward).length > 0);
  const focused = $derived(app.workspace.activePane === pane.id);

  /** PDF and Web Viewer tabs shown lately stay open, hidden, while another tab
   *  shows, so coming back to one keeps its state, video playback, and scroll. */
  const KEEP = 3;
  const isKept = (path: string) => isPdf(path) || showsWebsite(path);
  let shownKept = $state<{ key: string; kind: "pdf" | "website"; at: number; id: number; path: string }[]>([]);
  type PaneTab = Pane["tabs"][number];
  /** The tab a kept view belongs to: still showing it, or a step back or forward from it. */
  const keptTab = (k: { id: number; path: string }) => pane.tabs.find((t) => t.id === k.id && (t.path === k.path || (isPdf(k.path) && (t.back.includes(k.path) || t.forward.includes(k.path)))));
  const keptKey = (t: { id: number; path: string }) => `${t.id}:${t.path}`;
  $effect(() => {
    const t = activeTab;
    if (!t || !isKept(t.path)) return;
    const key = keptKey(t);
    const kind: "pdf" | "website" = isPdf(t.path) ? "pdf" : "website";
    untrack(() => {
      const at = performance.now();
      let next = shownKept.filter((k) => keptTab(k));
      next = next.some((k) => k.key === key) ? next.map((k) => (k.key === key ? { ...k, at } : k)) : [...next, { key, kind, at, id: t.id, path: t.path }];
      while (next.filter((k) => k.kind === kind).length > KEEP) {
        const oldest = next.filter((k) => k.kind === kind).reduce((a, b) => (b.at < a.at ? b : a));
        next = next.filter((k) => k !== oldest);
      }
      shownKept = next;
    });
  });
  /** The kept tabs (PDFs & websites) to keep mounted (active one included). */
  const keptTabs = $derived.by(() => {
    const kept = shownKept.map((k) => ({ key: k.key, path: k.path, tab: keptTab(k) }));
    if (activeTab && isKept(activeTab.path) && !kept.some((k) => k.key === keptKey(activeTab))) kept.push({ key: keptKey(activeTab), path: activeTab.path, tab: activeTab });
    return kept.flatMap(({ key, path, tab }) => (tab ? [{ key, tab: tab.path === path ? tab : ({ ...tab, path } as PaneTab), shown: tab === activeTab && tab.path === path }] : []));
  });
  /** Where the "New tab" tab sits: an empty pane always shows one. */
  const newTabAt = $derived(pane.newTabAt ?? (pane.tabs.length === 0 ? 0 : null));
  const ACTIONS: { icon: IconName; label: string; command: string; hue: string }[] = [
    { icon: "new-note", label: "New note", command: "new-note", hue: "note" },
    { icon: "notebook", label: "New notebook", command: "new-notebook", hue: "notebook" },
    { icon: "search", label: "Go to file", command: "quick-open", hue: "other" },
    { icon: "globe", label: "Web viewer", command: "open-web-viewer", hue: "code" },
    { icon: "sparkles", label: "New copilot chat", command: "new-copilot-tab", hue: "copilot" },
  ];
  const actions = $derived(ACTIONS.map((a) => ({ ...a, shortcut: app.shortcut(a.command) })));

  const closeNewTab = () => app.closeNewTab(pane.id);

  /** Run a command in this pane (back, forward, new tab). */
  function runHere(command: string) {
    app.workspace.focusPane(pane.id);
    void app.runCommand(command);
  }

  /** The tab whose name is being edited in place of its label. */
  let renaming = $state<number | null>(null);

  // ⌘N and "Rename file…" ask for the active file's name: its tab's label
  // becomes a box with the name selected.
  $effect(() => {
    const [want, tab] = [app.ui.editTitle, activeTab];
    if (!want || !tab || isVirtualTab(tab.path) || want.path !== tab.path || !focused) return;
    renaming = tab.id;
    app.ui.editTitle = null;
  });

  /** A tab being dragged (the empty tab too). Along its own bar it follows
   *  the pointer and the others slide aside to open the gap it will drop
   *  into; over another pane's tab bar a copy of it follows the pointer and
   *  a mark shows where it will go there. Out of the window, a window of its
   *  own opens under the pointer and follows it, to stay where it's let go
   *  (or close again if it comes back in). It moves once the pointer has
   *  gone DRAG_START px. */
  const DRAG_START = 5;
  const SLIDE_MS = 160;
  interface TabDrag {
    /** The tab's id; null for the empty tab. */
    id: number | null;
    name: string;
    /** Where the press was, and where the pointer is now. */
    x: number;
    y: number;
    nowX: number;
    nowY: number;
    moving: boolean;
    /** The bar's tabs left to right (null: the empty tab), the dragged
     *  one's place among them, and every one's box, when the drag began. */
    order: (number | null)[];
    from: number;
    boxes: DOMRect[];
    /** How far it can go either way, keeping to its bar. */
    minDx: number;
    maxDx: number;
    /** Over another pane's tab bar, over a side of a pane to split to, or
     *  out of the window. */
    away: boolean;
    /** Out of the window, in a window of its own. */
    out: boolean;
  }
  let tabDrag = $state<TabDrag | null>(null);
  // Its name follows the pointer, over a website too.
  $effect(() => {
    void [tabDrag?.nowX, tabDrag?.nowY];
    if (tabDrag?.away) notifyLayers();
  });
  /** The window a tab dragged out is in: its label once open (null if it
   *  couldn't), and where it should be. Moves go one at a time, the latest
   *  winning. */
  interface Detached {
    label: Promise<string | null>;
    at: ScreenPoint;
    sending: boolean;
    live: boolean;
  }
  let detached: Detached | null = null;
  /** The pressed tab, taken hold of once it's dragged (not before: a plain
   *  click must still reach its title). */
  let held: { el: HTMLElement; pointer: number } | null = null;
  let tabsEl = $state<HTMLDivElement | null>(null);
  /** A drop's tabs jump to their new order in one frame, unanimated. */
  let settling = $state(false);
  /** The click that ends a drag must not also activate the tab under it. */
  let swallowClick = false;

  /** Every tab in the bar, the empty one too, left to right. */
  const tabEls = () => (tabsEl ? [...tabsEl.querySelectorAll<HTMLElement>("[data-tab-slot]")] : []);
  /** Tab `i`'s place in the bar, counting the empty tab before it. */
  const slotIndex = (i: number) => (newTabAt !== null && newTabAt <= i ? i + 1 : i);

  /** Non-reactive press info recorded on pointerdown; layout measurement and
   *  reactive `tabDrag` creation are deferred until movement exceeds DRAG_START. */
  let pendingTab: { id: number | null; name: string; x: number; y: number } | null = null;

  function pressTab(e: PointerEvent, id: number | null, name: string) {
    if (e.button !== 0 || (e.target as HTMLElement).closest(".close, input")) return;
    // Activate immediately on pointerdown (like Chrome/VS Code) instead of
    // waiting 60–100ms for pointerup/click.
    if (id === null) {
      if (pane.active !== null) app.workspace.showNewTab(pane.id);
    } else if (pane.active !== id) {
      app.workspace.activate(id);
    }
    held = { el: e.currentTarget as HTMLElement, pointer: e.pointerId };
    pendingTab = { id, name, x: e.clientX, y: e.clientY };
    window.addEventListener("pointermove", dragTab);
    window.addEventListener("pointerup", dropTab);
    window.addEventListener("pointercancel", cancelTabDrag);
    window.addEventListener("keydown", escapeTabDrag, true);
  }

  /** How far the dragged tab has gone along its bar, kept to the bar. */
  const draggedDx = (d: TabDrag) => (d.away ? 0 : Math.max(d.minDx, Math.min(d.maxDx, d.nowX - d.x)));

  /** Where among the tabs the dragged one would land: past each tab whose
   *  middle its leading edge has reached, as tabs in a browser go. */
  function slotOf(d: TabDrag): number {
    if (d.away) return d.from;
    const own = d.boxes[d.from];
    const dx = draggedDx(d);
    const [left, right] = [own.left + dx, own.right + dx];
    let slot = 0;
    d.boxes.forEach((b, j) => {
      const middle = b.left + b.width / 2;
      if (j < d.from ? left >= middle : j > d.from && right > middle) slot++;
    });
    return slot;
  }

  /** How far the tab in place `i` moves aside while another is dragged past it. */
  function shiftOf(d: TabDrag | null, i: number): number {
    if (!d?.moving) return 0;
    if (i === d.from) return draggedDx(d);
    const slot = slotOf(d);
    // Tabs sit edge to edge: each moves aside by the dragged one's width.
    const gap = d.boxes[d.from].width;
    if (d.from < slot && i > d.from && i <= slot) return -gap;
    if (slot < d.from && i >= slot && i < d.from) return gap;
    return 0;
  }

  function dragTab(e: PointerEvent) {
    if (!tabDrag) {
      if (!pendingTab || Math.hypot(e.clientX - pendingTab.x, e.clientY - pendingTab.y) < DRAG_START) return;
      const order: (number | null)[] = pane.tabs.map((t) => t.id);
      if (newTabAt !== null) order.splice(newTabAt, 0, null);
      const from = order.indexOf(pendingTab.id);
      const boxes = tabEls().map((el) => el.getBoundingClientRect());
      const box = boxes[from];
      if (!tabsEl || from < 0 || !box) {
        pendingTab = null;
        return;
      }
      const bar = tabsEl.getBoundingClientRect();
      tabDrag = {
        id: pendingTab.id, name: pendingTab.name, x: pendingTab.x, y: pendingTab.y,
        nowX: e.clientX, nowY: e.clientY, moving: false, order, from, boxes,
        minDx: bar.left - box.left, maxDx: Math.max(0, (boxes.at(-1)?.right ?? box.right) - box.right), away: false, out: false,
      };
      pendingTab = null;
      if (held) {
        // Moves keep coming over a PDF or a page preview, whose frames would
        // otherwise take them, and from out of the window.
        try {
          held.el.setPointerCapture(held.pointer);
        } catch {
          // the pointer is gone already
        }
      }
    }
    tabDrag.moving = true;
    tabDrag.nowX = e.clientX;
    tabDrag.nowY = e.clientY;
    const outside = e.clientX < 0 || e.clientY < 0 || e.clientX >= innerWidth || e.clientY >= innerHeight;
    const virtual = tabDrag.id !== null && isVirtualTab(pane.tabs.find((t) => t.id === tabDrag!.id)?.path);
    if (outside && virtual) {
      app.ui.tabDrop = app.ui.splitDrop = null;
      tabDrag.away = false;
      tabDrag.nowX = tabDrag.x;
      tabDrag.nowY = tabDrag.y;
      return;
    }
    if (outside) {
      tabDrag.away = tabDrag.out = true;
      app.ui.tabDrop = app.ui.splitDrop = null;
      follow(tabDrag, { x: e.screenX, y: e.screenY });
      return;
    }
    if (tabDrag.out) comeBack(tabDrag);
    // Over another pane's tab bar it would go there, where the mark shows;
    // over a pane itself, into a new pane on the half it's over.
    const place = tabPlaceAt(e.clientX, e.clientY);
    const away = place !== null && place.pane !== pane.id ? place : null;
    const split = place ? null : splitAt(e.clientX, e.clientY, tabDrag.id);
    tabDrag.away = away !== null || split !== null;
    if (!samePlace(away, app.ui.tabDrop)) app.ui.tabDrop = away;
    if (split?.pane !== app.ui.splitDrop?.pane || split?.side !== app.ui.splitDrop?.side) app.ui.splitDrop = split;
  }

  /** Keep the dragged-out tab's window under the pointer at screen point
   *  `pointer`, opening it the first time: placed so the pointer holds its
   *  tab where it held this one (it shows as the first tab there). */
  function follow(d: TabDrag, pointer: ScreenPoint) {
    const grab = { x: d.x - d.boxes[d.from].left + d.boxes[0].left, y: d.y };
    const at = { x: pointer.x - grab.x * app.zoom, y: pointer.y - grab.y * app.zoom };
    if (!detached) {
      const path = d.id === null ? "" : (pane.tabs.find((t) => t.id === d.id)?.path ?? "");
      const label = app.detach(path, { at, background: themeFor(app.theme).bgRgb }).catch((e) => {
        app.notify(errorMessage(e));
        return null;
      });
      detached = { label, at, sending: false, live: true };
      return;
    }
    detached.at = at;
    void sendMoves(detached);
  }

  async function sendMoves(out: Detached) {
    if (out.sending) return;
    out.sending = true;
    const label = await out.label;
    let sent: ScreenPoint | null = null;
    while (label && out.live && out.at !== sent) {
      sent = out.at;
      await app.backend.moveWindow(label, sent).catch(() => {});
    }
    out.sending = false;
  }

  /** The dragged-out tab came back in (or the drag ended without it): its window goes. */
  function comeBack(d: TabDrag) {
    d.out = false;
    const out = detached;
    detached = null;
    if (!out) return;
    out.live = false;
    void out.label.then((label) => {
      if (label) app.backend.discardWindow(label).catch(() => {});
    });
  }

  /** The pane under (x, y) and the half of it the pointer is over, if tab
   *  `id` (null: the empty tab) can split off there: not beside itself when
   *  it's all its pane has. */
  function splitAt(x: number, y: number, id: number | null): { pane: number; side: "left" | "right" } | null {
    const el = document.elementFromPoint(x, y)?.closest<HTMLElement>("[data-pane-drop]");
    if (!el) return null;
    const target = Number(el.dataset.paneDrop);
    const alone = id === null ? pane.tabs.length === 0 : pane.tabs.length === 1 && pane.tabs[0].id === id;
    if (target === pane.id && alone) return null;
    const box = el.getBoundingClientRect();
    return { pane: target, side: x < box.left + box.width / 2 ? "left" : "right" };
  }

  async function endTabDrag(commit: boolean) {
    window.removeEventListener("pointermove", dragTab);
    window.removeEventListener("pointerup", dropTab);
    window.removeEventListener("pointercancel", cancelTabDrag);
    window.removeEventListener("keydown", escapeTabDrag, true);
    pendingTab = null;
    const done = tabDrag;
    const away = app.ui.tabDrop;
    const split = app.ui.splitDrop;
    if (!done?.moving) {
      tabDrag = null;
      return;
    }
    app.ui.tabDrop = null;
    app.ui.splitDrop = null;
    swallowClick = true;
    setTimeout(() => (swallowClick = false));
    if (done.out && commit && detached) {
      // Let go out of the window: the tab stays in its own.
      const out = detached;
      detached = null;
      tabDrag = null;
      const label = await out.label;
      out.live = false;
      if (label) await app.landDetached(label, done.id === null ? { paneId: pane.id } : { tabId: done.id }).catch((e) => app.notify(errorMessage(e)));
      return;
    }
    comeBack(done);
    if (!commit) {
      tabDrag = null; // everything slides back
      return;
    }
    if (away) {
      tabDrag = null;
      if (done.id === null) app.workspace.moveNewTab(pane.id, away.pane, away.index);
      else app.workspace.moveTab(done.id, away.pane, away.index);
      return;
    }
    if (split) {
      tabDrag = null;
      if (done.id === null) app.workspace.moveNewTabBeside(pane.id, split.pane, split.side);
      else app.workspace.splitMove(done.id, split.pane, split.side);
      return;
    }
    if (done.id === null) app.workspace.showNewTab(pane.id);
    else app.workspace.activate(done.id);
    const slot = slotOf(done);
    if (slot === done.from) {
      tabDrag = null; // it glides back into its own place
      return;
    }
    // The tabs take their new order where they're showing now, then the
    // dragged one glides from where it was let go into its gap.
    const left = done.boxes[done.from].left + draggedDx(done);
    const order = done.order.filter((_, i) => i !== done.from);
    order.splice(slot, 0, done.id);
    settling = true;
    tabDrag = null;
    app.workspace.arrange(pane.id, order);
    await tick();
    const el = tabEls()[slot];
    const dx = el ? left - el.getBoundingClientRect().left : 0;
    if (el && dx) el.animate([{ transform: `translateX(${dx}px)` }, { transform: "none" }], { duration: SLIDE_MS, easing: "cubic-bezier(0.2, 0, 0, 1)" });
    requestAnimationFrame(() => (settling = false));
  }
  // A pane closed mid-drag (its last tab dragged out) lets go of the pointer.
  $effect(() => () => {
    if (tabDrag || pendingTab) void endTabDrag(false);
  });
  const dropTab = () => void endTabDrag(true);
  const cancelTabDrag = () => void endTabDrag(false);
  function escapeTabDrag(e: KeyboardEvent) {
    if (e.key !== "Escape" || !tabDrag?.moving) return;
    e.preventDefault();
    e.stopPropagation();
    void endTabDrag(false);
  }

  /** A tab's right-click menu (`id` null: the empty tab's). */
  let menu = $state<{ x: number; y: number; id: number | null; path: string } | null>(null);

  function openMenu(e: MouseEvent, id: number | null, path: string) {
    e.preventDefault();
    e.stopPropagation();
    menu = { x: e.clientX, y: e.clientY, id, path };
  }

  /** Run a menu item: started before the menu goes, as it reads the menu's tab. */
  function fromMenu(action: () => Promise<unknown>) {
    const done = action();
    menu = null;
    done.catch((e) => app.notify(errorMessage(e)));
  }
  /** Where a file dragged from the tree would open in this pane's tab bar. */
  const dropAt = $derived(app.ui.tabDrop?.pane === pane.id ? app.ui.tabDrop.index : null);
</script>

{#snippet newTab()}
  {@const at = newTabAt ?? 0}
  {@const shown = pane.active === null}
  <!-- The empty tab drags like any other, an empty pane's own one too. -->
  <div
    class="tab"
    class:active={shown}
    class:lifted={tabDrag?.moving && !tabDrag.away && tabDrag.id === null}
    class:dragged={tabDrag?.moving && tabDrag.away && tabDrag.id === null}
    style:transform={tabDrag?.moving ? `translateX(${shiftOf(tabDrag, at)}px)` : undefined}
    role="tab"
    tabindex="-1"
    aria-selected={shown}
    data-tab-slot={at}
    onpointerdown={(e) => pressTab(e, null, "New tab")}
    oncontextmenu={(e) => openMenu(e, null, "")}
  >
    <button class="title" onclick={() => !swallowClick && app.workspace.showNewTab(pane.id)}>New tab</button>
    {#if app.canCloseNewTab(pane.id)}
      <button class="close" aria-label="Close New tab" onclick={closeNewTab}><Icon name="x" /></button>
    {/if}
  </div>
{/snippet}

<!-- The listeners only track which pane has focus; the pane itself is not a control. -->
<!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
<section class="pane" class:focused class:first data-pane-id={pane.id} data-hue={fileHue(activeTab?.path)} style:flex-grow={pane.size} onfocusin={() => app.workspace.focusPane(pane.id)} onmousedown={() => app.workspace.focusPane(pane.id)} aria-label="Pane">
  <div class="bar" data-tauri-drag-region>
    {#if first}
      {@const toggle = app.left.open ? "Collapse sidebar" : "Expand sidebar"}
      <button class="icon-button" aria-label={toggle} onclick={() => app.runCommand("toggle-left-sidebar")}><Icon name="panel-left" /></button>
    {/if}
    <div class="history">
      <button class="icon-button" aria-label="Back" disabled={!canGo(-1)} onclick={() => runHere("go-back")}><Icon name="chevron-left" /></button>
      <button class="icon-button" aria-label="Forward" disabled={!canGo(1)} onclick={() => runHere("go-forward")}><Icon name="chevron-right" /></button>
    </div>
    <!-- Files dragged from the tree drop here as tabs; the mark shows where. -->
    <div class="tabs" class:settling style:--slide="{SLIDE_MS}ms" role="tablist" data-tauri-drag-region data-tab-drop={pane.id} bind:this={tabsEl}>
      {#each pane.tabs as tab, i (tab.id)}
        {@const doc = isText(tab.path) && !isVirtualTab(tab.path) ? app.docs.peek(tab.path) : null}
        {@const saveError = doc ? doc.error : (pdfSaveErrors.get(tab.path) ?? null)}
        {@const tabCopilot = isCopilotTab(tab.path) ? app.copilotFor(tab.path) : null}
        {#if newTabAt === i}{@render newTab()}{/if}
        {#if dropAt === i}<span class="drop-mark" aria-hidden="true" {@attach markDrop}></span>{/if}
        <div
          class="tab"
          class:active={tab.id === pane.active}
          class:lifted={tabDrag?.moving && !tabDrag.away && tabDrag.id === tab.id}
          class:dragged={tabDrag?.moving && tabDrag.away && tabDrag.id === tab.id}
          style:transform={tabDrag?.moving ? `translateX(${shiftOf(tabDrag, slotIndex(i))}px)` : undefined}
          role="tab"
          tabindex="-1"
          aria-selected={tab.id === pane.active}
          data-tab-index={i}
          data-hue={fileHue(tab.path)}
          data-tab-slot={slotIndex(i)}
          onpointerdown={(e) => pressTab(e, tab.id, app.tabName(tab.path))}
          oncontextmenu={(e) => openMenu(e, tab.id, tab.path)}
        >
          <span class="type"><PathIcon {app} path={tab.path} /></span>{#if renaming === tab.id}<TabRename
              {app} path={tab.path} done={() => (renaming = null)} />{:else}<button
              class="title" class:gone={doc?.status === "deleted" && !doc.dirty}
              title={saveError ? `Couldn't save: ${saveError}` : doc?.status === "deleted" && !doc.dirty ? "Deleted" : undefined}
              onclick={() => !swallowClick && app.workspace.activate(tab.id)}>
              {app.tabName(tab.path)}{#if doc?.dirty || saveError}<span class="dirty" class:failing={saveError !== null} role="img" aria-label={saveError ? "not saved" : "unsaved"}>•</span>{:else if tabCopilot?.working}<span class="copilot-dot working" role="img" aria-label="running">•</span>{:else if tabCopilot?.unseen}<span class="copilot-dot unseen" role="img" aria-label="new reply">•</span>{/if}
            </button>{/if}
          <button class="close" aria-label="Close {app.tabName(tab.path)}" onclick={() => app.closeTab(tab.id)}><Icon name="x" /></button>
        </div>
      {/each}
      {#if newTabAt === pane.tabs.length}{@render newTab()}{/if}
      {#if dropAt === pane.tabs.length}<span class="drop-mark" aria-hidden="true" {@attach markDrop}></span>{/if}
      <button class="icon-button new" aria-label="New tab" onclick={() => runHere("new-tab")}><Icon name="plus" /></button>
      <span class="bar-drag" data-tauri-drag-region aria-hidden="true"></span>
    </div>
    {#if tabDrag?.moving && tabDrag.away && !tabDrag.out}
      <div class="tab-ghost" style:left="{tabDrag.nowX + 10}px" style:top="{tabDrag.nowY + 8}px" aria-hidden="true" {@attach showThrough}>{tabDrag.name}</div>
    {/if}
  </div>
  <!-- The file's own actions, at the right (Undo and Redo at the left); its name is the tab's.
       A file with none (a PDF, a drawing) has no bar: its own toolbar or content goes up. -->
  {#if activeTab && isCopilotTab(activeTab.path)}
    {@const activeCopilot = app.copilotFor(activeTab.path)}
    {@const isPrimary = activeTab.path === COPILOT_PATH}
    <header class="view-header">
      {#if activeCopilot && modelPicker.value}{@const ModelPicker = modelPicker.value}<ModelPicker copilot={activeCopilot} />{/if}
      <div class="view-actions">
          <button
            class="icon-button" class:pressed={activeCopilot?.showHistory ?? false} aria-label="Chat history" aria-pressed={activeCopilot?.showHistory ?? false}
            onclick={() => void app.loadCopilotFor(activeTab.path).then((c) => (c.showHistory = !c.showHistory))}
          ><Icon name="history" /></button>
        <button class="icon-button" aria-label="New chat" onclick={() => { activeCopilot?.preview.close(); void app.loadCopilotFor(activeTab.path).then((c) => c.newChat()); }}><Icon name="message-plus" /></button>
        <button class="icon-button" aria-label="New Copilot tab" onclick={() => void app.openNewCopilotTab()}><Icon name="plus" /></button>
        {#if isPrimary}
          <button class="icon-button" aria-label="Float copilot" onclick={() => app.moveCopilot("float")}><Icon name="pop-out" /></button>
          <button class="icon-button" aria-label="Dock in sidebar" onclick={() => app.moveCopilot("side")}><Icon name="panel-right" /></button>
        {/if}
      </div>
    </header>
  {:else if activeTab && (isNotebook(activeTab.path) || isLanguage(activeTab.path) || viewsOf(activeTab.path).length > 1 || runKind(activeTab.path))}
    {@const kind = runKind(activeTab.path)}
    {@const path = activeTab.path}
    <header class="view-header">
      {#if isNotebook(path) || viewerOf(path, app.workspace.viewOf(activeTab)) === "editor"}
        <div class="view-history">
          {#if editHistory.value}{@const EditHistory = editHistory.value}<EditHistory {path} readOnly={isMarkdown(path) && !isNotebook(path) && app.workspace.viewOf(activeTab) === "read"} />{/if}
        </div>
      {/if}
      <FileCrumbs {app} {path} />
      <div class="view-actions">
        {#if isLean(path)}
          {@const english = app.runs.english.get(path) !== null}
          <button class="icon-button" aria-label="In English" aria-pressed={english} onclick={() => app.toggleEnglish(path).catch((e) => app.notify(errorMessage(e)))}>
            <Icon name="languages" />
          </button>
        {/if}
        {#if kind && app.runs.get(path)?.running}
          <button class="icon-button" aria-label="Stop" onclick={() => app.runs.stop(path)}>
            <Icon name="square" />
          </button>
        {:else if kind && app.runs.get(path)?.kind === "scene"}
          <button class="icon-button" aria-label="Close preview" onclick={() => app.runs.close(path)}>
            <Icon name="x" />
          </button>
        {:else if kind}
          <button class="icon-button" aria-label="Run file" onclick={() => app.runFile(path).catch((e) => app.notify(errorMessage(e)))}>
            <Icon name="play" />
          </button>
        {/if}
        {#if isNotebook(path) && notebookActions.value}{@const NotebookActions = notebookActions.value}<NotebookActions {app} {path} />{/if}
        {#if app.learning && (isLanguage(path) || isMarkdown(path)) && languageActions.value}
          {@const LanguageActions = languageActions.value}
          <LanguageActions {app} {path} reading={app.workspace.viewOf(activeTab) === "read" || app.workspace.splitOf(activeTab)} editing={app.workspace.viewOf(activeTab) !== "read"} />
        {/if}
        {#if isJupyter(path)}
          <button class="icon-button" aria-label="Open as notebook" onclick={() => app.importJupyter(path).catch((e) => app.notify(errorMessage(e)))}>
            <Icon name="notebook" />
          </button>
        {/if}
        {#if viewsOf(path).length > 1}<ViewSwitch {app} tab={activeTab} />{/if}
      </div>
    </header>
  {/if}
  <!-- A tab dragged over a pane splits off to the half it's over; that half shows. -->
  <div class="content" class:banded={activeTab && !isPdf(activeTab.path) && !showsWebsite(activeTab.path) && !isTerminal(activeTab.path)} data-pane-drop={pane.id}>
    {#if app.ui.splitDrop?.pane === pane.id}<div class="split-mark {app.ui.splitDrop.side}" aria-hidden="true" {@attach markDrop}></div>{/if}
    {#each keptTabs as { key, tab, shown } (key)}
      <div class="kept" hidden={!shown} inert={!shown}>
        {#if showsWebsite(tab.path)}
          {#if websiteView.value}{@const WebsiteView = websiteView.value}<WebsiteView {app} path={tab.path} focused={focused && shown} active={shown} />{/if}
        {:else}
          <NoteView {app} {tab} focused={focused && shown} active={shown} />
        {/if}
      </div>
    {/each}
    {#if activeTab && isKept(activeTab.path)}
      <!-- Shown above. -->
    {:else if activeTab && isTerminal(activeTab.path)}
      {#if terminalPanel.value}{@const TerminalPanel = terminalPanel.value}<TerminalPanel {app} />{/if}
    {:else if activeTab && isCopilotTab(activeTab.path)}
      <div class="copilot-tab">
        {#key activeTab.path}
          {#await Promise.all([copilotPanel.load(), app.loadCopilotFor(activeTab.path)]) then [CopilotPanel, panelCopilot]}
            <CopilotPanel {app} copilot={panelCopilot} inTab />
          {/await}
        {/key}
      </div>
    {:else if activeTab}
      <NoteView {app} tab={activeTab} {focused} />
    {:else}
      <div class="empty" aria-label="New tab">
        {#each actions as action (action.command)}
          <button data-hue={action.hue} onclick={() => app.runCommand(action.command)}>
            <span class="glyph"><Icon name={action.icon} /></span>
            <span>{action.label}</span>
            {#if action.shortcut}<span class="keys" aria-label={action.shortcut}>{#each labelKeys(action.shortcut) as key, j (j)}<kbd class="key">{key}</kbd>{/each}</span>{/if}
          </button>
        {/each}
      </div>
    {/if}
  </div>
</section>

{#if menu}
  {@const { id, path } = menu}
  <ContextMenu x={menu.x} y={menu.y} label="Tab" onclose={() => (menu = null)}>
    {#if id === null}
      <!-- The empty tab moves: beside, or to a window of its own. -->
      <button role="menuitem" tabindex="-1" onclick={() => fromMenu(async () => app.workspace.splitNewTab(pane.id, "right"))}>Split right</button>
      <button role="menuitem" tabindex="-1" onclick={() => fromMenu(async () => app.workspace.splitNewTab(pane.id, "left"))}>Split left</button>
      <button role="menuitem" tabindex="-1" onclick={() => fromMenu(() => app.newTabInNewWindow(pane.id))}>Open in new window</button>
      {#if app.canCloseNewTab(pane.id)}
        <div class="menu-sep" role="separator"></div>
        <button role="menuitem" tabindex="-1" onclick={() => fromMenu(closeNewTab)}>Close tab</button>
      {/if}
    {:else if isVirtualTab(path)}
      <button role="menuitem" tabindex="-1" onclick={() => fromMenu(async () => app.workspace.splitMove(id, pane.id, "right"))}>Split right</button>
      <button role="menuitem" tabindex="-1" onclick={() => fromMenu(async () => app.workspace.splitMove(id, pane.id, "left"))}>Split left</button>
      <div class="menu-sep" role="separator"></div>
      <button role="menuitem" tabindex="-1" onclick={() => fromMenu(() => app.closeTab(id))}>Close tab</button>
    {:else}
      <FileMenuItems {app} {path} pane={pane.id} run={fromMenu} rename={() => (renaming = id)} showInFiles />
      <div class="menu-sep" role="separator"></div>
      <button role="menuitem" tabindex="-1" onclick={() => fromMenu(() => app.closeTab(id))}>Close tab</button>
    {/if}
  </ContextMenu>
{/if}

<style>
  /* What doesn't fit is cut off at its edge rather than drawn over the
     copilot or the pane beside it, the same as against the left sidebar. */
  .pane {
    flex: 1 1 0;
    min-width: 0;
    overflow: clip;
    display: flex;
    flex-direction: column;
    margin-left: var(--desk-gap);
    contain: style;
  }
  .pane.first {
    margin-left: 0;
  }
  /* The title-bar strip with the tabs. Without the left sidebar, the first
     pane leaves room for the traffic lights. */
  .bar {
    height: var(--bar-height);
    flex-shrink: 0;
    display: flex;
    align-items: flex-end;
    gap: 4px;
    padding: 0 8px;
    background: var(--bg-sidebar);
  }
  :global(.shell:not(.left-open)) .first .bar {
    padding-left: var(--traffic-lights);
  }
  /* Centred on the tabs, which leave 6px of bar above them. */
  .bar > .icon-button {
    align-self: center;
    margin-top: 6px;
  }
  .history {
    display: flex;
    flex-shrink: 0;
    align-self: center;
    margin-top: 6px;
  }
  .history .icon-button:disabled {
    color: var(--fg-faint);
    opacity: 0.5;
    cursor: default;
    background: none;
  }
  .tabs {
    flex: 1;
    min-width: 0;
    height: 100%;
    display: flex;
    align-items: flex-end;
    overflow-x: auto;
    scrollbar-width: none;
  }
  /* Where a file dragged from the tree will open: on the edge two tabs share,
     raised over them, taking no room. */
  .drop-mark {
    position: relative;
    z-index: 3;
    flex: none;
    align-self: flex-end;
    width: 2px;
    height: calc(var(--bar-height) - 6px);
    margin: 0 -1px;
    border-radius: 1px;
    background: var(--accent);
  }
  /* Folder tabs: the active one is its file's colour, rounded at the top and
     running straight down into the card's header. The others lie flat on the
     desk. No outlines, no rules between. */
  .tab {
    position: relative;
    isolation: isolate;
    display: flex;
    align-items: center;
    flex: 0 1 calc(200px * var(--ui-scale));
    min-width: 5rem;
    height: calc(var(--bar-height) - 6px);
    padding: 0 6px 0 12px;
    border-radius: 10px 10px 0 0;
    color: var(--fg-muted);
  }
  .tab:not(.active):hover {
    color: var(--fg);
  }
  /* While a tab is dragged along the bar the others slide aside (and back,
     if it's let go where it was); the dragged one follows the pointer,
     raised above them. A drop lands without sliding (`settling`). */
  .tab:not(.lifted) {
    transition: transform var(--slide) cubic-bezier(0.2, 0, 0, 1);
  }
  .tabs.settling .tab {
    transition: none;
  }
  .tab.lifted {
    z-index: 2;
    transition: none;
    background: var(--bg);
    color: var(--fg);
    box-shadow: var(--shadow-float);
    border-radius: var(--radius-md);
  }
  .tab.dragged {
    opacity: 0.5;
  }
  /* The copy that follows the pointer over another pane's tab bar. */
  .tab-ghost {
    position: fixed;
    z-index: 50;
    pointer-events: none;
    padding: 5px 12px;
    border-radius: var(--radius-lg);
    background: var(--bg-raised);
    color: var(--fg);
    font: calc(var(--type-md) * var(--ui-scale)) var(--font-ui);
    white-space: nowrap;
    box-shadow: var(--shadow-float);
  }
  .tab {
    user-select: none;
    -webkit-user-select: none;
  }
  .tab.active {
    background: var(--bg);
    color: var(--fg);
    font-weight: 600;
  }
  .tab button {
    border: 0;
    background: none;
    cursor: pointer;
  }
  .title {
    flex: 1;
    min-width: 0;
    height: 100%;
    padding: 0;
    text-align: left;
    color: inherit;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  /* The file's type, as the file tree shows it. */
  .type {
    margin-right: 6px;
  }
  /* The mark after a tab's name, whichever it is. */
  .dirty,
  .copilot-dot {
    margin-left: 4px;
  }
  .dirty {
    color: var(--accent);
  }
  .dirty.failing {
    color: var(--danger);
  }
  .copilot-dot {
    font-size: 1.15em;
    line-height: 1;
  }
  .copilot-dot.working {
    color: var(--accent);
    animation: copilot-pulse 1.2s ease-in-out infinite;
  }
  .copilot-dot.unseen {
    color: var(--accent);
  }
  @keyframes copilot-pulse {
    0%, 100% { opacity: 0.3; }
    50% { opacity: 1; }
  }
  .title.gone {
    text-decoration: line-through;
    color: var(--fg-muted);
  }
  .close {
    display: flex;
    padding: 3px;
    border-radius: var(--radius-sm);
    color: var(--fg-muted);
    opacity: 0;
  }
  .tab.active .close,
  .tab:hover .close,
  .tab:focus-within .close,
  .close:focus-visible {
    opacity: 1;
  }
  .new {
    align-self: center;
    margin: 6px 0 0 2px;
  }
  .bar-drag {
    flex: 1 0 24px;
    min-width: 24px;
    align-self: stretch;
  }
  @media (prefers-reduced-motion: reduce) {
    .copilot-dot.working {
      animation: none;
    }
  }
  .view-header {
    position: relative;
    height: calc(38px * var(--ui-scale));
    flex-shrink: 0;
    display: flex;
    align-items: center;
    justify-content: flex-end;
    gap: 8px;
    container-type: inline-size;
    padding: 0 var(--gap);
    border-radius: var(--radius-card) var(--radius-card) 0 0;
  }
  .view-history,
  .view-actions {
    display: flex;
    flex-shrink: 0;
    align-items: center;
    gap: 4px;
  }
  /* Room for its two buttons before they load, so the name never moves. */
  .view-history {
    min-width: calc(2 * var(--icon-box) + 4px);
  }
  .view-actions {
    margin-left: auto;
  }
  /* The narrowest panes keep the file's name and what runs it; ⌘Z still undoes. */
  @container (max-width: 300px) {
    .view-history {
      display: none;
    }
  }
  .content {
    position: relative;
    flex: 1;
    min-height: 0;
    background: var(--bg);
    --corner: transparent var(--radius-card), var(--bg-sidebar) calc(var(--radius-card) + 0.5px);
  }
  /* The card's round corners, painted in the desk's colour over what the file
     draws: clipping would put every scroller behind a mask. The top two only
     where no header has them. */
  .content::after,
  .bar + .content::before {
    content: "";
    position: absolute;
    z-index: 6;
    left: 0;
    right: 0;
    height: var(--radius-card);
    pointer-events: none;
  }
  .content::after {
    bottom: 0;
    background:
      radial-gradient(circle at 100% 0, var(--corner)) left / var(--radius-card) 100% no-repeat,
      radial-gradient(circle at 0 0, var(--corner)) right / var(--radius-card) 100% no-repeat;
  }
  .bar + .content::before {
    top: 0;
    background:
      radial-gradient(circle at 100% 100%, var(--corner)) left / var(--radius-card) 100% no-repeat,
      radial-gradient(circle at 0 100%, var(--corner)) right / var(--radius-card) 100% no-repeat;
  }
  /* A file with no header or toolbar of its own: a slim band its tab runs into. */
  .bar + .content.banded {
    border-top: var(--radius-card) solid var(--hue-tint);
  }
  .bar + .content.banded::before {
    top: calc(-1 * var(--radius-card));
  }
  .copilot-tab {
    height: 100%;
    display: flex;
    flex-direction: column;
  }
  .kept:not([hidden]) {
    display: contents;
  }
  /* The half of a pane a dragged tab would split off to. */
  .split-mark {
    position: absolute;
    z-index: 20;
    top: 6px;
    bottom: 6px;
    width: calc(50% - 9px);
    border-radius: var(--radius-md);
    --fill: 12%;
    --edge: 45%;
    background: color-mix(in srgb, var(--accent) var(--fill), transparent);
    box-shadow: inset 0 0 0 2px color-mix(in srgb, var(--accent) var(--edge), transparent);
    pointer-events: none;
  }
  /* Behind a live website, which lets that much of it through (`markDrop`). */
  .content:has(:global([data-native-view])) .split-mark {
    background: var(--accent);
    box-shadow: none;
  }
  .split-mark.left { left: 6px; }
  .split-mark.right { right: 6px; }
  /* A grid, so every row is as wide as the widest. Rows match the sidebar's:
     no outline, a background only on hover. */
  .empty {
    container-type: inline-size;
    height: 100%;
    display: grid;
    justify-content: center;
    align-content: center;
    gap: 2px;
    padding-bottom: 10vh;
  }
  .empty button {
    display: flex;
    align-items: center;
    gap: var(--gap-lg);
    min-width: min(calc(24rem * var(--ui-scale)), 100cqw);
    max-width: 100cqw;
    height: calc(var(--row-lg) * var(--ui-scale));
    padding: 0 var(--row-pad-lg);
    border: 0;
    border-radius: var(--radius-lg);
    background: none;
    color: var(--fg);
    cursor: pointer;
  }
  .glyph {
    display: grid;
    place-items: center;
    width: calc(30px * var(--ui-scale));
    height: calc(30px * var(--ui-scale));
    border-radius: var(--radius-md);
    background: var(--hue-tint);
    color: var(--hue);
  }
  .empty button:hover {
    color: var(--accent);
  }
  .empty span:not(.keys, .glyph) {
    flex: 1;
    white-space: nowrap;
    margin-right: 40px;
    text-align: left;
  }
  /* A narrow pane keeps the names and drops their keys. */
  @container (max-width: 340px) {
    .empty .keys {
      display: none;
    }
    .empty span:not(.keys, .glyph) {
      min-width: 0;
      margin-right: 0;
      overflow: hidden;
      text-overflow: ellipsis;
    }
  }
</style>
