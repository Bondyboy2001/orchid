<script lang="ts">
  // The active file's outline: a note's (or a Typst or LaTeX file's)
  // headings, or a source file's functions and classes, which follow the
  // editor's text as it is typed (lightly debounced), or a PDF's bookmarks.
  // Clicking one goes to it; the one the cursor (once scrolled away from, the
  // top of what shows) or the page showing is in is highlighted.
  import { untrack } from "svelte";
  import type { Orchid } from "../app.svelte";
  import { hasOutline } from "../appCommands";
  import type { Heading } from "../ipc";
  import { editorFor } from "../editor/active";
  import { isNote, isPdf, isTypeset } from "../paths";
  import { codeOutline } from "../state/codeOutline";
  import { outlineOf, outlineOfState, typesetOutline } from "../state/outline";
  import { pdfNavFor } from "../state/pdfNav.svelte";
  import OutlineTree from "../pdf/OutlineTree.svelte";
  import PdfOutline from "../pdf/OutlinePanel.svelte";

  let { app }: { app: Orchid } = $props();
  const active = $derived(app.workspace.activePath);
  const doc = $derived(active && hasOutline(active) && !isPdf(active) ? app.docs.get(active) : null);
  const pdf = $derived(active && isPdf(active) ? pdfNavFor(active) : null);
  const OUTLINE_MS = 150;
  let headings = $state.raw<Heading[]>([]);

  function publish(next: Heading[]) {
    // Prose edits usually leave every heading in place. Keep the existing
    // tree and its DOM bindings when the outline hasn't changed.
    const prev = untrack(() => headings);
    if (prev.length === next.length && next.every((h, i) =>
      h.line === prev[i].line && h.level === prev[i].level && h.text === prev[i].text
    )) return;
    headings = next;
  }

  // Shown at once for a newly opened note, then debounced while typing.
  let outlined: typeof doc = null;
  $effect(() => {
    const d = doc;
    void d?.revision;
    void d?.status;
    if (!d) {
      outlined = null;
      headings = [];
      return;
    }
    const update = () => {
      outlined = d;
      if (d.status === "loading" || d.status === "error") {
        headings = [];
        return;
      }
      if (isNote(d.path)) {
        const view = editorFor(d.path);
        const fast = view ? outlineOfState(view.state) : null;
        if (fast) {
          publish(fast);
          return;
        }
      }
      publish(entriesOf(d.path, d.text()));
    };
    if (outlined !== d) {
      update();
      return;
    }
    const timer = setTimeout(update, OUTLINE_MS);
    return () => clearTimeout(timer);
  });

  function entriesOf(path: string, text: string) {
    if (isNote(path)) return outlineOf(text);
    return isTypeset(path) ? typesetOutline(path, text) : codeOutline(path, text);
  }

  const noteEntries = $derived(headings.map((h) => ({ level: h.level, text: h.text, at: h.line })));
</script>

<section class="outline" aria-label="Outline">
  {#if active && doc}
    <OutlineTree path={active} entries={noteEntries} here={doc.topLine ?? doc.cursorLine ?? null} onchoose={(i) => app.open(active, { line: headings[i].line })} />
  {:else if active && pdf}
    <PdfOutline nav={pdf} id={active} />
  {/if}
</section>

<style>
  .outline {
    display: flex;
    flex-direction: column;
    min-height: 0;
    flex: 1;
  }
</style>
