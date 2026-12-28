// Editors on screen, so app commands (menu items, the palette) can act on the
// one in use: find and replace, focusing the text after editing the title.
import type { EditorView } from "@codemirror/view";

const editors = new Map<EditorView, { path: () => string; focusedAt: number }>();

/** Have every open editor measure its lines again (e.g. text size changed),
 *  without reconfiguring state or rebuilding live-preview decorations. */
export function measureEditors() {
  for (const view of editors.keys()) {
    (view as unknown as { viewState?: { mustMeasureContent: boolean } }).viewState &&
      ((view as unknown as { viewState: { mustMeasureContent: boolean } }).viewState.mustMeasureContent = true);
    view.requestMeasure();
  }
}
let focusSeq = 0;
/** Those waiting for an editor to show a file. */
const waiting = new Set<{ path: string; found: (view: EditorView | null) => void }>();

const historyListeners = new Map<string, Set<() => void>>();

export function watchHistory(path: string, refresh: () => void) {
  const listeners = historyListeners.get(path) ?? new Set<() => void>();
  historyListeners.set(path, listeners);
  listeners.add(refresh);
  refresh();
  return () => {
    listeners.delete(refresh);
    if (!listeners.size) historyListeners.delete(path);
  };
}

export function historyChanged(view: EditorView) {
  if (!historyListeners.size) return;
  const entry = editors.get(view);
  if (!entry) return;
  historyListeners.get(entry.path())?.forEach((refresh) => refresh());
}

/** Track `view` (showing the note `path()`); returns the function that stops. */
export function trackEditor(view: EditorView, path: () => string): () => void {
  const entry = { path, focusedAt: 0 };
  editors.set(view, entry);
  // Focus anywhere in the editor counts, its find panel included.
  const focused = () => {
    entry.focusedAt = ++focusSeq;
    historyChanged(view);
  };
  historyChanged(view);
  view.dom.addEventListener("focusin", focused);
  for (const wait of waiting) if (wait.path === path()) wait.found(view);
  return () => {
    view.dom.removeEventListener("focusin", focused);
    if (editors.delete(view) && historyListeners.size) historyListeners.get(path())?.forEach((refresh) => refresh());
  };
}

/** Give focus back to `el`, which had it. An editor takes it through its view:
 *  focused alone, WebKit puts the text's caret elsewhere for a moment, which
 *  the editor could take for a move, so the caret jumped to the note's start. */
export function giveFocusBack(el: HTMLElement) {
  for (const view of editors.keys()) if (view.contentDOM === el) return view.focus();
  el.focus({ preventScroll: true });
}

/** The most recently focused editor showing `path`, if any. */
export function editorFor(path: string): EditorView | null {
  let best: EditorView | null = null;
  let at = -1;
  for (const [view, entry] of editors) {
    if (entry.path() === path && entry.focusedAt > at) {
      best = view;
      at = entry.focusedAt;
    }
  }
  return best;
}

/** The editor showing `path`, once there is one; null after `ms` without. */
export function whenEditor(path: string, ms: number): Promise<EditorView | null> {
  const open = editorFor(path);
  if (open) return Promise.resolve(open);
  return new Promise((resolve) => {
    const wait = {
      path,
      found(view: EditorView | null) {
        clearTimeout(timer);
        waiting.delete(wait);
        resolve(view);
      },
    };
    const timer = setTimeout(() => wait.found(null), ms);
    waiting.add(wait);
  });
}
