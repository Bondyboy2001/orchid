// Files dropped on the window from Finder (they arrive as paths, not DOM
// drop events): onto a note's text, they're copied into its attachment folder
// and linked at the drop point; onto the file tree, into the folder there;
// onto the copilot's composer, attached to the next message (left where they
// are); anywhere else, into the active note's attachment folder.
import { EditorView } from "@codemirror/view";
import type { Orchid } from "../app.svelte";
import { fileName, isNote } from "../paths";
import { errorMessage } from "../primitives/errorMessage";

export async function dropFiles(app: Orchid, paths: string[], at: { x: number; y: number }) {
  if (!app.vault.info || paths.length === 0) return;
  try {
    const el = document.elementFromPoint(at.x, at.y);
    if (el?.closest(".composer")) {
      void app.loadCopilot().then((c) => c.attach(paths));
      return;
    }
    const host = el?.closest<HTMLElement>(".editor[data-path]");
    const view = host && EditorView.findFromDOM(host.querySelector<HTMLElement>(".cm-editor") ?? host);
    const note = host?.dataset.path;
    // Not into a note in reading view: those files go to the attachment folder.
    if (view && note && isNote(note) && !view.state.readOnly) {
      // The links go where the files were dropped (the cursor moves there).
      const pos = view.posAtCoords(at) ?? view.state.selection.main.head;
      view.dispatch({ selection: { anchor: pos } });
      view.focus();
      await app.dropFiles(paths, { note });
      return;
    }
    const row = el?.closest<HTMLElement>("[data-drop-folder]");
    if (row) {
      await app.dropFiles(paths, { folder: row.dataset.dropFolder ?? "" });
      return;
    }
    const added = await app.dropFiles(paths, { folder: "" });
    if (added.length) app.notify(`Added ${added.length === 1 ? `“${fileName(added[0])}”` : `${added.length} files`} to the vault`);
  } catch (e) {
    app.notify(errorMessage(e));
  }
}
