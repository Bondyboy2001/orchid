// What the app gives the PDF viewer, and what the viewer gives back: where
// the PDF comes from, where its annotations go, and a few of the app's own
// services. Orchid's host is ui/PdfPane.svelte. Part of the PDF module.

/** Where a PDF was being read. `top` and `left` are in PDF points on `page`
 *  (null: the page's top, or its left edge, for a host that knows only the
 *  page); `zoom` is pdf.js's scale value: a preset ("auto", "page-width", …)
 *  or a number as text; `wide`: how many times the pane's width it was
 *  zoomed in to by hand, 1 if no wider (see `refit`). */
export type PdfPlace = { page: number; top: number | null; left: number | null; zoom: string; wide?: number };

/** A PDF to store, and how many of its first bytes are those it was opened
 *  from (an incremental save only adds to them; 0 for one written anew). */
type PdfBytes = { bytes: Uint8Array; kept: number };

export interface PdfHost {
  /** The PDF, as pdf.js fetches it (range requests are used if the server
   *  takes them). */
  url: string;
  /** Its name, for messages ("Could not open …"). */
  name: string;
  /** How pdf.js loads it (e.g. fetch pages only as they're needed). */
  loading: { rangeChunkSize: number; disableAutoFetch: boolean; disableStream: boolean };
  /** Exact byte-range reader for native apps (avoids HTTP range clamps and
   *  stale WebView caching, and enables true range loading on macOS). */
  openRange?: (chunkSize: number) => Promise<{
    length: number;
    initialData: Uint8Array;
    read(begin: number, end: number): Promise<Uint8Array>;
  }>;
  /** What `openAhead` keeps this PDF under, if it's ever opened ahead. */
  aheadKey?: string;
  /** Wait for any write to this PDF already under way (e.g. a tab just
   *  closed) before reading it from `url`. */
  beforeOpen: () => Promise<void>;
  /** Report a flush promise started on unmount so immediate reopens wait for all queued saves. */
  onFlush: (done: Promise<void>) => void;
  /** Current write generation of this PDF at open time. */
  generation: () => number;
  /** Store the PDF with its annotations: `bytes` makes them (null when
   *  there's nothing to write after all). Resolves with a number that grows
   *  with each write to it (Orchid's other panes reload from it), or null. */
  save: (bytes: () => Promise<PdfBytes | null>) => Promise<number | null>;
  /** Told why a save failed, and null once one works. */
  onSaveError: (error: string | null) => void;
  /** Where it was last read, and to keep where it is now. `resume`: open
   *  there even over a green highlight (a tab back from the last session,
   *  or one shown before). */
  place: { get(): PdfPlace | null; set(place: PdfPlace): void; resume?: boolean };
  /** A passing message (the app's toast). */
  notify(message: string): void;
  /** Open a web link from the PDF. */
  openExternal(url: string): void;
  /** A link to page `page` (1-based) to paste into a note; the right-click
   *  menu offers to copy it. */
  pageLink(page: number): string;
  /** Text selected on page `page` as a quote to paste into a note (with its page link). */
  quote(text: string, page: number): string;
  /** More items for the selected text's right-click menu (Orchid's Ask
   *  Copilot, Add to notebook beside; read each time the menu shows), before Copy. */
  textActions: readonly { label: string; run(): unknown }[];
}

/** What the app can ask of a PDF view (see `PdfView`'s `handle`). */
export interface PdfHandle {
  /** Open find (⌘F). */
  open(): void;
  /** Next or previous match (⌘G, ⇧⌘G). */
  step(previous: boolean): void;
  /** Save annotations now rather than after the pause. */
  flush(): Promise<void>;
  /** The PDF is about to be deleted: drop annotations not yet saved (never
   *  write them), and wait for a save under way. */
  discard(): Promise<void>;
  /** The delete failed after `discard`: save annotations again. */
  keep(): void;
  /** Another view of the same PDF wrote `bytes` as its `generation`th
   *  write: show them, so this view's next save keeps those annotations
   *  (unless it already shows a later write). */
  fileChanged(bytes: Uint8Array, generation: number): void;
  /** A sidebar's edge is being dragged: the pages follow the pane without
   *  being laid out again until `ms` after the last move. */
  hold(ms: number): void;
  /** The page showing (1-based). */
  page(): number;
  /** Scroll to page `n` (1-based). */
  goTo(n: number): void;
  /** Each page's text (index 0 is page 1), for finding where something is printed. */
  pageTexts(): Promise<string[]>;
  /** The text last selected in it, or null. */
  selection(): string | null;
  /** All its text, page by page. */
  text(): Promise<string>;
  /** How many highlights and drawings it has that Orchid can delete. */
  annotationCount(): Promise<number>;
  /** Delete every highlight and drawing (other apps' annotations stay) and
   *  save; Undo doesn't bring them back. */
  clearAnnotations(): Promise<void>;
}
