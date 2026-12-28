<script lang="ts">
  // The rendered view: Markdown (HTML from Rust, math by Temml as MathML,
  // which WebKit draws natively), HTML in a sandboxed frame, and LaTeX and
  // Typst as PDFs from the render server.
  import { inFolder, parentOf } from "@orchid/shared/paths";
  import type { TypesetError } from "@orchid/shared/gen/TypesetError";
  import * as ipc from "./ipc";
  import type { View } from "./view";
  import Pdf from "./Pdf.svelte";

  let { path, text, view, onopen }: { path: string; text: string; view: View; onopen: (path: string) => void } = $props();

  let html = $state("");
  let body: HTMLDivElement | undefined = $state();
  let pdf = $state<Uint8Array | null>(null);
  let errors = $state<TypesetError[]>([]);
  let failure = $state("");
  let busy = $state(false);
  let have: string[] = [];
  let lastPath = "";

  // Recompiled at most every 700 ms while typing elsewhere; at once on open.
  let timer: ReturnType<typeof setTimeout> | undefined;
  $effect(() => {
    const [p, t, v] = [path, text, view];
    clearTimeout(timer);
    const fresh = p !== lastPath;
    if (fresh) { have = []; pdf = null; errors = []; failure = ""; html = ""; }
    lastPath = p;
    timer = setTimeout(() => void update(p, t, v), fresh ? 0 : 700);
    return () => clearTimeout(timer);
  });

  async function update(p: string, t: string, v: View) {
    failure = "";
    try {
      if (v === "markdown") {
        html = await ipc.renderMarkdown(t);
      } else if (v === "latex" || v === "typst") {
        busy = true;
        const r = await ipc.typeset(v, p, t, have);
        if (p !== path) return;
        errors = r.errors;
        if (r.pages) have = r.pages;
        if (r.pdf) pdf = r.pdf;
      }
    } catch (e) {
      failure = String(e);
    } finally {
      busy = false;
    }
  }

  // After each render: math, embeds, links and Manim blocks.
  $effect(() => {
    if (!body || !html) return;
    void html;
    queueMicrotask(() => body && enhance(body));
  });

  async function enhance(root: HTMLElement) {
    const maths = root.querySelectorAll<HTMLElement>(".math");
    if (maths.length) {
      const temml = (await import("temml")).default;
      for (const el of maths) {
        try {
          temml.render(el.textContent ?? "", el, { displayMode: el.classList.contains("math-display"), throwOnError: false });
        } catch {
          /* left as source */
        }
      }
    }
    for (const img of root.querySelectorAll<HTMLImageElement>("img.embed")) {
      const target = img.dataset.target ?? "";
      ipc.resolve(path, target).then(async (found) => {
        if (found) img.src = await ipc.fileUrl(found);
        else img.alt = `${target} (not found)`;
      });
    }
    for (const img of root.querySelectorAll<HTMLImageElement>("img:not(.embed)")) {
      const src = img.getAttribute("src") ?? "";
      if (src && !/^[a-z]+:/i.test(src)) {
        const full = inFolder(parentOf(path), decodeURIComponent(src));
        ipc.fileUrl(full).then((u) => (img.src = u)).catch(() => {});
      }
    }
    for (const block of root.querySelectorAll<HTMLElement>(".manim")) void renderManim(block);
  }

  async function renderManim(block: HTMLElement) {
    const code = new TextDecoder().decode(Uint8Array.from(atob(block.dataset.code ?? ""), (c) => c.charCodeAt(0)));
    block.textContent = "Rendering Manim…";
    try {
      const scenes = await ipc.manim(code);
      block.replaceChildren(
        ...scenes.map((s) => {
          const el = document.createElement(s.mime.startsWith("video") ? "video" : "img") as HTMLVideoElement & HTMLImageElement;
          el.src = `data:${s.mime};base64,${s.data}`;
          if (el instanceof HTMLVideoElement) {
            el.controls = true; el.playsInline = true; el.loop = true; el.muted = true; el.autoplay = true;
          }
          return el;
        }),
      );
    } catch (e) {
      block.textContent = String(e);
      block.classList.add("failed");
    }
  }

  async function click(e: MouseEvent) {
    const a = (e.target as HTMLElement).closest("a");
    if (!a) return;
    e.preventDefault();
    if (a.classList.contains("wikilink")) {
      const target = a.dataset.target ?? "";
      const found = await ipc.resolve(path, target);
      if (found) onopen(found);
      else {
        // A dead link makes the note, as in Obsidian.
        const made = await ipc.create(`${target.split("#")[0]}.md`, "");
        onopen(made);
      }
    } else if (a.href && /^https?:/.test(a.href)) {
      window.open(a.href, "_blank");
    }
  }
</script>

{#if view === "markdown"}
  <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
  <div class="prose" bind:this={body} onclick={click}>{@html html}</div>
{:else if view === "html"}
  <iframe class="page" title={path} sandbox="allow-scripts" srcdoc={text}></iframe>
{:else}
  <div class="typeset">
    {#if failure}
      <p class="error">{failure}</p>
    {/if}
    {#each errors as err, i (i)}
      <p class="error">{err.line ? `Line ${err.line}: ` : ""}{err.message}</p>
    {/each}
    {#if pdf}
      <Pdf data={pdf} />
    {:else if busy}
      <p class="muted">Typesetting…</p>
    {/if}
  </div>
{/if}

<style>
  .prose {
    padding: 14px var(--gutter) 40vh;
    max-width: 46rem;
    margin: 0 auto;
    font-family: var(--read-font);
    font-size: var(--read-size);
    line-height: 1.6;
    overflow-wrap: anywhere;
  }
  .prose :global(h1) { font-size: 1.6em; line-height: 1.2; margin: 0.6em 0 0.4em; }
  .prose :global(h2) { font-size: 1.3em; margin: 1.2em 0 0.4em; }
  .prose :global(h3) { font-size: 1.12em; margin: 1.1em 0 0.3em; }
  .prose :global(a) { color: var(--accent); text-decoration: none; }
  .prose :global(a.wikilink) { text-decoration: underline; text-decoration-color: color-mix(in srgb, var(--accent) 40%, transparent); text-underline-offset: 3px; }
  .prose :global(code) { font-family: var(--mono); font-size: 0.88em; background: var(--code-bg); padding: 0.1em 0.3em; border-radius: 4px; }
  .prose :global(pre) { background: var(--code-bg); padding: 12px; border-radius: 8px; overflow-x: auto; font-size: 0.85em; line-height: 1.45; }
  .prose :global(pre code) { background: none; padding: 0; }
  .prose :global(blockquote) { margin: 0.8em 0; padding-left: 12px; border-left: 3px solid var(--border); color: var(--muted); }
  .prose :global(img), .prose :global(video) { max-width: 100%; height: auto; border-radius: 6px; }
  .prose :global(table) { border-collapse: collapse; display: block; overflow-x: auto; font-size: 0.92em; }
  .prose :global(th), .prose :global(td) { border: 1px solid var(--border); padding: 5px 9px; }
  .prose :global(hr) { border: 0; border-top: 1px solid var(--border); margin: 1.6em 0; }
  .prose :global(li:has(> input[type="checkbox"])) { list-style: none; margin-left: -1.3em; }
  .prose :global(input[type="checkbox"]) { accent-color: var(--accent); margin-right: 0.4em; }
  .prose :global(.math-display) { display: block; overflow-x: auto; margin: 0.6em 0; }
  .prose :global(math) { font-family: "STIX Two Math", "Latin Modern Math", math; }
  .prose :global(.manim) { margin: 0.8em 0; color: var(--muted); font-size: 0.9em; }
  .prose :global(.manim.failed) { color: var(--danger); white-space: pre-wrap; font-family: var(--mono); }
  .page { width: 100%; height: 100%; border: 0; background: white; }
  .typeset { padding: 0; }
  .error { color: var(--danger); padding: 0 var(--gutter); font-family: var(--mono); font-size: 0.85em; white-space: pre-wrap; }
  .muted { color: var(--muted); padding: 14px var(--gutter); }
</style>
