<script lang="ts">
  // Floating hover preview for internal [[wikilinks]] and [markdown](links):
  // shows a rendered note (or its `#heading` / `#^block-id` section), image,
  // PDF page, or source excerpt. Moving the pointer from the link into the
  // card keeps it open so you can scroll or click through.
  import { onDestroy, onMount, untrack } from "svelte";
  import { on } from "svelte/events";
  import type { Orchid } from "../app.svelte";
  import type { LinkPreviewRequest } from "../appCommands";
  import { displayName, parentOf, siteName } from "../paths";
  import { fileIcon } from "../icons/fileIcons";
  import { primaryKey } from "../platform";
  import { placePreview, resizeBox, EDGES, type Edge } from "./linkPreview";
  import { type FilePreview, loadFilePreview } from "./filePreview";
  import FileKindIcon from "./FileKindIcon.svelte";
  import Icon from "./Icon.svelte";
  import FilePreviewBody from "./FilePreviewBody.svelte";
  import type { LinkTarget } from "../editor/links";
  import { followPointer } from "../primitives/drag";
  import { dialogBox, notifyLayers } from "../primitives/layers";

  const SHOW_DELAY = 320;
  const IMMEDIATE_DELAY = 80;
  const CARD_WIDTH = 380;
  const CARD_MAX_HEIGHT = 360;
  const SIZE_KEY = "orchid:linkPreviewSize";

  let { app }: { app: Orchid } = $props();

  let shown = $state<{ req: LinkPreviewRequest; loaded: FilePreview | { kind: "webimage"; url: string; host: string } } | null>(null);
  let card = $state<HTMLDivElement | null>(null);
  let place = $state<{ left: number; top: number } | null>(null);
  let showTimer = 0;
  let seq = 0;
  /** The size it was last dragged to, kept for the next preview. */
  let size = $state(savedSize());
  /** Where a drag left it; a new preview opens centred again. */
  let moved = $state<{ left: number; top: number } | null>(null);
  let resizing = $state(false);

  function savedSize(): { width: number; height: number } | null {
    try {
      const saved = JSON.parse(app.storage.getItem(SIZE_KEY) ?? "null");
      return saved && saved.width > 0 && saved.height > 0 ? { width: saved.width, height: saved.height } : null;
    } catch {
      return null;
    }
  }

  function startResize(e: PointerEvent, edge: Edge) {
    if (e.button !== 0 || !card) return;
    const { left, top, width, height } = card.getBoundingClientRect();
    const [x, y] = [e.clientX, e.clientY];
    resizing = true;
    followPointer(
      e,
      (ev) => {
        const box = resizeBox({ left, top, width, height }, edge, ev.clientX - x, ev.clientY - y, window.innerWidth, window.innerHeight);
        size = { width: box.width, height: box.height };
        moved = { left: box.left, top: box.top };
      },
      () => {
        resizing = false;
        try {
          if (size) app.storage.setItem(SIZE_KEY, JSON.stringify(size));
        } catch {
          // Not kept past this window.
        }
      },
    );
  }

  function clearTimers() {
    clearTimeout(showTimer);
    showTimer = 0;
  }

  function closeNow() {
    clearTimers();
    seq++;
    shown = null;
    place = null;
    moved = null;
    resizing = false;
    app.ui.linkPreview = null;
  }

  function cancelPending() {
    clearTimeout(showTimer);
    showTimer = 0;
    seq++;
  }

  async function loadPreview(req: LinkPreviewRequest, token: number) {
    if (req.link.kind === "url") {
      const url = req.link.target;
      const host = siteName(url);
      if (host === null) return;
      if (req.image) {
        shown = { req, loaded: { kind: "webimage", url, host } };
        place = placePreview(req.rect, CARD_WIDTH, CARD_MAX_HEIGHT, window.innerWidth, window.innerHeight);
      }
      return;
    }
    const found = await app.backend.resolveLink(req.from, req.link.target, req.link.kind === "markdown").catch(() => null);
    if (token !== seq || !found) return;
    const { path, subpath } = found;
    const loaded = await loadFilePreview(app, path, { subpath });
    if (token !== seq || !loaded) return;
    shown = { req, loaded };
    place = placePreview(req.rect, CARD_WIDTH, CARD_MAX_HEIGHT, window.innerWidth, window.innerHeight);
  }

  // React to hover changes from the editor: releasing Option or leaving cancels
  // a pending open, and closes image peeks immediately (they have no close
  // button). Once open, link cards stay until closed via ×, Escape, or clicking
  // outside.
  $effect(() => {
    const req = app.ui.linkPreview;
    if (!req) {
      untrack(() => {
        cancelPending();
        if (shown && (shown.req.image || shown.loaded.kind === "image" || shown.loaded.kind === "webimage")) closeNow();
      });
      return;
    }
    untrack(() => {
      clearTimeout(showTimer);
      const token = ++seq;
      const delay = req.immediate ? IMMEDIATE_DELAY : shown ? 120 : SHOW_DELAY;
      showTimer = window.setTimeout(() => {
        void loadPreview(req, token);
      }, delay);
    });
  });

  $effect(() => {
    if (card) return dialogBox(card);
  });
  $effect(() => {
    void [place, moved];
    notifyLayers();
  });

  // Refine placement once the card has rendered its actual height.
  $effect(() => {
    const current = shown;
    const el = card;
    if (!current || !el) return;
    const w = el.offsetWidth || CARD_WIDTH;
    const h = el.offsetHeight || CARD_MAX_HEIGHT;
    place = placePreview(current.req.rect, w, h, window.innerWidth, window.innerHeight);
  });

  function openTarget(e: MouseEvent) {
    if (!shown) return;
    e.preventDefault();
    const { req } = shown;
    const newTab = primaryKey(e);
    closeNow();
    void app.follow(req.link, req.from, newTab);
  }

  function followInner(link: LinkTarget, from: string) {
    closeNow();
    void app.follow(link, from);
  }

  onMount(() => {
    const off = [
      on(window, "keydown", (e) => {
        if (e.key === "Escape" && shown) {
          e.preventDefault();
          e.stopPropagation();
          closeNow();
        }
      }, { capture: true }),
      on(window, "pointerdown", (e) => {
        if (shown && card && e.target instanceof Node && !card.contains(e.target)) closeNow();
      }, { capture: true }),
      on(window, "blur", () => {
        if (shown) closeNow();
      }),
    ];
    return () => off.forEach((f) => f());
  });

  onDestroy(() => {
    clearTimers();
  });
</script>

{#if shown && place}
  {@const item = shown.loaded}
  {@const isWeb = item.kind === "webimage"}
  {@const isImg = item.kind === "image" || item.kind === "webimage"}
  {@const folder = isWeb ? "" : parentOf(item.path)}
  {@const label = isWeb ? item.host : displayName(item.path)}
  <div
    bind:this={card}
    class="link-preview"
    class:image-only={isImg}
    class:sized={!isImg && size}
    class:resizing
    style:width={!isImg && size ? `${size.width}px` : undefined}
    style:height={!isImg && size ? `${size.height}px` : undefined}
    style:left={!isImg && moved ? `${moved.left}px` : undefined}
    style:top={!isImg && moved ? `${moved.top}px` : undefined}
    style:transform={!isImg && moved ? "none" : undefined}
    role="dialog"
    tabindex="-1"
    aria-label="Link preview: {label}"
  >
    {#if !isImg}
      <div class="head-bar">
        <button class="head" onclick={openTarget}>
          <FileKindIcon icon={fileIcon(item.path, app.vault.kind(item.path) ?? "note", false)} />
          <span class="title">{displayName(item.path)}</span>
          {#if item.subpath && !item.subpath.startsWith("^")}
            <span class="subpath">#{item.subpath}</span>
          {/if}
          {#if folder}
            <span class="folder">{folder}</span>
          {/if}
        </button>
        <button class="action" onclick={closeNow} aria-label="Close preview">
          <Icon name="x" />
        </button>
      </div>
    {/if}
    <div class="body" class:img-body={isImg} data-preview>
      {#if item.kind === "webimage"}
        <img class="preview-img" src={item.url} alt={item.url} referrerpolicy="no-referrer" />
      {:else if item.kind === "image"}
        <img class="preview-img" src={item.url} alt={displayName(item.path)} />
      {:else}
        <FilePreviewBody {app} preview={item} onfollow={followInner} />
      {/if}
    </div>
    {#if !isImg}
      {#each EDGES as edge (edge)}
        <div
          class="resize {edge}"
          aria-hidden="true"
          onpointerdown={(e) => startResize(e, edge)}
        ></div>
      {/each}
    {/if}
  </div>
{/if}

<style>
  .link-preview {
    position: fixed;
    left: 50%;
    top: 50%;
    transform: translate(-50%, -50%);
    z-index: 35;
    width: min(760px, calc(100vw - 48px));
    max-width: calc(100vw - 24px);
    max-height: min(680px, calc(100vh - 64px));
    display: flex;
    flex-direction: column;
    background: var(--bg-raised);
    border-radius: var(--radius-lg);
    box-shadow: var(--shadow-menu);
    overflow: hidden;
    font-family: var(--font-ui);
    color: var(--fg);
  }
  .head-bar {
    display: flex;
    align-items: center;
    background: var(--bg-alt);
    flex-shrink: 0;
  }
  .head {
    display: flex;
    align-items: center;
    gap: 6px;
    flex: 1;
    min-width: 0;
    padding: 8px 10px 8px 12px;
    border: 0;
    background: none;
    color: var(--fg);
    font: inherit;
    font-size: calc(12.5px * var(--ui-scale));
    text-align: left;
  }
  button.head {
    cursor: pointer;
  }
  button.head:hover {
    color: var(--accent);
  }
  .action {
    display: flex;
    align-items: center;
    justify-content: center;
    width: calc(28px * var(--ui-scale));
    height: calc(28px * var(--ui-scale));
    border: 0;
    border-radius: var(--radius-sm);
    background: none;
    color: var(--fg-muted);
    cursor: pointer;
    flex-shrink: 0;
  }
  .action:last-child {
    margin-right: 4px;
  }
  .action:hover {
    color: var(--fg);
  }
  .title {
    font-weight: 600;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .url {
    min-width: 0;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .subpath {
    color: var(--accent);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    max-width: 140px;
    font-size: calc(11.5px * var(--ui-scale));
  }
  .folder {
    margin-left: auto;
    color: var(--fg-faint);
    font-size: calc(11px * var(--ui-scale));
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    max-width: 120px;
  }
  .body {
    flex: 1;
    min-height: 0;
    overflow-y: auto;
    padding: 10px 14px 12px;
    font-family: var(--font-text);
    font-size: calc(13.5px * var(--ui-scale));
    line-height: 1.55;
  }
  .preview-img {
    display: block;
    width: 100%;
    max-height: calc(min(680px, 100vh - 64px) - 80px);
    margin: 0 auto;
    border-radius: var(--radius-sm);
    object-fit: contain;
  }
  .link-preview.image-only {
    width: auto;
    height: auto;
    max-width: min(92vw, 1200px);
    max-height: 90vh;
    background: transparent;
    border: 0;
    border-radius: 0;
    box-shadow: none;
    overflow: visible;
    pointer-events: none;
  }
  .body.img-body {
    padding: 0;
    overflow: visible;
    display: flex;
    align-items: center;
    justify-content: center;
  }
  .image-only .preview-img {
    width: auto;
    height: auto;
    max-width: min(92vw, 1200px);
    max-height: 90vh;
    border-radius: var(--radius-md);
    box-shadow: var(--shadow-menu);
  }
  .link-preview.sized {
    max-width: 100vw;
    max-height: 100vh;
  }
  .sized .preview-img {
    width: 100%;
    height: 100%;
    max-height: none;
  }
  /* The page under a drag mustn't take the pointer. */
  .resizing {
    user-select: none;
    -webkit-user-select: none;
  }
  .resize {
    position: absolute;
    z-index: 1;
    touch-action: none;
  }
  .resize.n,
  .resize.s {
    left: 0;
    right: 0;
    height: 5px;
    --resize-cursor: ns-resize;
  }
  .resize.e,
  .resize.w {
    top: 0;
    bottom: 0;
    width: 5px;
    --resize-cursor: ew-resize;
  }
  .resize.ne,
  .resize.se,
  .resize.sw,
  .resize.nw {
    width: 14px;
    height: 14px;
    z-index: 2;
  }
  .resize.ne,
  .resize.sw {
    --resize-cursor: nesw-resize;
  }
  .resize.nw,
  .resize.se {
    --resize-cursor: nwse-resize;
  }
  .resize.n,
  .resize.ne,
  .resize.nw {
    top: 0;
  }
  .resize.s,
  .resize.se,
  .resize.sw {
    bottom: 0;
  }
  .resize.e,
  .resize.ne,
  .resize.se {
    right: 0;
  }
  .resize.w,
  .resize.nw,
  .resize.sw {
    left: 0;
  }
</style>
