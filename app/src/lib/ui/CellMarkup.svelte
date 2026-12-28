<script lang="ts">
  // A cell's Markdown, LaTeX or HTML output (`%%markdown`, `%%latex`,
  // `%%html`), drawn as a note's would be: Markdown as replies are, LaTeX
  // typeset, HTML made safe (no scripts) with its maths typeset.
  import { diagramLink } from "../diagram/render";
  import { sanitize, typesetMaths } from "../editor/html";
  import Markdown from "../primitives/Markdown.svelte";

  let { mime, text, onLink = () => {} }: { mime: string; text: string; onLink?: (href: string) => void } = $props();

  /** LaTeX as Markdown maths: already delimited (`$…$`, `\[…\]`), or a bare
   *  formula or environment, shown as display maths as Jupyter shows it. */
  const latex = (tex: string) => (/^\s*(\$|\\\[|\\\()/.test(tex) ? tex : `$$\n${tex.trim()}\n$$`);

  function html(el: HTMLElement, raw: string) {
    const draw = (raw: string) => {
      el.replaceChildren(sanitize(raw));
      typesetMaths(el);
    };
    draw(raw);
    return { update: draw };
  }
</script>

{#if mime === "text/html"}
  <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
  <div class="markup html" use:html={text} onclick={(e) => diagramLink(e, onLink)}></div>
{:else}
  <div class="markup">
    <Markdown text={mime === "text/latex" ? latex(text) : text} onlink={onLink} />
  </div>
{/if}

<style>
  /* Text to read, in the note's font, not the output's code font. */
  .markup {
    padding: 4px 10px;
    font: var(--text-size) / 1.5 var(--font-text);
    white-space: normal;
    overflow-x: auto;
  }
  .markup :global(:first-child) { margin-top: 0; }
  .markup :global(:last-child) { margin-bottom: 0; }
  .html :global(table) { border-collapse: collapse; }
  .html :global(th), .html :global(td) { padding: 2px 8px; border: 1px solid var(--border); }
</style>
