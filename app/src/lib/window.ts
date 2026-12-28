// Which window this page is in. The main window is Orchid's first; the shell
// gives each other one (`windows.rs`) its number and the file it opened with.

export interface OtherWindow {
  number: number;
  /** The file it opened with. */
  open: string;
}

/** This window, if it isn't the main one. */
export const otherWindow: OtherWindow | null = (globalThis as { __ORCHID_WINDOW__?: OtherWindow }).__ORCHID_WINDOW__ ?? null;

/** Where this window's run, cell and agent ids start: the shell runs them
 *  all, so two windows must never pick the same one. */
export const ID_BASE = (otherWindow?.number ?? 0) * 1_000_000;
