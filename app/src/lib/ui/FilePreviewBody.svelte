<script lang="ts">
  // What a file's preview shows, wherever it is: a note as notes look, code
  // in its colours, a PDF's pages, an image.
  import type { Orchid } from "../app.svelte";
  import type { LinkTarget } from "../editor/links";
  import Markdown from "../primitives/Markdown.svelte";
  import { displayName } from "../paths";
  import type { FilePreview } from "./filePreview";
  import PdfPages from "./PdfPages.svelte";

  let { app, preview, onfollow }: { app: Orchid; preview: FilePreview; onfollow: (link: LinkTarget, from: string) => void } = $props();

  function follow(target: string, markdown: boolean) {
    const kind = /^https?:\/\//i.test(target) ? "url" : markdown ? "markdown" : "wiki";
    onfollow({ kind, target }, preview.path);
  }
</script>

{#if preview.kind === "note"}
  <Markdown
    text={preview.content}
    renderHtml
    onlink={(href) => follow(href, true)}
    onwikilink={(target) => follow(target, false)}
    resolves={(target) => app.vault.resolves(preview.path, target, false)}
  />
{:else if preview.kind === "code"}
  <Markdown text={`\`\`\`${preview.lang}\n${preview.content}\n\`\`\``} onlink={(href) => follow(href, true)} />
{:else if preview.kind === "image"}
  <img src={preview.url} alt={displayName(preview.path)} />
{:else if preview.kind === "pdf"}
  <PdfPages path={preview.path} url={preview.url} page={preview.page} />
{:else}
  <p>Empty file</p>
{/if}

<style>
  img {
    display: block;
    width: 100%;
    max-height: calc(min(680px, 100vh - 64px) - 80px);
    margin: 0 auto;
    border-radius: var(--radius-sm);
    object-fit: contain;
  }
  p {
    margin: 4px 0;
    color: var(--fg-faint);
    font-style: italic;
  }
</style>
