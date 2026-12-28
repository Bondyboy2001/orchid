import type { EditorView } from "@codemirror/view";
import { ensureSearch } from "./setup";

export type FindAction = "find" | "replace" | "next" | "previous";

/** Find (and replace) in `view`, as the Edit menu's Find items do. */
export async function find(view: EditorView, action: FindAction) {
  const { findPanel, cmSearch } = await ensureSearch(view);
  if (action === "next") cmSearch.findNext(view);
  else if (action === "previous") cmSearch.findPrevious(view);
  else if (action === "replace") findPanel.openReplace(view);
  else cmSearch.openSearchPanel(view);
}
