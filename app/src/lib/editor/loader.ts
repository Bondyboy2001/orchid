// Memoized loader for the CodeMirror editor bundle. Once loaded, `editorBundle()`
// returns it synchronously so switching notes never flashes an `{#await}` fallback.
import { lazy } from "../lazy";

export type EditorBundle = typeof import("./bundle");

const bundle = lazy(() => import("./bundle"));

export const editorBundle = (): EditorBundle | null => bundle.value ?? null;

export const loadEditor = (): Promise<EditorBundle> => bundle.load();

export const notebookBundleLoaded = () => Boolean(bundle.value?.isNotebookBundleLoaded());

/** The editor and what runs notebooks, fetched side by side. */
export async function loadNotebook(): Promise<void> {
  const [editor] = await Promise.all([loadEditor(), import("./notebookBundle")]);
  await editor.loadNotebookBundle();
}

export function clearCachedEditorState() {
  bundle.value?.clearEditorStateCache();
}
