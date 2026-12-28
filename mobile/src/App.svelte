<script lang="ts">
  // Orchid on a phone: one note at a time, source or rendered (a toggle in
  // place of the desktop's split), files in a drawer, search in a sheet.
  // Saves as you type; a note changed by another app meanwhile is kept
  // beside yours as "… (conflict)", never overwritten.
  import { onMount } from "svelte";
  import type { TreeEntry } from "@orchid/shared/gen/TreeEntry";
  import { displayName, fileName } from "@orchid/shared/paths";
  import * as ipc from "./lib/ipc";
  import { hasPreview, isEditable, viewOf } from "./lib/view";
  import type Editor from "./lib/Editor.svelte";
  import Reader from "./lib/Reader.svelte";
  import Files from "./lib/Files.svelte";
  import Search from "./lib/Search.svelte";
  import Settings from "./lib/Settings.svelte";
  import Pdf from "./lib/Pdf.svelte";

  const LAST = "orchid.last";
  const store = { get: (k: string) => { try { return localStorage.getItem(k); } catch { return null; } }, set: (k: string, v: string) => { try { localStorage.setItem(k, v); } catch { /* private */ } } };

  let info = $state<ipc.VaultInfo | null>(null);
  let entries = $state<TreeEntry[]>([]);
  let path = $state("");
  let text = $state("");
  let hash = "";
  let fileSrc = $state("");
  let mode = $state<"edit" | "read">("read");
  let drawer = $state(false);
  let searching = $state(false);
  let settings = $state(false);
  let toast = $state("");
  let error = $state("");
  let editor: Editor | undefined = $state();
  /** Where the editor goes when it opens, or now if it is open. */
  let place = $state.raw<{ line?: number } | null>(null);
  // CodeMirror loads on first edit: reading a note starts without it.
  const loadEditor = () => import("./lib/Editor.svelte").then((m) => m.default);
  let saving: Promise<void> = Promise.resolve();
  let dirty = false;
  let saveTimer: ReturnType<typeof setTimeout> | undefined;

  const view = $derived(path ? viewOf(path) : "other");
  const title = $derived(path ? displayName(path) : "Orchid");

  onMount(() => {
    void start();
    const resume = () => { if (document.visibilityState === "visible") void refresh(); else void flush(); };
    document.addEventListener("visibilitychange", resume);
    return () => document.removeEventListener("visibilitychange", resume);
  });

  async function start() {
    try {
      info = await ipc.vaultInfo();
      entries = await ipc.tree();
      const last = store.get(LAST);
      if (last && entries.some((e) => e.path === last)) await open(last);
      else drawer = true;
    } catch (e) {
      error = String(e);
    }
  }

  /** Back from the background: new files from the Files app, a newer note. */
  async function refresh() {
    entries = await ipc.tree().catch(() => entries);
    if (path && !dirty && isEditable(view)) {
      const n = await ipc.read(path).catch(() => null);
      if (n && n.hash !== hash) { hash = n.hash; text = n.text; editor?.replace(n.text); }
    }
  }

  async function open(p: string, line?: number) {
    await flush();
    drawer = false;
    searching = false;
    const v = viewOf(p);
    fileSrc = "";
    try {
      if (isEditable(v)) {
        const n = await ipc.read(p);
        text = n.text;
        hash = n.hash;
      } else {
        text = "";
        hash = "";
        fileSrc = await ipc.fileUrl(p);
      }
      path = p;
      store.set(LAST, p);
      // New and empty notes open for writing; others for reading.
      mode = !hasPreview(v) || (v === "markdown" && !text.trim()) || line !== undefined ? "edit" : "read";
      place = line === undefined ? null : { line };
    } catch (e) {
      show(String(e));
    }
  }

  function changed(next: string) {
    text = next;
    dirty = true;
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => void flush(), 500);
  }

  function flush(): Promise<void> {
    clearTimeout(saveTimer);
    if (!dirty || !path) return saving;
    dirty = false;
    const [p, t, base] = [path, text, hash];
    saving = saving.then(async () => {
      try {
        const r = await ipc.write(p, t, base);
        if (r.status === "written") { if (p === path) hash = r.hash; return; }
        // Changed elsewhere: keep both, open the one on disk.
        const kept = await ipc.create(p.replace(/(\.[^./]+)?$/, " (conflict)$1"), t);
        show(`This note changed in another app. Your version is in “${fileName(kept)}”.`);
        if (p === path) {
          const n = await ipc.read(p);
          text = n.text; hash = n.hash; editor?.replace(n.text);
        }
        entries = await ipc.tree();
      } catch (e) {
        dirty = true;
        show(`Not saved: ${e}`);
      }
    });
    return saving;
  }

  function show(message: string) {
    toast = message;
    setTimeout(() => { if (toast === message) toast = ""; }, 4500);
  }

  async function changedTree() {
    entries = await ipc.tree();
    if (path && !entries.some((e) => e.path === path)) { path = ""; text = ""; }
  }

  function toggle() {
    if (mode === "read") { mode = "edit"; place = {}; }
    else { void flush(); mode = "read"; }
  }
</script>

<div class="app">
  <header>
    <button class="icon" aria-label="Files" onclick={() => (drawer = !drawer)}>
      <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M4 6h16M4 12h16M4 18h10" /></svg>
    </button>
    <h1>{title}</h1>
    {#if path && hasPreview(view)}
      <button class="mode" onclick={toggle}>{mode === "read" ? "Edit" : "Done"}</button>
    {/if}
    <button class="icon" aria-label="Search" onclick={() => (searching = true)}>
      <svg viewBox="0 0 24 24" width="21" height="21" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><circle cx="11" cy="11" r="6.5" /><path d="m16 16 4 4" /></svg>
    </button>
  </header>

  <main>
    {#if error}
      <p class="notice">{error}</p>
    {:else if !path}
      <p class="notice">Open a note from the files, or search.</p>
    {:else if isEditable(view) && (mode === "edit" || !hasPreview(view))}
      {#await loadEditor() then EditorView}
        {#key path}<EditorView bind:this={editor} {text} {view} {place} onchange={changed} />{/key}
      {/await}
    {:else if isEditable(view)}
      <div class="scroll"><Reader {path} {text} {view} onopen={(p) => open(p)} /></div>
    {:else if view === "image"}
      <div class="scroll center"><img src={fileSrc} alt={title} /></div>
    {:else if view === "pdf"}
      <div class="scroll"><Pdf data={fileSrc} /></div>
    {:else if view === "video"}
      <div class="scroll center"><video src={fileSrc} controls playsinline><track kind="captions" /></video></div>
    {:else}
      <p class="notice">Orchid can't show this file on a phone yet.</p>
    {/if}
  </main>

  {#if drawer}
    <button class="scrim" aria-label="Close files" onclick={() => (drawer = false)}></button>
    <aside>
      <div class="vault">
        <strong>Notes</strong>
        <button class="icon" aria-label="Settings" onclick={() => { drawer = false; settings = true; }}>
          <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.7"><circle cx="12" cy="12" r="3" /><path d="M12 2.5v3M12 18.5v3M2.5 12h3M18.5 12h3M5.3 5.3l2.1 2.1M16.6 16.6l2.1 2.1M5.3 18.7l2.1-2.1M16.6 7.4l2.1-2.1" stroke-linecap="round" /></svg>
        </button>
      </div>
      <Files {entries} current={path} onopen={(p) => open(p)} onchanged={changedTree} />
    </aside>
  {/if}

  {#if searching}<Search onopen={(p, line) => open(p, line)} onclose={() => (searching = false)} />{/if}
  {#if settings}<Settings {info} onclose={() => (settings = false)} />{/if}
  {#if toast}<div class="toast" role="status">{toast}</div>{/if}
</div>

<style>
  .app { height: 100dvh; display: flex; flex-direction: column; }
  header { display: flex; align-items: center; gap: 4px; padding: env(safe-area-inset-top) 6px 0; min-height: calc(48px + env(safe-area-inset-top)); border-bottom: 1px solid var(--border); background: var(--bg); flex: none; }
  h1 { flex: 1; margin: 0; font-size: 1.02rem; font-weight: 600; text-align: center; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .icon { width: 44px; height: 44px; display: grid; place-items: center; background: none; border: 0; color: var(--text); }
  .mode { background: none; border: 0; color: var(--accent); font: inherit; font-size: 1rem; font-weight: 600; padding: 0 8px; height: 44px; }
  main { flex: 1; min-height: 0; position: relative; }
  .scroll { height: 100%; overflow-y: auto; -webkit-overflow-scrolling: touch; }
  .center { display: grid; place-items: center; }
  .center img, .center video { max-width: 100%; max-height: 100%; }
  .notice { color: var(--muted); text-align: center; padding: 40px 24px; }
  .scrim { position: fixed; inset: 0; background: rgb(0 0 0 / 0.28); border: 0; z-index: 10; animation: fade 0.15s ease-out; }
  aside { position: fixed; top: 0; bottom: 0; left: 0; width: min(84vw, 340px); z-index: 11; background: var(--sidebar); display: flex; flex-direction: column; padding-top: env(safe-area-inset-top); box-shadow: 2px 0 18px rgb(0 0 0 / 0.15); animation: slide 0.18s ease-out; }
  .vault { display: flex; align-items: center; justify-content: space-between; padding: 6px 4px 0 16px; }
  .toast { position: fixed; left: 12px; right: 12px; bottom: calc(14px + env(safe-area-inset-bottom)); z-index: 40; background: var(--text); color: var(--bg); padding: 11px 14px; border-radius: 12px; font-size: 0.92rem; box-shadow: 0 4px 18px rgb(0 0 0 / 0.2); }
  @keyframes slide { from { transform: translateX(-100%); } }
  @keyframes fade { from { opacity: 0; } }
  @media (prefers-reduced-motion: reduce) { aside, .scrim { animation: none; } }
</style>
