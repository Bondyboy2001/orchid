<script lang="ts">
  // The source editor: CodeMirror 6, sized for a phone (wrapped lines, big
  // touch targets, the system keyboard's own undo), themed from app.css.
  import { onDestroy, onMount } from "svelte";
  import { EditorState, type Extension } from "@codemirror/state";
  import { EditorView, drawSelection, highlightActiveLine, keymap } from "@codemirror/view";
  import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
  import { HighlightStyle, StreamLanguage, syntaxHighlighting, indentOnInput, bracketMatching } from "@codemirror/language";
  import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
  import { tags as t } from "@lezer/highlight";
  import type { View } from "./view";

  let { text, view, place, onchange }: {
    text: string;
    view: View;
    /** Go to this 0-based line; without one, only take the focus. */
    place: { line?: number } | null;
    onchange: (text: string) => void;
  } = $props();

  let host: HTMLDivElement;
  let editor = $state.raw<EditorView>();

  const highlight = HighlightStyle.define([
    { tag: t.heading1, fontSize: "1.45em", fontWeight: "700" },
    { tag: t.heading2, fontSize: "1.25em", fontWeight: "700" },
    { tag: t.heading3, fontSize: "1.1em", fontWeight: "650" },
    { tag: [t.heading4, t.heading5, t.heading6], fontWeight: "650" },
    { tag: t.strong, fontWeight: "700" },
    { tag: t.emphasis, fontStyle: "italic" },
    { tag: t.strikethrough, textDecoration: "line-through" },
    { tag: [t.link, t.url], color: "var(--accent)" },
    { tag: [t.monospace, t.processingInstruction], fontFamily: "var(--mono)", color: "var(--code)" },
    { tag: [t.meta, t.comment, t.quote], color: "var(--muted)" },
    { tag: [t.keyword, t.controlKeyword, t.definitionKeyword], color: "var(--kw)" },
    { tag: [t.string, t.special(t.string)], color: "var(--str)" },
    { tag: [t.number, t.bool, t.atom], color: "var(--num)" },
    { tag: [t.function(t.variableName), t.typeName, t.className], color: "var(--fn)" },
  ]);

  async function language(v: View): Promise<Extension> {
    switch (v) {
      case "markdown":
        return markdown({ base: markdownLanguage });
      case "latex": {
        const { stex } = await import("@codemirror/legacy-modes/mode/stex");
        return StreamLanguage.define(stex);
      }
      case "html": {
        const { xml } = await import("@codemirror/legacy-modes/mode/xml");
        return StreamLanguage.define(xml);
      }
      default:
        return [];
    }
  }

  const theme = EditorView.theme({
    "&": { height: "100%", fontSize: "var(--editor-size)", background: "transparent", color: "var(--text)" },
    ".cm-scroller": { fontFamily: "var(--editor-font)", lineHeight: "1.6", padding: "12px 0 40vh" },
    ".cm-content": { padding: "0 var(--gutter)", caretColor: "var(--accent)", maxWidth: "46rem", margin: "0 auto" },
    ".cm-line": { padding: "0" },
    ".cm-activeLine": { background: "transparent" },
    "&.cm-focused .cm-activeLine": { background: "var(--active-line)" },
    ".cm-selectionBackground, &.cm-focused .cm-selectionBackground": { background: "var(--selection) !important" },
    "&.cm-focused": { outline: "none" },
    ".cm-cursor": { borderLeftColor: "var(--accent)", borderLeftWidth: "2px" },
  });

  onMount(async () => {
    const lang = await language(view);
    editor = new EditorView({
      parent: host,
      state: EditorState.create({
        doc: text,
        extensions: [
          history(),
          drawSelection(),
          highlightActiveLine(),
          indentOnInput(),
          bracketMatching(),
          EditorView.lineWrapping,
          EditorView.contentAttributes.of({ autocapitalize: "sentences", autocorrect: view === "markdown" ? "on" : "off", spellcheck: view === "markdown" ? "true" : "false" }),
          keymap.of([...defaultKeymap, ...historyKeymap, indentWithTab]),
          syntaxHighlighting(highlight),
          theme,
          lang,
          EditorView.updateListener.of((u) => {
            if (u.docChanged) onchange(u.state.doc.toString());
          }),
        ],
      }),
    });
  });

  /** Replace the text (a newer version came from disk) without losing the place. */
  export function replace(next: string) {
    if (!editor || editor.state.doc.toString() === next) return;
    const head = Math.min(editor.state.selection.main.head, next.length);
    editor.dispatch({ changes: { from: 0, to: editor.state.doc.length, insert: next }, selection: { anchor: head } });
  }

  $effect(() => {
    if (!editor || !place) return;
    if (place.line === undefined) return editor.focus();
    const l = editor.state.doc.line(Math.min(place.line + 1, editor.state.doc.lines));
    editor.dispatch({ selection: { anchor: l.from }, effects: EditorView.scrollIntoView(l.from, { y: "center" }) });
  });

  onDestroy(() => editor?.destroy());
</script>

<div class="editor" bind:this={host}></div>

<style>
  .editor {
    height: 100%;
    overflow: hidden;
  }
</style>
