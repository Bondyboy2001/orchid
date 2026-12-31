<script lang="ts">
  // Obsidian-style virtual Web Viewer tab with built-in Orchid Clipper.
  // Hosts a real native child webview (`live_webviews.rs`) pinned to `.stage`,
  // so SSE, video streaming, WebSockets, cookies, and `X-Frame-Options` sites
  // all work natively with zero proxying and zero `.website` files created.
  // A website link file (`.url`) shows here too, starting at the address it holds.
  import { untrack } from "svelte";
  import type { Orchid } from "../app.svelte";
  import { detailOf, type LiveWebAsk, type LiveWebFind, type LiveWebFound, type LiveWebState, type WebBounds, type WebHole } from "../ipc/backend";
  import { displayName, isWebLink, siteName } from "../paths";
  import { errorMessage } from "../primitives/errorMessage";
  import ContextMenu from "../primitives/ContextMenu.svelte";
  import { dimming, holesIn, layerOpen, notifyLayers, onLayersChange, showNativeView } from "../primitives/layers";
  import { CLIPBOARD_FAILED, runMenuItem } from "../primitives/menu";
  import FindBar from "../pdf/FindBar.svelte";
  import Icon from "../ui/Icon.svelte";
  import { addressOrSearch, connectAhead } from "./link";
  import { trackWebsite } from "./sites";

  let { app, path: pathNow, focused, active = true }: { app: Orchid; path: string; focused: boolean; active?: boolean } = $props();
  // A switch of tabs gives the same path again, which mustn't open the site again.
  const path = $derived(pathNow);

  let error = $state<string | null>(null);
  let stageEl = $state<HTMLDivElement | null>(null);
  let liveId = $state<string | null>(null);
  let targetUrl = $state<string | null>(null);
  /** Why the page asked for couldn't be loaded. The one before it, if any, is
   *  still in the webview, hidden. */
  let failed = $state<string | null>(null);
  /** The address of the page in the webview. */
  let pageUrl = $state<string | null>(null);
  let homeUrl = $state<string | null>(null);
  let shown = $state<string | null>(null);
  let canBack = $state(false);
  let canForward = $state(false);
  let loading = $state(false);
  let urlDraft = $state("");
  let urlFocused = $state(false);
  let urlInput = $state<HTMLInputElement | null>(null);
  let moreMenu = $state<{ x: number; y: number } | null>(null);
  let finding = $state(false);
  let query = $state("");
  let matchCase = $state(false);
  let wholeWord = $state(false);
  let regexp = $state(false);
  let found = $state<LiveWebFound | null>(null);
  let findBar = $state<ReturnType<typeof FindBar> | null>(null);
  let clipping = $state(false);
  let layersTick = $state(0);

  $effect(() => onLayersChange(() => (layersTick += 1)));

  /** Where the site goes: its stage. */
  function readStageBounds() {
    if (!stageEl) return null;
    const r = stageEl.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) return null;
    const z = app.zoom || 1;
    return {
      x: Math.round(r.left * z),
      y: Math.round(r.top * z),
      width: Math.max(1, Math.round((r.right - r.left) * z)),
      height: Math.max(1, Math.round((r.bottom - r.top) * z)),
    };
  }

  /** Where Orchid's page shows through a site at `at`, from its corner. */
  function readHoles(at: WebBounds): WebHole[] {
    if (!stageEl) return [];
    const z = app.zoom || 1;
    return holesIn(stageEl.getBoundingClientRect()).map((h) => {
      // Half a pixel more all round, for the hairline about the copilot.
      const more = h.shows ? 0 : 0.5;
      return {
        x: (h.left - more) * z - at.x,
        y: (h.top - more) * z - at.y,
        width: (h.right - h.left + 2 * more) * z,
        height: (h.bottom - h.top + 2 * more) * z,
        radius: h.radius ? (h.radius + more) * z : 0,
        shows: h.shows,
      };
    });
  }

  /** A menu or a dialog shows through the site, whose clicks and keys are Orchid's until it shuts. */
  const underLayer = $derived.by(() => {
    void layersTick;
    return layerOpen();
  });
  /** A dialog's dimming, which the site must take on itself: it's let through
   *  that much, onto its stage in the dimming's colour. */
  const dim = $derived.by(() => {
    void layersTick;
    return dimming();
  });
  const liveHidden = $derived(!active || failed !== null);

  // What keeps clear of the site (a message, a tooltip) asks where it is.
  $effect(() => {
    if (liveId && !liveHidden && stageEl) return showNativeView(stageEl);
  });

  function start(url: string | null) {
    homeUrl = url;
    shown = url;
    targetUrl = url;
  }

  const web = $derived(app.backend.liveWeb);

  // Initialize URL from the virtual tab record, or the link file, whenever
  // `path` changes.
  $effect(() => {
    const at = path;
    const link = isWebLink(at);
    const initial = link ? null : untrack(() => app.webTab(at)?.url || null);
    error = null;
    failed = null;
    pageUrl = null;
    canBack = false;
    canForward = false;
    loading = link;
    start(initial);
    if (initial) return;
    web?.warm();
    if (!link) {
      queueMicrotask(() => urlInput?.focus());
      return;
    }
    let gone = false;
    app.webLinkUrl(at).then(
      (url) => {
        if (gone || targetUrl) return;
        loading = false;
        if (url) start(url);
        else error = `“${displayName(at)}” has no web address in it`;
      },
      (e) => {
        if (gone || targetUrl) return;
        loading = false;
        error = errorMessage(e);
      },
    );
    return () => {
      gone = true;
    };
  });

  // Listen for URL, title, and back/forward updates from the native child
  // webview. Attached before it opens: a fast site can finish loading before
  // its id is back, so updates that arrive until then are kept.
  let early: LiveWebState[] = [];
  let earlyAsks: LiveWebAsk[] = [];
  /** A site is opening: its id isn't back yet. */
  let opening = false;
  let listening: Promise<unknown> = Promise.resolve();
  function applyState(at: string, s: LiveWebState) {
    const patch: { url?: string; title?: string } = {};
    if (s.url) {
      shown = s.url;
      patch.url = s.url;
    }
    if (s.title && s.title.trim()) {
      patch.title = s.title.trim();
    }
    if (patch.url !== undefined || patch.title !== undefined) {
      app.updateWebTab(at, patch);
    }
    if (s.error !== null) failed = s.error;
    else {
      if (s.loading === true) failed = null;
      if (s.url) pageUrl = s.url;
    }
    // Back from a page that couldn't be loaded is the one still there.
    canBack = s.canBack || (failed !== null && pageUrl !== null);
    canForward = s.canForward;
    if (s.loading !== null) loading = s.loading;
  }
  $effect(() => {
    const at = path;
    if (!web) return;
    let gone = false;
    const attached = web.onState((s) => {
      if (gone) return;
      if (opening) early.push(s);
      else if (s.id === liveId) applyState(at, s);
    });
    listening = attached.catch(() => {});
    return () => {
      gone = true;
      void attached.then((unlisten) => unlisten(), () => {});
    };
  });

  // What a page asks with `alert` or `confirm`, and the files it saves.
  let asking = false;
  let answeredAt = 0;
  let inARow = 0;
  async function ask(a: LiveWebAsk) {
    // A page that asks again as soon as it's answered would hold Orchid.
    inARow = performance.now() - answeredAt < 500 ? inARow + 1 : 0;
    let ok = false;
    if (inARow < 3) {
      asking = true;
      ok = await app.confirm({ title: siteName(a.url) || "Website", message: a.text, okLabel: "OK", notice: !a.choice, restores: true });
      asking = false;
    }
    answeredAt = performance.now();
    web?.answer(a.question, ok);
  }
  $effect(() => {
    if (!web) return;
    const attached = [
      web.onAsk((a) => {
        if (opening) earlyAsks.push(a);
        else if (a.id === liveId) void ask(a);
      }),
      web.onSaved((s) => {
        if (s.id === liveId) app.notify(s.ok ? `Saved ${s.name} to Downloads` : `Couldn't download ${s.name}`);
      }),
    ];
    return () => {
      if (asking) app.answerConfirm(false);
      for (const a of attached) void a.then((unlisten) => unlisten(), () => {});
    };
  });

  // Mount & destroy the native child webview while `targetUrl` is set.
  $effect(() => {
    const url = targetUrl;
    const el = stageEl;
    if (!url || !el || !web) return;
    const bounds = untrack(() => readStageBounds()) ?? { x: 0, y: 80, width: 800, height: 600 };
    const startVisible = untrack(() => !liveHidden);
    const startZoom = untrack(() => app.zoom);
    const currentPath = untrack(() => path);
    let gone = false;
    let createdId: string | null = null;
    loading = true;
    early = [];
    earlyAsks = [];
    opening = true;
    const open = async () => {
      await listening;
      return gone ? null : web.open(url, bounds, startVisible, { path: currentPath, zoom: startZoom });
    };
    open().then(
      (id) => {
        if (id === null) return;
        if (gone) {
          web.close(id);
          return;
        }
        createdId = id;
        liveId = id;
        opening = false;
        lastBounds = bounds;
        lastHoles = "[]";
        lastUnderLayer = false;
        lastShows = 1;
        for (const s of early) if (s.id === id) applyState(currentPath, s);
        for (const a of earlyAsks) if (a.id === id) void ask(a);
        early = [];
        earlyAsks = [];
        syncLiveBounds();
        web?.visible(id, !liveHidden);
      },
      (e) => {
        if (gone) return;
        opening = false;
        error = errorMessage(e);
      },
    );
    return () => {
      gone = true;
      opening = false;
      liveId = null;
      lastBounds = null;
      if (createdId) web.close(createdId);
    };
  });

  let lastBounds: WebBounds | null = null;
  let lastHoles = "[]";
  let lastUnderLayer = false;
  let lastShows = 1;

  function syncLiveBounds() {
    if (!liveId) return;
    const b = readStageBounds();
    if (!b) return;
    const holes = readHoles(b);
    const shows = dim?.shows ?? 1;
    const holesNow = JSON.stringify(holes);
    if (
      holesNow === lastHoles &&
      lastUnderLayer === underLayer &&
      lastShows === shows &&
      lastBounds &&
      lastBounds.x === b.x &&
      lastBounds.y === b.y &&
      lastBounds.width === b.width &&
      lastBounds.height === b.height
    ) {
      return;
    }
    lastBounds = b;
    lastHoles = holesNow;
    lastUnderLayer = underLayer;
    lastShows = shows;
    web?.bounds(liveId, b, holes, underLayer, shows);
    notifyLayers();
  }

  $effect(() => {
    const el = stageEl;
    if (!liveId || !el) return;
    // Whatever moves the stage (a sidebar, a pane, the zoom, the find bar) resizes it too.
    let raf = 0;
    const schedule = () => {
      if (raf) return;
      raf = requestAnimationFrame(() => {
        raf = 0;
        // What shows through the stage may differ now.
        layersTick += 1;
      });
    };
    schedule();
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(schedule) : null;
    ro?.observe(el);
    ro?.observe(document.documentElement);
    window.addEventListener("resize", schedule);
    return () => {
      if (raf) cancelAnimationFrame(raf);
      ro?.disconnect();
      window.removeEventListener("resize", schedule);
    };
  });

  $effect(() => {
    void layersTick;
    if (liveId) untrack(syncLiveBounds);
  });

  // Keep zoom synced with Orchid's page zoom.
  $effect(() => {
    const id = liveId;
    const z = app.zoom;
    if (!id) return;
    web?.zoom(id, z);
  });

  $effect(() => {
    if (!liveId) return;
    if (!liveHidden) untrack(syncLiveBounds);
    web?.visible(liveId, !liveHidden);
  });

  $effect(() => {
    if (!urlFocused) urlDraft = shown ?? "";
  });

  $effect(() => {
    if (focused && !finding && !urlFocused && liveId && !liveHidden && !untrack(() => underLayer)) {
      web?.focus(liveId);
    }
  });

  // The menu or dialog took the keyboard from the site, which gets it back
  // unless what was picked put it somewhere (a rename box, the copilot). Once
  // App has given focus back to what had it in Orchid's page.
  $effect.pre(() => {
    if (!underLayer) return;
    const was = document.activeElement;
    // A dialog may have focused its own box by now: what had it before App
    // gives it back to, so that's looked at once it's shut.
    const siteHad = !document.hasFocus() || !was || was === document.body || !!was.closest(".modal, .image-viewer, .link-preview, .diagram-viewer, .unavailable");
    return () => {
      if (!siteHad) return;
      requestAnimationFrame(() => setTimeout(() => {
        const now = document.activeElement;
        if ((now !== was && now?.matches("input, textarea")) || !focused || finding || urlFocused || !liveId || liveHidden || underLayer) return;
        web?.focus(liveId);
      }));
    };
  });

  function go(dir: -1 | 1): boolean {
    if (!liveId || !(dir < 0 ? canBack : canForward)) return false;
    if (dir < 0 && failed !== null && pageUrl) {
      failed = null;
      loading = false;
      shown = pageUrl;
      app.updateWebTab(path, { url: pageUrl });
      return true;
    }
    web?.go(liveId, dir);
    return true;
  }

  /** Take the open webview to `url`. */
  function load(url: string) {
    if (!liveId) return;
    if (failed !== null) loading = true;
    void web?.navigate(liveId, url);
  }

  function reload() {
    if (error || !liveId) return;
    if (failed !== null && shown) load(shown);
    else web?.reload(liveId);
  }

  function goHome() {
    if (!homeUrl || !liveId || error) return;
    if (shown === homeUrl && failed === null) {
      web?.focus(liveId);
      return;
    }
    shown = homeUrl;
    load(homeUrl);
  }

  function navigateToUrl() {
    const raw = urlDraft.trim();
    if (!raw) {
      urlDraft = shown ?? "";
      urlInput?.blur();
      return;
    }
    const url = addressOrSearch(raw);
    if (!url) {
      app.notify("Invalid URL");
      return;
    }
    error = null;
    shown = url;
    if (!homeUrl) homeUrl = url;
    app.updateWebTab(path, { url });
    if (liveId) {
      load(url);
      web?.focus(liveId);
    } else {
      targetUrl = url;
    }
    urlInput?.blur();
  }

  function onUrlKey(e: KeyboardEvent) {
    if (e.key === "Enter") {
      e.preventDefault();
      navigateToUrl();
    } else if (e.key === "Escape") {
      e.preventDefault();
      urlDraft = shown ?? "";
      urlInput?.blur();
      if (liveId) web?.focus(liveId);
    }
  }

  function clipPage() {
    if (clipping || !liveId || !web || failed !== null) return;
    clipping = true;
    void web
      .clip(liveId)
      .then(async (res) => {
        const target = await app.backend.websiteClipSave(
          "Clippings",
          res.title || app.webTabTitle(path),
          res.markdown,
        );
        app.open(target, { newTab: true });
      })
      .catch((e) => app.notify(`Couldn't clip page: ${detailOf(e)}`))
      .finally(() => (clipping = false));
  }

  function openMoreMenu(e: MouseEvent) {
    e.stopPropagation();
    if (moreMenu) {
      moreMenu = null;
      return;
    }
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
    moreMenu = { x: r.right, y: r.bottom + 4 };
  }

  function run(action: () => unknown) {
    runMenuItem(() => (moreMenu = null), action, () => app.notify(CLIPBOARD_FAILED));
  }

  /** Past this many matches the count reads "999+", as in a note. */
  const COUNT_LIMIT = 999;
  const findStatus = $derived.by(() => {
    if (!query.trim() || !found) return "";
    const { current, total } = found;
    if (!total) return "No matches";
    const shown = total > COUNT_LIMIT ? `${COUNT_LIMIT}+` : String(total);
    return current && current <= COUNT_LIMIT ? `${current} of ${shown}` : `${shown} ${total === 1 ? "match" : "matches"}`;
  });

  let asked = 0;
  /** A search for what's typed under way, and whether more was typed since:
   *  a long page is searched for the latest, not for every letter in turn. */
  let searching = false;
  let typedOn = false;
  async function findTyped() {
    if (searching) return void (typedOn = true);
    searching = true;
    do {
      typedOn = false;
      await find("type");
    } while (typedOn && finding);
    searching = false;
  }

  async function find(step: LiveWebFind["step"]) {
    const ask = ++asked;
    if (!web || !liveId || !stageEl) return;
    const style = getComputedStyle(stageEl);
    const colours: LiveWebFind["colours"] = [style.getPropertyValue("--find-match"), style.getPropertyValue("--find-match-current")];
    const text = query.trim() ? query : "";
    const now = await web.find(liveId, { query: text, caseSensitive: matchCase, wholeWord, regexp, step, colours }).catch(() => null);
    if (ask === asked) found = now;
  }

  function openFind() {
    // ⌘F with the site in use: the keyboard is its until taken back.
    web?.blur();
    if (!finding) {
      finding = true;
      if (query.trim()) void find("show");
    }
    queueMicrotask(() => findBar?.focus());
  }

  function closeFind() {
    finding = false;
    void find("close");
    if (liveId) web?.focus(liveId);
  }

  // Another page, or this one loaded again: what was painted is gone.
  $effect(() => {
    void pageUrl;
    if (liveId && !loading) untrack(() => finding && void find("show"));
  });

  $effect(() => {
    const at = path;
    return untrack(() =>
      trackWebsite(at, {
        find: openFind,
        step: (backwards) => (finding ? void find(backwards ? "previous" : "next") : undefined),
        go,
        can: (dir) => (dir < 0 ? canBack : canForward),
        page: () => shown,
      }),
    );
  });
</script>

<div class="web-viewer">
  <div class="toolbar" role="toolbar" aria-label="Web viewer">
    <div class="nav">
      <button class="bar-btn" type="button" aria-label="Go back" disabled={!canBack} onclick={() => go(-1)}>
        <Icon name="arrow-left" />
      </button>
      <button class="bar-btn" type="button" aria-label="Go forward" disabled={!canForward} onclick={() => go(1)}>
        <Icon name="arrow-right" />
      </button>
      <button class="bar-btn" type="button" aria-label="Reload" disabled={!liveId || !!error} onclick={reload}>
        <Icon name="rotate-cw" />
      </button>
      <button class="bar-btn" type="button" aria-label="Home" disabled={!homeUrl || !!error} onclick={goHome}>
        <Icon name="home" />
      </button>
    </div>
    <input
      class="url-bar"
      type="text"
      bind:this={urlInput}
      bind:value={urlDraft}
      placeholder="Search or enter address…"
      aria-label="Web address"
      spellcheck="false"
      autocomplete="off"
      onfocus={(e) => {
        urlFocused = true;
        e.currentTarget.select();
      }}
      onblur={() => {
        urlFocused = false;
        urlDraft = shown ?? "";
      }}
      oninput={() => connectAhead(web, urlDraft)}
      onkeydown={onUrlKey}
    />
    <div class="actions">
      <button
        class="bar-btn"
        type="button"
        disabled={clipping || !liveId || !!error || failed !== null}
        onclick={clipPage}
        aria-label={clipping ? "Clipping page to note" : "Clip page to note"}
      >
        <Icon name="file-plus" />
      </button>
      <button
        class="bar-btn"
        type="button"
        aria-label="More web viewer actions"
        aria-haspopup="menu"
        aria-expanded={moreMenu !== null}
        onclick={openMoreMenu}
      >
        <Icon name="ellipsis" />
      </button>
    </div>
  </div>
  <div class="stage" class:dimmed={dim && liveId && !liveHidden} style:--dimming={dim?.color} bind:this={stageEl}>
    {#if error}
      <p class="notice">{error}</p>
    {:else if failed !== null && !loading}
      <p class="notice">{failed}</p>
    {:else if !targetUrl && !loading}
      <p class="notice">Search or enter an address above.</p>
    {:else if loading || !liveId}
      <p class="notice">Loading {shown ?? ""}…</p>
    {/if}
  </div>
  {#if finding}
    <FindBar
      label="Find in page"
      bind:this={findBar}
      bind:query
      bind:matchCase
      bind:wholeWord
      bind:regexp
      status={findStatus}
      hasMatches={!!found?.total}
      onfind={(type, previous) => void (type ? find(previous ? "previous" : "next") : findTyped())}
      onclose={closeFind}
    />
  {/if}
</div>

{#if moreMenu}
  {@const address = shown ?? homeUrl}
  <ContextMenu x={moreMenu.x} y={moreMenu.y} label="Web viewer actions" onclose={() => (moreMenu = null)}>
    {#if address}
      <button role="menuitem" tabindex="-1" onclick={() => run(() => app.backend.openExternal(address))}>Open in browser</button>
      <button role="menuitem" tabindex="-1" onclick={() => run(() => navigator.clipboard.writeText(address))}>Copy URL</button>
    {/if}
    <button
      role="menuitem"
      tabindex="-1"
      disabled={!liveId}
      onclick={() => run(openFind)}
    >Find in page</button>
    <button
      role="menuitem"
      tabindex="-1"
      disabled={clipping || !liveId || !!error || failed !== null}
      onclick={clipPage}
    >Clip page to note</button>
  </ContextMenu>
{/if}

<style>
  .web-viewer {
    height: 100%;
    min-height: 0;
    display: flex;
    flex-direction: column;
  }
  .toolbar {
    display: flex;
    align-items: center;
    gap: 4px;
    flex-shrink: 0;
    height: calc(38px * var(--ui-scale));
    padding: 0 8px;
    background: var(--bg);
  }
  .nav,
  .actions {
    display: flex;
    align-items: center;
    gap: 2px;
    flex-shrink: 0;
  }
  .bar-btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: calc(var(--icon-button) * var(--ui-scale));
    height: calc(var(--icon-button) * var(--ui-scale));
    padding: 0;
    border: 0;
    border-radius: var(--radius-md);
    background: none;
    color: var(--fg-muted);
    cursor: pointer;
    transition: color 120ms;
  }
  .bar-btn:hover:not(:disabled) {
    color: var(--fg);
  }
  .bar-btn[aria-expanded="true"]:not(:disabled) {
    color: var(--accent);
  }
  .bar-btn:disabled {
    opacity: 0.35;
    cursor: default;
  }
  .bar-btn:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 1px;
  }
  .url-bar {
    flex: 1;
    min-width: 0;
    height: calc(26px * var(--ui-scale));
    margin: 0 4px;
    padding: 0 10px;
    border: 0;
    border-radius: var(--radius-md);
    background: var(--soft);
    color: var(--fg);
    font: calc(var(--type-md) * var(--ui-scale)) var(--font-ui);
    outline: none;
    text-overflow: ellipsis;
  }
  .url-bar::placeholder {
    color: var(--fg-faint);
  }
  .url-bar:focus {
    background: var(--bg);
    box-shadow: 0 0 0 2px var(--accent);
  }
  .stage {
    position: relative;
    flex: 1;
    min-height: 0;
    display: flex;
    overflow: hidden;
    background: var(--bg);
  }
  /* Behind a site let through (`dim`): the dimming's colour and nothing else. */
  .stage.dimmed {
    background: var(--dimming);
  }
  .stage.dimmed > * {
    visibility: hidden;
  }
  .notice {
    margin: auto;
    color: var(--fg-muted);
  }
</style>
