<script lang="ts">
  // A PDF's outline (its bookmarks): clicking one goes to it; the one the
  // page showing is in is highlighted. A bookmark that goes nowhere sits
  // where the one before it does. Part of the PDF module:
  // `nav` is the PDF view's; `id` keeps its folds apart from other PDFs'.
  import type { PdfNav } from "./nav.svelte";
  import OutlineTree, { type OutlineEntry } from "./OutlineTree.svelte";

  let { nav, id }: { nav: PdfNav; id: string } = $props();

  const entries = $derived.by(() => {
    let page = 0;
    return (nav.outline ?? []).map((item): OutlineEntry => ({
      level: item.level,
      text: item.text,
      at: (page = Math.max(page, item.page ?? page)),
      meta: item.page ? String(item.page) : undefined,
    }));
  });
</script>

{#if nav.outline}
  {@const items = nav.outline}
  <OutlineTree path={id} {entries} here={nav.page} onchoose={(i) => nav.actions.goToOutline(items[i])} />
{/if}
