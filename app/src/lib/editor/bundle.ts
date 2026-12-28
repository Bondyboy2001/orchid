// Heavy editor runtime (CodeMirror + Lezer + Markdown preview/tables),
// loaded on demand when a text/note tab opens so non-note launches skip it.
export { default as Editor, clearEditorStateCache, forgetEditorState } from "./Editor.svelte";
export { EditorView } from "@codemirror/view";
export { insertCodeBlock } from "./fences";
export { flashRange } from "./flash";
export { isNotebookBundleLoaded, loadNotebookBundle, remeasureLines } from "./setup";
export { tableMenuAt } from "./livePreview";
export { headingTextAt } from "../state/outline";
