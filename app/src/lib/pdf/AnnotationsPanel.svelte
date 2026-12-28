<script lang="ts">
  // A PDF's highlights, notes and drawings, in page order, each a row with
  // its colour, kind and page. Clicking one goes to it; the bin at the end
  // of a highlight or drawing deletes it (undo brings it back). Once there are two
  // colours, a row above filters the list by colour. Part of the PDF module:
  // `nav` is the PDF view's.
  import { annotationColours, sameColour } from "./model";
  import type { PdfNav } from "./nav.svelte";
  import Icon from "./Icon.svelte";

  let { nav }: { nav: PdfNav | null } = $props();

  // The PDF lists its annotations only while they show here.
  $effect(() => nav?.watch());

  const colours = $derived(annotationColours(nav?.annotations ?? []));
  /** The colour listed, or null for every colour. */
  let picked = $state<string | null>(null);
  // Back to All once the chosen colour leaves the list.
  const filter = $derived(colours.length > 1 && colours.some((c) => c.colour === picked) ? picked : null);
  const listed = $derived(filter ? (nav?.annotations ?? []).filter((a) => sameColour(a.colour, filter)) : nav?.annotations);
</script>

<section class="annotations" aria-label="Annotations">
  {#if nav?.annotations && listed}
    {#if colours.length > 1}
      <div class="filter" role="radiogroup" aria-label="Filter by colour">
        <button class="chip all" role="radio" aria-checked={!filter} onclick={() => (picked = null)}>All</button>
        {#each colours as c (c.colour)}
          <!-- The chosen colour, picked again, lists every colour. -->
          <button
            class="chip swatch"
            role="radio"
            aria-checked={filter === c.colour}
            aria-label={c.label}
            style:--ink={c.colour}
            onclick={() => (picked = filter === c.colour ? null : c.colour)}
          >
            <span class="colour-dot"></span>
          </button>
        {/each}
      </div>
    {/if}
    <!-- With none, the panel is left blank. -->
    <ul>
      {#each listed as a (a.key)}
        <li>
          <button class="card" style:--c={a.colour || null} onclick={() => nav.actions.goToAnnotation(a)}>
            <span class="head"><span>{a.kind}</span><span class="page">Page {a.page + 1}</span></span>
            {#if a.text}<span class="text">{a.text}</span>{/if}
          </button>
          {#if a.deletable}
            <button class="delete" aria-label="Delete {a.kind.toLowerCase()} on page {a.page + 1}" onclick={() => nav.actions.deleteAnnotation(a)}>
              <Icon name="trash" />
            </button>
          {/if}
        </li>
      {/each}
    </ul>
  {/if}
</section>

<style>
  .annotations {
    display: flex;
    flex-direction: column;
    min-height: 0;
    flex: 1;
  }
  /* Filter by colour: All, then a dot per colour, as the toolbar's swatches. */
  .filter {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 2px;
    padding: var(--list-pad) var(--list-pad) 0;
  }
  .chip {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    min-width: calc(var(--icon-button) * var(--ui-scale));
    height: calc(var(--icon-button) * var(--ui-scale));
    padding: 0 8px;
    border: 0;
    border-radius: var(--radius-md);
    background: none;
    color: var(--fg-muted);
    cursor: pointer;
    transition:
      background-color 0.12s,
      color 0.12s;
  }
  .chip:hover {
    color: var(--fg);
  }
  .chip[aria-checked="true"],
  .chip[aria-checked="true"]:hover {
    background: none;
    color: var(--accent);
  }
  .chip:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 1px;
  }
  .all {
    font: 500 calc(12px * var(--ui-scale))/1 var(--font-ui);
  }
  .swatch {
    padding: 0;
  }
  /* The chosen colour wears a ring (`.colour-dot`), as in the toolbar. */
  .swatch[aria-checked="true"],
  .swatch[aria-checked="true"]:hover {
    background: none;
  }
  ul {
    display: flex;
    flex-direction: column;
    gap: 2px;
    margin: 0;
    padding: var(--list-pad);
    list-style: none;
    overflow-y: auto;
  }
  /* A row as in the other side panels: flat, the card filled on hover, its
     delete button beside it (not inside the fill), showing only then (or
     while the keyboard is in the row). */
  li {
    display: flex;
    align-items: center;
    gap: 4px;
  }
  /* The annotation's colour, a slim bar down the left edge. */
  .card {
    position: relative;
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 2px;
    padding: 6px var(--row-pad) 6px 16px;
    overflow: hidden;
    background: none;
    border: 0;
    border-radius: var(--radius-md);
    color: var(--fg);
    font: inherit;
    text-align: left;
    cursor: pointer;
  }
  .card:hover {
    color: var(--accent);
  }
  .card::before {
    content: "";
    position: absolute;
    top: 7px;
    bottom: 7px;
    left: 6px;
    width: 3px;
    border-radius: 2px;
    background: var(--c, var(--accent));
  }
  .card:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: -2px;
  }
  .head {
    display: flex;
    justify-content: space-between;
    align-items: baseline;
    gap: 8px;
    font-weight: 600;
  }
  .page {
    color: var(--fg-muted);
    font-size: calc(12px * var(--ui-scale));
    font-weight: var(--text-weight);
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
  }
  .text {
    display: -webkit-box;
    -webkit-box-orient: vertical;
    -webkit-line-clamp: 4;
    line-clamp: 4;
    overflow: hidden;
    overflow-wrap: anywhere;
  }
  /* Delete: an icon button at the row's end, quiet until the row is pointed
     at; red while pointed at itself, like every button that deletes. */
  .delete {
    flex: none;
    display: flex;
    align-items: center;
    justify-content: center;
    width: calc(var(--icon-button) * var(--ui-scale));
    height: calc(var(--icon-button) * var(--ui-scale));
    margin-right: 3px;
    padding: 0;
    background: none;
    border: 0;
    border-radius: var(--radius-md);
    color: var(--fg-muted);
    cursor: pointer;
    opacity: 0;
  }
  li:hover .delete,
  li:focus-within .delete {
    opacity: 1;
  }
  .delete:hover {
    color: var(--danger);
  }
  .delete:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: -2px;
  }
</style>
