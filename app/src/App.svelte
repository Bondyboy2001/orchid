<script lang="ts">
  import { onMount, untrack, type Component } from "svelte";
  import { Orchid } from "./lib/app.svelte";
  import type { LeftTab } from "./lib/appCommands";
  import { languageServer } from "./lib/editor/lspLoader";
  import type { Backend } from "./lib/ipc";
  import { MAC } from "./lib/platform";
  import { accelerator, eventLabel } from "./lib/state/hotkeys.svelte";
  import FilesToolbar from "./lib/ui/FilesToolbar.svelte";
  import FileTree from "./lib/ui/FileTree.svelte";
  import { pdfNavFor } from "./lib/state/pdfNav.svelte";
  import PathList from "./lib/ui/PathList.svelte";
  import { hasOutline } from "./lib/appCommands";
  import { isPdf, isVirtualTab, showsWebsite } from "./lib/paths";
  import Icon from "./lib/ui/Icon.svelte";
  import Pane from "./lib/ui/Pane.svelte";
  import Sidebar, { type SidebarTab } from "./lib/ui/Sidebar.svelte";
  import PaneResizer from "./lib/ui/PaneResizer.svelte";
  import { FONT_KIND_LIST, FONT_KINDS, FONT_SIZES, fontStack, loadedFamily, type FontKind } from "./lib/fonts/fonts";
  import { loadBundledFont } from "./lib/fonts/bundledFonts";
  import { editorFor, giveFocusBack, measureEditors } from "./lib/editor/active";
  import { holdPdfs } from "./lib/state/pdfPanes";
  import { themeFor } from "./lib/themes";
  import Toast from "./lib/ui/Toast.svelte";
  import Tooltips from "./lib/ui/Tooltips.svelte";
  import VaultFooter from "./lib/ui/VaultFooter.svelte";
  import { trafficLights } from "./lib/trafficLights";
  import { clearStartupSnapshot, saveStartupSnapshot } from "./lib/startupSnapshot";
  import { lazyComponent } from "./lib/lazy.svelte";
  import { dialogBox, dimWindow } from "./lib/primitives/layers";
  import { startupTabs } from "./lib/startup";
  import { preloadViewer, viewerOf } from "./lib/views";
  import { otherWindow } from "./lib/window";

  const searchPanel = lazyComponent(() => import("./lib/ui/SearchPanel.svelte"));
  const annotationsPanel = lazyComponent(() => import("./lib/pdf/AnnotationsPanel.svelte"));
  const linkedPanel = lazyComponent(() => import("./lib/ui/LinkedPanel.svelte"));
  const outlinePanel = lazyComponent(() => import("./lib/ui/OutlinePanel.svelte"));
  const copilotWindow = lazyComponent(() => import("./lib/ui/copilot/CopilotWindow.svelte"));
  const modelPicker = lazyComponent(() => import("./lib/ui/copilot/ModelPicker.svelte"));
  const quickSwitcher = lazyComponent(() => import("./lib/ui/QuickSwitcher.svelte"));
  const commandPalette = lazyComponent(() => import("./lib/ui/CommandPalette.svelte"));
  const themePicker = lazyComponent(() => import("./lib/ui/ThemePicker.svelte"));
  const fontPicker = lazyComponent(() => import("./lib/ui/FontPicker.svelte"));
  const fontSizesPanel = lazyComponent(() => import("./lib/ui/FontSizes.svelte"));
  const settingsPanel = lazyComponent(() => import("./lib/ui/Settings.svelte"));
  const trashPanel = lazyComponent(() => import("./lib/ui/Trash.svelte"));
  const brokenLinksPanel = lazyComponent(() => import("./lib/ui/BrokenLinks.svelte"));

  let { backend }: { backend: Backend } = $props();
  const app = new Orchid(untrack(() => backend));

  const allLeftTabs: SidebarTab<LeftTab>[] = $derived([
    { id: "files", label: "Files", icon: "files" },
    { id: "search", label: "Search", icon: "search" },
    { id: "outline", label: "Outline", icon: "outline" },
    { id: "linked", label: "Linked from", icon: "link" },
    { id: "recent", label: "Recent", icon: "history" },
  ]);
  // On a PDF, Annotations take the place of Linked from: a sixth tab would
  // widen the sidebar.
  const onPdf = $derived(!!app.workspace.activePath && isPdf(app.workspace.activePath));
  const outlined = $derived(!!app.workspace.activePath && hasOutline(app.workspace.activePath));
  const pdfNav = $derived(onPdf ? pdfNavFor(app.workspace.activePath!) : null);
  const linked = $derived(!!app.workspace.activePath && !onPdf && !isVirtualTab(app.workspace.activePath) && !showsWebsite(app.workspace.activePath));
  const leftTabs = $derived([
    ...allLeftTabs.filter((t) => (t.id !== "outline" || outlined) && (t.id !== "linked" || linked)),
    ...(onPdf ? [{ id: "annotations", label: "Annotations", icon: "highlighter" } as const] : []),
  ]);
  const leftTab = $derived(leftTabs.some((t) => t.id === app.left.tab) ? app.left.tab : outlined ? "outline" : "files");
  const rightTabs: SidebarTab<"copilot">[] = $derived([{ id: "copilot", label: "Copilot", icon: "sparkles" }]);
  // Left sidebar, panes, right sidebar: closed sidebars take no column. The
  // left one slides on the GPU compositor (`transform: translateX`) so panes
  // and CodeMirror reflow once per toggle instead of on every animation frame.
  const SLIDE_MS = 180;
  let slideMode = $state<"opening" | "closing" | null>(null);
  let slideWidth = $state(0);
  let slideTimer = 0;
  let wasOpen: boolean | undefined;
  const place = app.copilotPlace;
  const leftCol = $derived(app.left.open && slideMode !== "opening" ? app.left.shownWidth : 0);
  const columns = $derived(
    [`${leftCol}px`, "minmax(0, 1fr)", place.docked ? `${place.sidebar.shownWidth}px` : ""].filter(Boolean).join(" "),
  );
  let CopilotPanelComponent = $state.raw<Component<{ app: Orchid }> | null>(null);
  let copilotPanelPromise: Promise<Component<{ app: Orchid }>> | null = null;
  function loadCopilotPanel(): Promise<Component<{ app: Orchid }>> {
    if (CopilotPanelComponent) return Promise.resolve(CopilotPanelComponent);
    copilotPanelPromise ??= import("./lib/ui/copilot/CopilotPanel.svelte").then((m) => (CopilotPanelComponent = m.default));
    return copilotPanelPromise;
  }
  function preloadCopilot(startAgent = false) {
    void loadCopilotPanel();
    void app.loadCopilot().then((c) => {
      if (!startAgent) return;
      c.wake();
      void c.startAhead();
    });
  }
  let rightBuilt = $state(false);
  $effect.pre(() => {
    if (place.docked) rightBuilt = true;
  });
  // The floating copilot too stays built once opened: closed, it's hidden, so it opens again at once.
  let floatBuilt = $state(false);
  $effect.pre(() => {
    if (place.mode === "float" && place.open) floatBuilt = true;
  });
  let linkPreviewBuilt = $state(false);
  $effect.pre(() => {
    if (app.ui.linkPreview) linkPreviewBuilt = true;
  });
  $effect.pre(() => {
    const open = app.left.open;
    if (wasOpen !== undefined && open !== wasOpen) {
      const reduced = typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
      clearTimeout(slideTimer);
      if (reduced) {
        slideMode = null;
      } else {
        slideWidth = app.left.shownWidth;
        slideMode = open ? "opening" : "closing";
        untrack(() => holdPdfs(SLIDE_MS + 40, open ? 0 : app.left.shownWidth));
        slideTimer = window.setTimeout(() => (slideMode = null), SLIDE_MS);
      }
    }
    wasOpen = open;
  });

  // Closing the overlays gives the keyboard back to where it was when the
  // first opened (one opened from another, as Note history from the
  // palette, keeps that place), or to the open note if that's gone; unless
  // something took it meanwhile (a note the overlay opened, say).
  let focusBefore: HTMLElement | null = null;
  let overlayWas = false;
  $effect.pre(() => {
    const open = app.ui.overlay !== null;
    if (open && !overlayWas) {
      const el = document.activeElement;
      focusBefore = el instanceof HTMLElement && el !== document.body ? el : null;
    } else if (!open && overlayWas) {
      const before = focusBefore;
      focusBefore = null;
      requestAnimationFrame(() => {
        if (document.activeElement && document.activeElement !== document.body) return;
        // Where the page was stays: a caret scrolled away isn't brought back.
        if (before?.isConnected && before.checkVisibility()) giveFocusBack(before);
        else if (app.workspace.activePath) editorFor(app.workspace.activePath)?.focus();
      });
    }
    overlayWas = open;
  });
  // A Finder drag's window points as the page's CSS pixels.
  const unzoom = (at: { x: number; y: number }) => ({ x: at.x / app.zoom, y: at.y / app.zoom });

  onMount(() => {
    const started = app.start();
    let snapTimer = 0;
    const saveSnap = () => {
      if (!otherWindow && app.vault.info && !app.vault.unavailable) saveStartupSnapshot();
    };
    let copilotWarm = 0;
    const warmCopilot = () => {
      if (!app.vault.info || !place.open) return;
      void Promise.all([loadCopilotPanel(), app.loadCopilot()]).then(([, c]) => {
        if (place.mode === "float") floatBuilt = true;
        else if (place.mode === "side") rightBuilt = true;
        const usedBefore = c.chats.length > 0 || Object.keys(c.settings.catalog).length > 0;
        if (usedBefore) {
          void c.startAhead();
        } else {
          void c.chatsLoaded().then(() => {
            if (c.chats.length > 0) void c.startAhead();
          });
        }
      }).catch(() => {});
    };
    let unmounted = false;
    const unlisten: Promise<() => void>[] = [
      app.listenForLinks(started),
      backend.onFullscreen((on) => { if (!unmounted) fullscreen = on; }),
      backend.onBackground((on) => {
        languageServer()?.restLean(on);
        if (on) app.restCopilots();
      }),
    ];
    const finishStartup = () => {
      if (unmounted) return;
      if (backend.finishStartup) {
        void backend.finishStartup().catch(() => {}).finally(() => {
          if (!unmounted) menuReady = true;
        });
      }
      backend.setWindowBg?.(themeFor(app.theme).bgRgb)?.catch(() => {});
    };
    void started.then(
      () => {
        // Hold the cached snapshot until every visible tab's text, viewer and
        // notebook outputs are ready (capped so slow disk/iCloud never stalls reveal).
        const waits: Promise<unknown>[] = [];
        for (const { path, viewer, text } of startupTabs(app.workspace.snapshot())) {
          if (!app.vault.has(path)) continue;
          if (text) waits.push(app.docs.get(path).load());
          if (viewer === "notebook") {
            waits.push(app.notebooks.ensureRestored(path));
            void import("./lib/editor/languages");
          }
          // Not pdf.js: it's too heavy to hold the window for.
          if (viewer && viewer !== "pdf") waits.push(preloadViewer(viewer));
        }
        const ready = waits.length > 0
          ? Promise.race([Promise.all(waits), new Promise<void>((r) => setTimeout(r, 500))])
          : Promise.resolve();
        void ready.then(() => {
          if (!unmounted) requestAnimationFrame(() => {
            if (unmounted) return;
            clearStartupSnapshot();
            performance.mark?.("orchid:snapshot-cleared");
            requestAnimationFrame(() => setTimeout(finishStartup, 250));
          });
        });
        if (!unmounted) {
          unlisten.push(
            app.listenForMenu(),
            app.listenForQuit(),
            app.listenForAgentTools(),
          );
          requestAnimationFrame(() => setTimeout(() => {
            if (unmounted) return;
            unlisten.push(
              backend.onFileDrop((paths, at) => void import("./lib/ui/drop").then(({ dropFiles }) => dropFiles(app, paths, unzoom(at)))),
              backend.onFileDragOver((at) => (app.ui.fileDrag = at && unzoom(at))),
            );
          }, 0));
        }
        snapTimer = window.setTimeout(() => {
          if (typeof requestIdleCallback === "function") {
            requestIdleCallback(() => { if (!unmounted) saveSnap(); }, { timeout: 2000 });
          } else {
            saveSnap();
          }
        }, 1500);
        copilotWarm = window.setTimeout(warmCopilot, 800);
      },
      () => {
        clearStartupSnapshot();
        finishStartup();
      },
    );
    // Saving on quit is handled by the shell's quit-requested round trip;
    // blur is just a convenient extra moment to save.
    const flush = () => void app.flush();
    window.addEventListener("blur", flush);
    window.addEventListener("pagehide", saveSnap);
    const needsEditor = () =>
      app.workspace.panes.some((p) => p.tabs.some((t) => ["editor", "notebook"].includes(viewerOf(t.path, t.mode) ?? "")));
    const preloadTasks = [
      () => import("./lib/wasm/textWasm").then((m) => m.preloadTextWasm()),
      () => import("./lib/ui/QuickSwitcher.svelte"),
      () => import("./lib/ui/CommandPalette.svelte"),
      () => import("./lib/ui/ThemePicker.svelte"),
      () => import("./lib/ui/SearchPanel.svelte"),
      () => { if (needsEditor()) return import("./lib/ui/OutlinePanel.svelte"); },
      () => { if (needsEditor()) return import("./lib/editor/findPanel"); },
      () => { if (needsEditor()) return import("@codemirror/search"); },
      () => { if (needsEditor()) return import("./lib/editor/codeCompletion"); },
    ];
    let preload = 0;
    const scheduleIdle = (fn: () => void, ms: number) => {
      preload = window.setTimeout(() => {
        if (unmounted) return;
        if (typeof requestIdleCallback === "function") {
          requestIdleCallback(() => { if (!unmounted) fn(); }, { timeout: 1000 });
        } else {
          fn();
        }
      }, ms);
    };
    const stepPreload = (i: number) => {
      if (unmounted || i >= preloadTasks.length) return;
      void preloadTasks[i]();
      if (i + 1 < preloadTasks.length) scheduleIdle(() => stepPreload(i + 1), 200);
    };
    scheduleIdle(() => stepPreload(0), 1500);
    return () => {
      unmounted = true;
      clearTimeout(snapTimer);
      clearTimeout(copilotWarm);
      clearTimeout(preload);
      for (const u of unlisten) void u.then((stop) => stop());
      window.removeEventListener("blur", flush);
      window.removeEventListener("pagehide", saveSnap);
    };
  });

  // A pending "focus this note's title" is for the note it names only.
  $effect(() => {
    const active = app.workspace.activePath;
    untrack(() => app.dropStaleTitleRequest(active));
  });

  // Whatever file shows (opened, its tab picked, back or forward) goes to
  // the top of Recent files; a tab that isn't a file (the link report) doesn't.
  $effect(() => {
    const active = app.workspace.activePath;
    untrack(() => {
      if (active && app.vault.has(active)) app.recentFiles.visit(active);
    });
  });

  // While a size is dragged (`sizing-font`), the slider measures once at the end.
  let measureTimer = 0;
  function scheduleMeasureEditors() {
    if (document.documentElement.classList.contains("sizing-font")) return;
    clearTimeout(measureTimer);
    measureTimer = window.setTimeout(() => measureEditors(), 80);
  }

  // The theme: File colours is app.css's `:root`, the others restyle it from
  // `html[data-theme]`. Line heights and paddings change with it.
  // Skip native NSWindow background IPC while previewing in the theme picker
  // so arrowing through themes never stalls on AppKit.
  let firstTheme = true;
  let lastWindowBgTheme: string | null = null;
  let lastMeasuredTheme: string | null = null;
  $effect.pre(() => {
    const theme = app.theme;
    const previewing = app.ui.overlay?.kind === "theme";
    document.documentElement.dataset.theme = theme;
    document.documentElement.toggleAttribute("data-dark", themeFor(theme).dark);
    if (firstTheme) {
      firstTheme = false;
      lastWindowBgTheme = theme;
      lastMeasuredTheme = theme;
      return;
    }
    if (!previewing && lastWindowBgTheme !== theme) {
      lastWindowBgTheme = theme;
      backend.setWindowBg?.(themeFor(theme).bgRgb)?.catch(() => {});
    }
    if (lastMeasuredTheme !== theme) {
      lastMeasuredTheme = theme;
      scheduleMeasureEditors();
    }
  });

  // With "Match system" on, the theme changes as macOS turns light or dark.
  onMount(() => {
    if (typeof matchMedia !== "function") return;
    const dark = matchMedia("(prefers-color-scheme: dark)");
    const changed = () => app.setSystemDark(dark.matches);
    changed();
    dark.addEventListener("change", changed);
    return () => dark.removeEventListener("change", changed);
  });

  // Only the fonts in use load their bundled faces.
  // Defer `--font-ui` updates while browsing the theme picker so the palette,
  // sidebar and tab bar stay steady until a theme is committed.
  const appliedFonts: Partial<Record<FontKind, string>> = {};
  const primedFamilies = new Set<string>();
  $effect.pre(() => {
    const previewingTheme = app.ui.overlay?.kind === "theme";
    for (const kind of FONT_KIND_LIST) {
      if (kind === "interface" && previewingTheme) continue;
      const id = app.fonts[kind];
      if (appliedFonts[kind] === id) continue;
      appliedFonts[kind] = id;
      const stack = fontStack(kind, id);
      document.documentElement.style.setProperty(FONT_KINDS[kind].cssVar, stack);
      const family = loadedFamily(stack);
      if (!family || primedFamilies.has(family)) continue;
      void loadBundledFont(id).then(() => {
        if (!primedFamilies.has(family)) {
          primedFamilies.add(family);
          void document.fonts?.load(`16px ${family}`).catch(() => {});
        }
      });
    }
  });

  // Their sizes; the editors' lines change height with the text's and the
  // code's, not the interface's. Defer `--ui-scale` during theme preview so
  // the command palette never jumps if themes have different interface sizes.
  let appliedUiScale = -1;
  $effect.pre(() => {
    if (app.ui.overlay?.kind === "theme") return;
    const scale = app.fontSizes.interface / FONT_SIZES.interface.default;
    if (appliedUiScale === scale) return;
    appliedUiScale = scale;
    document.documentElement.style.setProperty("--ui-scale", String(scale));
  });
  let firstSizes = true;
  let appliedFileSize = -1;
  let appliedCodeSize = -1;
  $effect.pre(() => {
    const file = app.fontSizes.file;
    const code = app.fontSizes.code;
    const root = document.documentElement.style;
    if (appliedFileSize !== file) {
      appliedFileSize = file;
      root.setProperty("--text-scale", String(file / FONT_SIZES.file.default));
      root.setProperty("--text-size", `${file}px`);
    }
    if (appliedCodeSize !== code) {
      appliedCodeSize = code;
      root.setProperty("--code-size", `${code}px`);
      root.setProperty("--code-scale", String(code / FONT_SIZES.code.default));
    }
    if (firstSizes) {
      firstSizes = false;
      return;
    }
    scheduleMeasureEditors();
  });

  // The traffic lights, centred in the title strip as zoom and the interface
  // size change its height, and the room the strip leaves them. Linux (and
  // macOS fullscreen, where macOS hides the buttons) keeps only its own padding.
  let fullscreen = $state(false);
  let lastTrafficLights = "";
  $effect(() => {
    if (!MAC || fullscreen) {
      lastTrafficLights = "";
      return document.documentElement.style.setProperty("--traffic-lights", "8px");
    }
    if (app.ui.overlay?.kind === "theme") return;
    const { x, y, room } = trafficLights(app.fontSizes.interface / FONT_SIZES.interface.default, app.zoom);
    const key = `${room}:${x}:${y}`;
    if (key === lastTrafficLights) return;
    lastTrafficLights = key;
    document.documentElement.style.setProperty("--traffic-lights", `${room}px`);
    void backend.setTrafficLights(x, y).catch(() => {});
  });

  // The window is named after its tab, as the Window menu and the Dock list it.
  let lastWindowTitle = "Orchid";
  $effect(() => {
    const path = app.workspace.activePath;
    const next = path ? app.tabName(path) : "Orchid";
    if (next === lastWindowTitle) return;
    lastWindowTitle = next;
    void backend.setWindowTitle(next).catch(() => {});
  });

  $effect(() => {
    app.workspace.snapshot();
    app.saveWorkspaceSoon();
  });
  $effect(() => {
    const flush = () => app.flushWorkspace();
    addEventListener("pagehide", flush);
    return () => removeEventListener("pagehide", flush);
  });

  $effect(() => {
    app.saveExpanded();
  });

  // In the app, the native menu owns its items' shortcuts (its accelerators
  // fire first); in a plain browser (dev, UI tests) this handles them, and
  // everywhere the commands the menu doesn't have.
  const shortcuts = $derived<Record<string, string>>({
    // ⌘+ is ⌘⇧= on most keyboards; the menu claims only ⌘=.
    ...(app.shortcut("zoom-in") === "⌘=" ? { "⇧⌘=": "zoom-in" } : {}),
    ...Object.fromEntries(app.shortcutCommands().flatMap((c) => (c.shortcut ? [[c.shortcut, c.id]] : []))),
  });

  // Shortcuts changed in Settings go to the menu; while one is being
  // pressed there, the menu has none, so the keys reach Settings.
  let menuReady = $state(untrack(() => !backend.finishStartup));
  let menuChanged = false;
  $effect(() => {
    if (!menuReady) return;
    const commands = app.shortcutCommands();
    const recording = app.hotkeys.recording;
    if (!menuChanged && !recording && !Object.keys(app.hotkeys.changed).length) return;
    menuChanged = true;
    const accelerators = Object.fromEntries(commands.map((c) => [c.id, recording || !c.shortcut ? "" : accelerator(c.shortcut)]));
    void backend.setShortcuts(accelerators).catch(() => {});
  });

  // The menu greys out what can't act on the tab showing and ticks its view
  // and the open panels. One menu bar serves every window: the focused one
  // sets it, again as it takes focus.
  let focused = $state(document.hasFocus());
  let menuSent = "";
  $effect(() => {
    const onFocus = () => {
      focused = true;
      void app.catchUp();
    };
    const onBlur = () => (focused = false);
    window.addEventListener("focus", onFocus);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("focus", onFocus);
      window.removeEventListener("blur", onBlur);
    };
  });
  $effect(() => {
    if (!menuReady || !focused || !app.vault.info) return void (menuSent = "");
    const states = app.menuState();
    const sent = JSON.stringify(states);
    if (sent === menuSent) return;
    menuSent = sent;
    void backend.setMenuState(states).catch(() => {});
  });

  function onKey(e: KeyboardEvent) {
    // Not keys something else already handled (the editor's ⌘F / ⌘G, say).
    if (e.defaultPrevented) return;
    const label = eventLabel(e);
    if (label?.endsWith("Space")) return;
    const command = label && shortcuts[label];
    if (!command) return;
    e.preventDefault();
    void app.runCommand(command);
  }

  // A shortcut with Space (⌃Space: the copilot) is Orchid's before the
  // editor's (CodeMirror's Ctrl-Space starts completion); so is one with an
  // arrow (⌥⇧⌘↓: the PDF beside; ⌥⌘↓ stays the editor's add-cursor), which the editor would take as caret moves.
  function onSpaceKey(e: KeyboardEvent) {
    const label = eventLabel(e);
    const command = label && /(Space|[↑↓])$/.test(label) && shortcuts[label];
    if (!command) return;
    e.preventDefault();
    e.stopPropagation();
    void app.runCommand(command);
  }

  // A mouse's back and forward buttons.
  function onMouseUp(e: MouseEvent) {
    if (e.button !== 3 && e.button !== 4) return;
    e.preventDefault();
    void app.runCommand(e.button === 3 ? "go-back" : "go-forward");
  }
</script>

<svelte:window bind:innerWidth={app.viewport} onkeydown={onKey} onkeydowncapture={onSpaceKey} onmouseup={onMouseUp} />

{#if app.vaultChecked && app.vault.info}
  <div
    class="shell"
    class:left-open={app.left.open}
    class:slide-opening={slideMode === "opening"}
    class:slide-closing={slideMode === "closing"}
    style:--slide-w="{slideWidth}px"
    style:--sidebar-slide="{SLIDE_MS}ms"
    style:grid-template-columns={columns}
    inert={app.vault.unavailable || (app.ui.overlay !== null && app.ui.overlay.kind !== "font-sizes") || app.ui.viewImage !== null || app.ui.confirm !== null}
  >
    <Sidebar sidebar={app.left} label="Sidebar" tabs={leftTabs} selected={leftTab}>
      {#if leftTab === "files"}
        <FilesToolbar {app} />
        <FileTree {app} />
      {:else if leftTab === "search"}
        {#if searchPanel.value}{@const SearchPanel = searchPanel.value}<SearchPanel {app} />{/if}
      {:else if leftTab === "annotations"}
        {#if annotationsPanel.value}{@const AnnotationsPanel = annotationsPanel.value}<AnnotationsPanel nav={pdfNav} />{/if}
      {:else if leftTab === "recent"}
        <PathList {app} paths={app.recentPaths()} label="Recent files" />
      {:else if leftTab === "linked"}
        {#if linkedPanel.value}{@const LinkedPanel = linkedPanel.value}<LinkedPanel {app} />{/if}
      {:else}
        {#if outlinePanel.value}{@const OutlinePanel = outlinePanel.value}<OutlinePanel {app} />{/if}
      {/if}
      {#snippet footer()}<VaultFooter {app} />{/snippet}
    </Sidebar>
    <main class="panes" class:orbed={!place.open}>
      {#each app.workspace.panes as pane, i (pane.id)}
        {#if i > 0}<PaneResizer {app} left={app.workspace.panes[i - 1].id} right={pane.id} />{/if}
        <Pane {app} {pane} first={i === 0} />
      {/each}
    </main>
    {#snippet chatModel()}
      {#if app.copilot && modelPicker.value}{@const ModelPicker = modelPicker.value}<ModelPicker copilot={app.copilot} />{/if}
    {/snippet}
    {#snippet chatActions()}
        <button
          class="icon-button" class:pressed={app.copilot?.showHistory ?? false} aria-label="Chat history" aria-pressed={app.copilot?.showHistory ?? false}
          onclick={() => void app.loadCopilot().then((c) => (c.showHistory = !c.showHistory))}
        ><Icon name="history" /></button>
      <button class="icon-button" aria-label="New chat" onclick={() => { place.preview.close(); void app.loadCopilot().then((c) => c.newChat()); }}><Icon name="message-plus" /></button>
      {#if place.mode === "float"}
        <button class="icon-button" aria-label="Open as tab" onclick={() => app.moveCopilot("tab")}><Icon name="maximize" /></button>
        <button class="icon-button" aria-label="Dock in sidebar" onclick={() => app.moveCopilot("side")}><Icon name="panel-right" /></button>
        <button class="icon-button" aria-label="Close copilot" onclick={() => app.toggleCopilot()}><Icon name="x" /></button>
      {:else}
        <button class="icon-button" aria-label="Open as tab" onclick={() => app.moveCopilot("tab")}><Icon name="maximize" /></button>
        <button class="icon-button" aria-label="Float copilot" onclick={() => app.moveCopilot("float")}><Icon name="pop-out" /></button>
      {/if}
    {/snippet}
    {#snippet chatPanel()}
      {#if CopilotPanelComponent && app.copilot}
        <CopilotPanelComponent {app} />
      {:else}
        {#await Promise.all([loadCopilotPanel(), app.loadCopilot()]) then [Panel]}<Panel {app} />{/await}
      {/if}
    {/snippet}
    {#if place.mode === "side" && (place.open || rightBuilt)}
      <Sidebar sidebar={place.sidebar} label="Right sidebar" hue="copilot" tabs={rightTabs} start={chatModel} actions={chatActions}>
        {@render chatPanel()}
      </Sidebar>
    {:else if place.mode === "float" && (place.open || floatBuilt)}
      {#if copilotWindow.value}{@const CopilotWindow = copilotWindow.value}
        <CopilotWindow win={place.window} shown={place.open} left={leftCol} start={chatModel} actions={chatActions}>
          {@render chatPanel()}
        </CopilotWindow>
      {/if}
    {/if}
    <!-- The copilot's button, floating in the window's bottom-right corner over any file; gone while the copilot shows. -->
    {#if !place.open}
      <button
        class="copilot-orb"
        data-hue="copilot"
        class:unseen={app.copilot?.unseen ?? false}
        class:working={(app.copilot?.working ?? false) && !(app.copilot?.unseen ?? false)}
        aria-label={app.copilot?.unseen ? "Show copilot: new reply" : "Show copilot"}
        onpointerenter={() => preloadCopilot(true)}
        onfocus={() => preloadCopilot(true)}
        onclick={() => app.toggleCopilot()}><Icon name="sparkles" /></button>
    {/if}
  </div>
  <!-- The window dimmed while a dialog's code loads, so going from the palette to it doesn't brighten between the two. -->
  {#snippet dim()}<div class="modal-backdrop" role="presentation" {@attach dimWindow}></div>{/snippet}
  <!-- A keyed each, not an {#if}: each opening starts the dialog afresh, and one closing keeps what it was about till it's gone. -->
  {#each app.ui.overlay ? [app.ui.overlay] : [] as overlay (overlay)}
    {#if overlay.kind === "switcher"}
      {#if quickSwitcher.value}{@const QuickSwitcher = quickSwitcher.value}<QuickSwitcher {app} query={overlay.query} />{:else}{@render dim()}{/if}
    {:else if overlay.kind === "palette"}
      {#if commandPalette.value}{@const CommandPalette = commandPalette.value}<CommandPalette {app} />{:else}{@render dim()}{/if}
    {:else if overlay.kind === "theme"}
      {#if themePicker.value}{@const ThemePicker = themePicker.value}<ThemePicker {app} />{:else}{@render dim()}{/if}
    {:else if overlay.kind === "interface-font" || overlay.kind === "file-font" || overlay.kind === "code-font"}
      {@const kind = overlay.kind === "interface-font" ? "interface" : overlay.kind === "file-font" ? "file" : "code"}
      {#if fontPicker.value}{@const FontPicker = fontPicker.value}<FontPicker {app} {kind} />{:else}{@render dim()}{/if}
    {:else if overlay.kind === "font-sizes"}
      {#if fontSizesPanel.value}{@const FontSizes = fontSizesPanel.value}<FontSizes {app} />{/if}
    {:else if overlay.kind === "new-source"}
      {#await import("./lib/ui/SourceKindPicker.svelte")}{@render dim()}{:then { default: SourceKindPicker }}<SourceKindPicker {app} folder={overlay.folder} />{/await}
    {:else if overlay.kind === "open-web-viewer"}
      {#await import("./lib/website/WebsiteUrlDialog.svelte")}{@render dim()}{:then { default: WebsiteUrlDialog }}<WebsiteUrlDialog {app} />{/await}
    {:else if overlay.kind === "new-language"}
      {#await import("./lib/language/NewLanguagePicker.svelte")}{@render dim()}{:then { default: NewLanguagePicker }}<NewLanguagePicker {app} folder={overlay.folder} />{/await}
    {:else if overlay.kind === "new-web-link"}
      {#await import("./lib/website/WebsiteUrlDialog.svelte")}{@render dim()}{:then { default: WebsiteUrlDialog }}<WebsiteUrlDialog {app} saveIn={overlay.folder} />{/await}
    {:else if overlay.kind === "folder-environment"}
      {#await import("./lib/ui/FolderEnvironmentDialog.svelte")}{@render dim()}{:then { default: FolderEnvironmentDialog }}<FolderEnvironmentDialog {app} folder={overlay.folder} />{/await}
    {:else if overlay.kind === "notebook-language"}
      {#await import("./lib/ui/NotebookLanguagePicker.svelte")}{@render dim()}{:then { default: NotebookLanguagePicker }}<NotebookLanguagePicker {app} target={overlay} />{/await}
    {:else if overlay.kind === "settings"}
      {#if settingsPanel.value}{@const Settings = settingsPanel.value}<Settings {app} />{:else}{@render dim()}{/if}
    {:else if overlay.kind === "icons"}
      {#await import("./lib/ui/IconPicker.svelte")}{@render dim()}{:then { default: IconPicker }}<IconPicker {app} path={overlay.path} />{/await}
    {:else if overlay.kind === "history"}
      {#await import("./lib/ui/NoteHistory.svelte")}{@render dim()}{:then { default: NoteHistory }}<NoteHistory {app} path={overlay.path} />{/await}
    {:else if overlay.kind === "trash"}
      {#if trashPanel.value}{@const Trash = trashPanel.value}<Trash {app} />{:else}{@render dim()}{/if}
    {:else if overlay.kind === "textbook-review"}
      {#await import("./lib/ui/TextbookReview.svelte")}{@render dim()}{:then { default: TextbookReview }}<TextbookReview {app} />{/await}
    {:else if overlay.kind === "broken-links"}
      {#if brokenLinksPanel.value}{@const BrokenLinks = brokenLinksPanel.value}<BrokenLinks {app} links={overlay.links} />{:else}{@render dim()}{/if}
    {/if}
  {/each}
  {#if app.vault.unavailable}
    <div class="unavailable" role="alertdialog" aria-modal="true" aria-label="Vault unavailable" aria-describedby="unavailable-desc" {@attach dialogBox}>
      <h2 id="unavailable-title">Can't find “{app.vault.info.name}”</h2>
      <p id="unavailable-desc">The folder at {app.vault.info.root} is missing — perhaps a drive was unplugged or iCloud removed it. Orchid will carry on as soon as it's back.</p>
      <button class="button primary" onclick={() => app.closeVault()} {@attach (el: HTMLButtonElement) => el.focus()}>Open another vault</button>
    </div>
  {/if}
{:else if app.vaultChecked}
  {#await import("./lib/ui/VaultPicker.svelte") then { default: VaultPicker }}<VaultPicker {app} />{/await}
{/if}
<!-- Outside the vault view: errors happen with no vault open too (a failed open). -->
<Toast {app} />
<Tooltips />
{#if app.ui.linkPreview || linkPreviewBuilt}
  {#await import("./lib/ui/LinkPreview.svelte") then { default: LinkPreview }}<LinkPreview {app} />{/await}
{/if}
{#if app.languages?.card}
  {@const languages = app.languages}
  {@const card = app.languages.card}
  {#await import("./lib/language/WordCard.svelte") then { default: WordCard }}<WordCard {languages} {card} />{/await}
{/if}
{#if app.ui.viewImage}
  {@const viewImage = app.ui.viewImage}
  {#await import("./lib/ui/ImageViewer.svelte") then { default: ImageViewer }}<ImageViewer {app} path={viewImage} />{/await}
{/if}
{#if app.ui.confirm}
  {@const question = app.ui.confirm}
  {#await import("./lib/ui/ConfirmDialog.svelte") then { default: ConfirmDialog }}<ConfirmDialog {app} {question} />{/await}
{/if}

<style>
  /* What sits in the last pane's bottom-right corner keeps clear of the copilot's button. */
  .orbed > :global(.pane:last-child) {
    --orb-room: calc(40px * var(--ui-scale) + 12px);
  }
  .copilot-orb {
    position: fixed;
    right: 16px;
    bottom: 16px;
    z-index: 19;
    width: calc(40px * var(--ui-scale));
    height: calc(40px * var(--ui-scale));
    display: grid;
    place-items: center;
    padding: 0;
    border: 0;
    border-radius: 50%;
    background: var(--hue);
    color: var(--on-accent);
    box-shadow: var(--shadow-float);
    cursor: pointer;
    transition: transform 140ms cubic-bezier(0.23, 1, 0.32, 1);
  }
  .copilot-orb:hover {
    transform: scale(1.06);
  }
  .copilot-orb:active {
    transform: scale(0.96);
  }
  /* Working with the copilot hidden: an accent arc runs round the button. */
  .copilot-orb.working::before {
    content: "";
    position: absolute;
    inset: -3px;
    border-radius: 50%;
    border: 2px solid transparent;
    border-top-color: var(--accent);
    border-right-color: var(--accent);
    animation: orb-spin 900ms linear infinite;
  }
  /* A reply came while the copilot was hidden: a wiggle, then a halo till opened. */
  .copilot-orb.unseen {
    animation: orb-wiggle 700ms cubic-bezier(0.36, 0.07, 0.19, 0.97) 2;
  }
  /* The halo: a disc behind the icon that grows and fades. Scale and
     opacity only, so the compositor runs it: a box-shadow repainted every
     frame for as long as the reply sat unread. */
  .copilot-orb.unseen::after {
    content: "";
    position: absolute;
    inset: -1px;
    z-index: -1;
    border-radius: 50%;
    background: color-mix(in srgb, var(--accent) 55%, transparent);
    opacity: 0;
    animation: orb-halo 1.8s ease-out 1.4s infinite;
  }
  @keyframes orb-spin {
    to {
      transform: rotate(360deg);
    }
  }
  @keyframes orb-wiggle {
    0%, 100% { transform: rotate(0) scale(1); }
    15% { transform: rotate(-14deg) scale(1.12); }
    30% { transform: rotate(12deg) scale(1.12); }
    45% { transform: rotate(-9deg) scale(1.08); }
    60% { transform: rotate(6deg) scale(1.04); }
    75% { transform: rotate(-3deg); }
  }
  @keyframes orb-halo {
    0% { transform: scale(1); opacity: 1; }
    70%, 100% { transform: scale(1.7); opacity: 0; }
  }
  @media (prefers-reduced-motion: reduce) {
    .copilot-orb {
      transition: none;
    }
    .copilot-orb.unseen,
    .copilot-orb.unseen::after {
      animation: none;
    }
  }
  .shell {
    position: relative;
    height: 100%;
    display: grid;
    grid-template-rows: 1fr;
    overflow: hidden;
  }
  .shell.slide-opening :global(.sidebar.left),
  .shell.slide-closing :global(.sidebar.left) {
    position: absolute;
    top: 0;
    bottom: 0;
    left: 0;
    width: var(--slide-w);
    z-index: 25;
    visibility: visible;
    transition: none;
    will-change: transform;
  }
  .shell.slide-opening :global(.sidebar.left) {
    animation: sidebar-in var(--sidebar-slide) cubic-bezier(0.2, 0, 0, 1) forwards;
  }
  .shell.slide-closing :global(.sidebar.left) {
    animation: sidebar-out var(--sidebar-slide) cubic-bezier(0.2, 0, 0, 1) forwards;
  }
  @keyframes sidebar-in {
    from { transform: translateX(-100%); }
    to { transform: translateX(0); }
  }
  @keyframes sidebar-out {
    from { transform: translateX(0); }
    to { transform: translateX(-100%); }
  }
  .shell :global(.sidebar .tree) {
    flex: 1;
    min-height: 0;
  }
  .panes {
    /* Its own column by name: as the sidebar slides it is out of the grid,
       and the panes would take its column, 0 px wide. */
    grid-column: 2;
    grid-row: 1;
    display: flex;
    min-width: 0;
    min-height: 0;
    padding: 0 var(--desk-gap) var(--desk-gap) 0;
    background: var(--bg-sidebar);
  }
  /* Till it has slid open too: the panes move over once, at the end. */
  .shell:not(.left-open) > .panes,
  .shell.slide-opening > .panes {
    padding-left: var(--desk-gap);
  }
  .unavailable {
    position: fixed;
    inset: 0;
    z-index: 30;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 0.5rem;
    padding: 2rem;
    text-align: center;
    background: color-mix(in srgb, var(--bg) 92%, transparent);
  }
  .unavailable p {
    max-width: 32rem;
    color: var(--fg-muted);
  }
</style>
