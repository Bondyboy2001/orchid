<script lang="ts">
  // An agent's Markdown reply, as elements (never HTML of the agent's),
  // styled as notes are in the editor: the same heading colours, lists,
  // links, inline code, maths (Temml), diagrams (Pele), callouts, tables and
  // code colours. Web links open in the browser; links to vault files and
  // [[wikilinks]] open them in Orchid.
  import { onDestroy } from "svelte";
  import { MarkdownStream, type Block, type Inline } from "../agent/markdown";
  import { tidyBlankLines } from "../editor/format";
  import { ariaChecked, struck, TASK_DASH, TASK_TICK } from "../taskBox";
  import CodeBlock from "./CodeBlock.svelte";
  import Diagram from "./Diagram.svelte";
  import MathTex from "./MathTex.svelte";
  import { mountHtmlPreview } from "../editor/html";
  import { onResize } from "./onResize";

  let {
    text,
    onlink,
    onwikilink,
    resolves,
    onrun,
    renderHtml = false,
    streaming = false,
    wrapCodeLines = false,
  }: {
    text: string;
    onlink: (href: string) => void;
    /** A [[wikilink]] was clicked (default: treated as a link). */
    onwikilink?: (target: string) => void;
    /** Whether a [[wikilink]] target exists (missing ones show faded). */
    resolves?: (target: string) => boolean;
    /** Run an HTML or SVG code block live. */
    onrun?: (code: string, lang: string) => void;
    /** Render fenced html/svg and inline <svg> blocks live (for link previews). */
    renderHtml?: boolean;
    /** Still streaming in (skip blank-line linting until the reply finishes). */
    streaming?: boolean;
    /** Default line wrapping for fenced code blocks (matches Editor setting). */
    wrapCodeLines?: boolean;
  } = $props();
  // While a reply streams in, only its end is parsed again; once settled,
  // tidy blank lines as Markdown notes are linted.
  const stream = new MarkdownStream();
  const blocks = $derived(stream.parse(streaming ? text : tidyBlankLines(text)));
  onDestroy(() => stream.keep());

  function click(e: MouseEvent, href: string) {
    e.preventDefault();
    onlink(href);
  }

  function wiki(e: MouseEvent, target: string) {
    e.preventDefault();
    if (onwikilink) onwikilink(target);
    else onlink(target);
  }

  function fadeOverflow(el: HTMLElement) {
    const update = () => {
      el.classList.toggle("fade-right", el.scrollWidth > el.clientWidth + 1 && el.scrollLeft + el.clientWidth < el.scrollWidth - 1);
    };
    update();
    el.addEventListener("scroll", update, { passive: true });
    const unobserve = onResize(el, update);
    return () => {
      el.removeEventListener("scroll", update);
      unobserve();
    };
  }
</script>

{#snippet inlines(items: Inline[])}
  {#each items as item, i (i)}
    {#if item.t === "text"}{item.v}{:else if item.t === "code"}<code class="inline-code">{item.v}</code>{:else if item.t === "em"}<em>{@render inlines(item.c)}</em>{:else if item.t === "strong"}<strong>{@render inlines(item.c)}</strong>{:else if item.t === "del"}<del>{@render inlines(item.c)}</del>{:else if item.t === "mark"}<mark>{@render inlines(item.c)}</mark>{:else if item.t === "link"}<a href={item.href} title={item.href} onclick={(e) => click(e, item.href)}>{@render inlines(item.c)}</a>{:else if item.t === "wikilink"}<a
        class="wikilink"
        class:unresolved={resolves ? !resolves(item.target) : false}
        href={item.target}
        onclick={(e) => wiki(e, item.target)}>{item.label}</a
      >{:else if item.t === "math"}<MathTex tex={item.tex} display={item.display} />{:else if item.t === "br"}<br />{/if}
  {/each}
{/snippet}

{#snippet render(list: Block[], depth = 0)}
  {#each list as block, i (i)}
    {#if block.t === "p"}
      {#if renderHtml && block.c.length === 1 && block.c[0].t === "text" && /^\s*<svg[\s>]/i.test(block.c[0].v)}
        {@const rawSvg = block.c[0].v}
        <div class="html-preview" {@attach (el) => mountHtmlPreview(el, rawSvg)}></div>
      {:else}
        <p>{@render inlines(block.c)}</p>
      {/if}
    {:else if block.t === "h"}
      <div class="spaced">
        <p class="h{block.level}" role="heading" aria-level={block.level}>{@render inlines(block.c)}</p>
      </div>
    {:else if block.t === "code"}
      {@const lang = block.lang.split(/\s/)[0].toLowerCase()}
      <div class="spaced">
        {#if !block.open && lang === "mermaid"}
          <Diagram source={block.v} {onlink} />
        {:else if renderHtml && !block.open && (lang === "html" || lang === "svg")}
          <div class="html-preview" {@attach (el) => mountHtmlPreview(el, block.v)}></div>
        {:else}
          <CodeBlock code={block.v} lang={block.lang} streaming={!!block.open} defaultWrap={wrapCodeLines} {onrun} />
        {/if}
      </div>
    {:else if block.t === "math"}
      <div class="spaced">
        {#if block.open}<p class="pending-math">{block.tex}</p>{:else}<MathTex tex={block.tex} display />{/if}
      </div>
    {:else if block.t === "list"}
      {#if block.ordered}
        <ol class="spaced" start={depth ? 1 : block.start} type={depth === 0 ? "1" : depth === 1 ? "a" : "i"}>
          {#each block.items as item, j (j)}<li class:task-item={item[0]?.t === "task"}>{@render render(item, depth + 1)}</li>{/each}
        </ol>
      {:else}
        <ul>
          {#each block.items as item, j (j)}<li class:task-item={item[0]?.t === "task"}>{@render render(item, depth + 1)}</li>{/each}
        </ul>
      {/if}
    {:else if block.t === "task"}
      <p class="task"><span class="task-box" data-state={block.state} role="checkbox" aria-checked={ariaChecked(block.state)} aria-readonly="true"><svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" aria-hidden="true"><path d={TASK_TICK} /><path d={TASK_DASH} /></svg></span><span class:task-struck={struck(block.state)}>{@render inlines(block.c)}</span></p>
    {:else if block.t === "quote"}
      {#if block.callout}
        <details class="callout" data-hue={block.callout.hue} open={!block.callout.folded}>
          <summary class="callout-title">
            <svg class="callout-icon" viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" aria-hidden="true">{#each block.callout.icon as d, j (j)}<path {d} />{/each}</svg>
            <span class="callout-name">{#if block.callout.c}{@render inlines(block.callout.c)}{:else}{block.callout.title}{/if}</span>
            <svg class="callout-chevron" viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" aria-hidden="true"><path d="m9 18 6-6-6-6" /></svg>
          </summary>
          <div class="callout-body">{@render render(block.c, depth)}</div>
        </details>
      {:else}
        <blockquote class="quote quote-first">{@render render(block.c, depth)}</blockquote>
      {/if}
    {:else if block.t === "hr"}
      <hr />
    {:else if block.t === "table"}
      <div class="table-wrap" {@attach fadeOverflow}>
        <table>
          <thead><tr>{#each block.head as cell, j (j)}<th style:text-align={block.align[j]}>{@render inlines(cell)}</th>{/each}</tr></thead>
          <tbody>
            {#each block.rows as row, j (j)}<tr>{#each row as cell, k (k)}<td style:text-align={block.align[k]}>{@render inlines(cell)}</td>{/each}</tr>{/each}
          </tbody>
        </table>
      </div>
    {/if}
  {/each}
{/snippet}

<div class="md">{@render render(blocks)}</div>

<style>
  /* Matches the editor's live preview (editor/theme.ts), at the panel's size. */
  .md {
    font-family: var(--font-text);
    line-height: 1.65;
    overflow-wrap: break-word;
    color: var(--fg);
  }
  .md :global(:first-child) {
    margin-top: 0;
  }
  .md :global(:last-child) {
    margin-bottom: 0;
  }
  p,
  ul,
  ol,
  blockquote,
  hr,
  .callout,
  .table-wrap {
    margin: 0 0 0.75em;
  }
  /* Parsing discards blank lines. Restore one line around linted blocks,
     including when the next or previous sibling is across a list boundary. */
  .spaced,
  li:not(:last-child):has(> .spaced:last-child),
  ul:not(:last-child):has(> li:last-child > .spaced:last-child),
  ol:not(:last-child):has(> li:last-child > .spaced:last-child),
  li:not(:last-child):has(> :is(ul, ol):last-child > li:last-child > .spaced:last-child) {
    margin-bottom: 1lh;
  }
  .spaced,
  li:not(:first-child):has(> .spaced:first-child),
  ul:not(:first-child):has(> li:first-child > .spaced:first-child),
  ol:not(:first-child):has(> li:first-child > .spaced:first-child) {
    margin-top: 1lh;
  }
  .h1 {
    font-size: var(--h1-size);
    line-height: 1.3;
    letter-spacing: -0.02em;
    color: var(--h1);
  }
  .h2 {
    font-size: var(--h2-size);
    line-height: 1.3;
    letter-spacing: -0.01em;
    color: var(--h2);
  }
  .h3 {
    font-size: var(--h3-size);
    line-height: 1.4;
    color: var(--h3);
  }
  .h4 {
    font-size: var(--h4-size);
    color: var(--h4);
  }
  .h5 {
    font-size: var(--h5-size);
    color: var(--h5);
  }
  .h6 {
    font-size: var(--h6-size);
    color: var(--h6);
  }
  /* Bold and italic in a heading keep its colour. */
  .h1,
  .h2,
  .h3,
  .h4,
  .h5,
  .h6 {
    font-weight: var(--heading-weight);
    --md-bold: currentColor;
    --md-italic: currentColor;
  }
  strong {
    font-weight: 700;
    color: var(--md-bold);
  }
  em {
    font-style: italic;
    color: var(--md-italic);
  }
  strong em,
  em strong {
    color: var(--md-bold);
  }
  mark {
    background: var(--mark);
    color: inherit;
    border-radius: calc(var(--radius-sm) / 2);
  }
  a {
    color: var(--accent);
    cursor: pointer;
    font-weight: 400;
    text-decoration: underline;
    text-decoration-color: color-mix(in srgb, var(--accent) 55%, transparent);
    text-decoration-thickness: 1px;
    text-underline-offset: 3px;
  }
  a:hover {
    text-decoration-color: var(--accent);
  }
  a.unresolved {
    opacity: 0.6;
    text-decoration-style: dotted;
  }
  .inline-code {
    font-family: var(--font-mono);
    font-variant-ligatures: none;
    font-size: 0.93em;
    color: var(--code-inline-fg);
    background-color: var(--code-inline-bg);
    box-shadow: inset 0 0 0 1px var(--code-inline-border);
    border-radius: var(--code-inline-radius);
    padding: 0.14em 0.4em;
    box-decoration-break: clone;
    -webkit-box-decoration-break: clone;
  }
  ul,
  ol {
    padding-left: 1.6em;
  }
  ul {
    list-style-type: "•  ";
  }
  ul :global(ul) {
    list-style-type: "◦  ";
  }
  ul :global(ul ul) {
    list-style-type: "▪  ";
  }
  li::marker {
    color: var(--md-list);
  }
  ol > li::marker {
    font-weight: 600;
    font-variant-numeric: tabular-nums;
  }
  li > :global(p) {
    margin-bottom: 0.2em;
  }
  li.task-item {
    list-style: none;
  }
  ul:has(> li.task-item),
  ol:has(> li.task-item) {
    padding-left: 0.2em;
  }
  .task {
    margin-bottom: 0.2em;
  }
  .callout {
    --callout: var(--icon-blue);
    --callout-ink: color-mix(in srgb, var(--callout) 60%, var(--fg));
    border-radius: 14px;
    background-color: color-mix(in srgb, var(--callout-ink) 8%, transparent);
    overflow: hidden;
  }
  .callout[data-hue="teal"] {
    --callout: var(--icon-teal);
  }
  .callout[data-hue="green"] {
    --callout: var(--icon-green);
  }
  .callout[data-hue="yellow"] {
    --callout: var(--icon-yellow);
  }
  .callout[data-hue="orange"] {
    --callout: var(--icon-orange);
  }
  .callout[data-hue="red"] {
    --callout: var(--icon-red);
  }
  .callout[data-hue="purple"] {
    --callout: var(--icon-purple);
  }
  .callout[data-hue="pink"] {
    --callout: var(--icon-pink);
  }
  .callout[data-hue="grey"] {
    --callout: var(--icon-grey);
  }
  .callout-title {
    display: flex;
    align-items: center;
    gap: 7px;
    padding: 14px 20px;
    list-style: none;
    cursor: pointer;
    font-weight: 600;
    color: var(--callout-ink);
    --md-bold: currentColor;
    --md-italic: currentColor;
  }
  .callout-title::-webkit-details-marker {
    display: none;
  }
  .callout-title:focus-visible {
    outline: 2px solid var(--callout);
    outline-offset: -2px;
  }
  .callout-name {
    flex: 1;
    min-width: 0;
  }
  .callout-icon,
  .callout-chevron {
    width: var(--icon-size);
    height: var(--icon-size);
    flex: none;
    fill: none;
    stroke: currentColor;
    stroke-width: 2.25;
    stroke-linecap: round;
    stroke-linejoin: round;
  }
  .callout-chevron {
    color: var(--fg-muted);
    transition: transform 0.15s;
  }
  .callout[open] > .callout-title .callout-chevron {
    transform: rotate(90deg);
  }
  .callout-body {
    margin-inline: 20px;
    padding: 0 0 18px;
    overflow-x: auto;
    overflow-y: hidden;
    scrollbar-width: thin;
  }
  .callout-body :global(ul),
  .callout-body :global(ol) {
    padding-left: 1.25em;
  }
  .callout-body :global(li + li) {
    margin-top: 0.25em;
  }
  .callout-body :global(hr) {
    border-top-color: color-mix(in srgb, var(--callout-ink) 18%, transparent);
    margin: 0.9em 0;
  }
  .callout-body :global(p > em:only-child) {
    color: var(--fg-muted);
    font-size: 0.94em;
  }
  .callout-body > :global(:last-child) {
    margin-bottom: 0;
  }
  /* Nested callouts (e.g. a proof inside a theorem) sit cleanly inside the parent box. */
  .callout-body > .callout {
    margin: 0.65em 0 0;
    border-radius: 10px;
    background-color: color-mix(in srgb, var(--callout-ink) 9%, transparent);
    box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--callout-ink) 14%, transparent);
  }
  .callout-body > .callout:not(:last-child) {
    margin-bottom: 0.65em;
  }
  .callout-body > .callout > .callout-title {
    padding: 10px 16px;
  }
  .callout-body > .callout > .callout-body {
    margin-inline: 16px;
    padding: 0 0 14px;
  }
  hr {
    border: 0;
    border-top: 1px solid var(--fg-faint);
    margin: 1.1em 0;
  }
  .pending-math {
    font-family: var(--font-mono);
    font-size: 0.9em;
    color: var(--fg-muted);
    white-space: pre-wrap;
    text-align: center;
  }
  /* Temml lays a formula out as a wrapping flex row; a table cell keeps it on one line. */
  td :global(math),
  th :global(math) {
    flex-wrap: nowrap;
  }
  .table-wrap {
    overflow-x: auto;
    scrollbar-width: thin;
  }
  .table-wrap:global(.fade-right) {
    mask-image: linear-gradient(to right, #000 calc(100% - 20px), transparent);
    -webkit-mask-image: linear-gradient(to right, #000 calc(100% - 20px), transparent);
  }
  table {
    border-collapse: collapse;
    font-size: 0.95em;
    line-height: 1.5;
    overflow-wrap: normal;
    word-break: normal;
  }
  th,
  td {
    border: 1px solid var(--border);
    padding: 0.3em 0.75em;
    vertical-align: top;
    text-align: center;
  }
  th {
    background-color: var(--bg-alt);
    font-weight: 650;
  }
  tbody tr:nth-child(even) td {
    background-color: color-mix(in srgb, var(--bg-alt) 45%, transparent);
  }
  .html-preview {
    margin: 0.4em 0;
  }
  .html-preview :global(.cm-html-frame) {
    display: block;
    width: 100%;
    border: 0;
    background: transparent;
    overflow: hidden;
  }
  .html-preview :global(svg),
  .html-preview :global(img) {
    max-width: 100%;
    height: auto;
  }
  .html-preview:global(:has(> svg + svg)) {
    display: flex;
    align-items: flex-start;
    gap: 12px;
  }
  .html-preview:global(:has(> svg + svg) > svg) {
    flex: 1 1 0 !important;
    min-width: 0;
    width: 100%;
    height: auto;
  }
</style>
