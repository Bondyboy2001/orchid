<script lang="ts" module>
  /** Each PDF view's pdf.js editing, and the element it shows in. */
  const viewOf = new WeakMap<object, HTMLElement>();
</script>

<script lang="ts">
  // A PDF in a tab, drawn by pdf.js. The toolbar has the page box, undo and
  // redo (buttons only: pdf.js's ⌘Z is taken out), five tools (select,
  // highlight text, highlight freehand, draw, erase) with the tool's five
  // colours and a thickness and opacity pop-up, and zoom; clicking a
  // highlight or drawing selects it to recolour or delete, and right-clicking
  // one offers its colours and Delete; a fill along the top of the pages
  // shows how far through you are. Find opens with ⌘F. Highlights are
  // pdf.js's own and are saved into the PDF a moment after each change, so
  // other readers show them too. Web links in the PDF open in the browser.
  // The sidebar's Outline and Annotations panels list its bookmarks and
  // annotations (see `PdfNav`).
  import { flushSync, onMount, untrack } from "svelte";
  import { annotationIdAt, errorText, ANNOTATION_COLORS, HIGHLIGHT_THICKNESSES, annotationColorOf, kindOf, nearestLevel, highlightColorsOption, OPACITIES, pageFromLabelInput, pageLabelOf, usableLabels, PEN_THICKNESSES, quadBoxes, uncoveredBoxes, zoomStep, type PageAnnotation, type PageBox, type PdfAnnotation, type PdfOutlineItem } from "./model";
  import { ZOOM_MODES } from "./zoomModes";
  import type { PdfHandle, PdfHost, PdfPlace } from "./host";
  import Icon from "./Icon.svelte";
  import Slider from "../primitives/Slider.svelte";
  import { linesText, rangesByLayer, selectedLines } from "./copyText";
  import ContextMenu from "../primitives/ContextMenu.svelte";
  import { runMenuItem } from "../primitives/menu";
  import { focusMenu, menuKeys } from "../primitives/menuKeys";
  import { PdfNav } from "./nav.svelte";
  import FindBar from "./FindBar.svelte";
  import { findMarks, type MarkedPage } from "./findMarks";
  import { formulaCopy } from "./formulas";
  import { drawnWidths } from "./letterWidths";
  import { type EditorManager, type Highlight, type HighlightClass, type PdfPage, SAVE_MS, savedSettings, type Tool, TOOLS, TOOLS_KEY } from "./tools";
  import { annotationReader, loadPdfjs, MAX_PAGE_PIXELS, openingHighlightOf, openPdf, openRanged, outlineOf, pagesOf, takeAhead, textOf, VIEWED, withoutOrchidAnnotations } from "./pdfjs";
  import { startFreehand } from "./pdfFreehand";
  import { pinchZoom } from "./pinch";

  type Viewer = import("pdfjs-dist/web/pdf_viewer.mjs").PDFViewer;
  type Links = import("pdfjs-dist/web/pdf_viewer.mjs").PDFLinkService;
  type Bus = import("pdfjs-dist/web/pdf_viewer.mjs").EventBus;
  type Doc = import("pdfjs-dist").PDFDocumentProxy;
  type Lib = typeof import("pdfjs-dist");

  /** `host`: the app showing it (where the PDF comes from and its
   *  annotations go); `page`: go there rather than where it was last read. */
  let { host, page, active = true, focused = active }: { host: PdfHost; page?: number; active?: boolean; /** Its pane is the active one: Select all is for it. */ focused?: boolean } = $props();

  const kept = savedSettings();

  let container: HTMLDivElement;
  let stage: HTMLDivElement;
  /** pdf.js's box of pages, in `container`. */
  let pagesBox: HTMLDivElement;
  let viewer: Viewer | null = null;
  type DocCaret = import("textglide").DocCaret;
  let textglide: import("textglide").TextglideAttachment | null = null;
  let visiblePages: readonly { id: number }[] = [];
  let links: Links | null = null;
  let bus: Bus | null = null;
  let lib: Lib | null = null;
  let doc: Doc | null = null;
  /** pdf.js's highlight editor, to select, let go of and delete highlights. */
  let editor: EditorManager | null = null;
  let pages = $state(0);
  let current = $state(1);
  let pageText = $state("1");
  /** Its printed page labels, when it has any ("iv", "42"): the page box shows and takes these. */
  let labels = $state.raw<string[] | null>(null);
  let scale = $state(1);
  /** pdf.js's preset ("auto", "page-fit", …) or the scale as text. */
  let scaleValue = $state("page-width");
  /** The zoom the reader chose: a set one shows smaller while the pane is
   *  too narrow for the page (see `refit`). */
  let wanted = "page-width";
  /** How many times the zoom that fits the pane's width the reader zoomed
   *  in to by hand (− +, a pinch); 1 if not past it. The page keeps that
   *  much over the pane as the pane changes size. */
  let over = 1;
  let byHand = false;
  let refitting = false;
  /** Where the reader is, once the PDF has been put where it was last read;
   *  kept for next time a moment after scrolling stops, and on closing. */
  let place: PdfPlace | null = null;
  let placeTimer: ReturnType<typeof setTimeout> | undefined;
  function rememberPlace() {
    clearTimeout(placeTimer);
    if (place) host.place.set(place);
  }
  let error = $state<string | null>(null);
  let findOpen = $state(false);
  let query = $state("");
  let matches = $state<{ current: number; total: number } | null>(null);
  let findBar = $state<{ focus(): void } | null>(null);
  let matchCase = $state(false);
  let wholeWord = $state(false);
  let zoomOpen = $state(false);
  let toolbar: HTMLDivElement;
  /** How far the toolbar is folded to fit its row: 0 shows everything;
   *  1 folds the colours into one dot and "of 12" into "/12"; 2 tightens the spacing;
   *  3 narrows the chips and drops the page count;
   *  4 drops the previous and next page buttons;
   *  5 to 9 move whole groups into the More menu, least used first: zoom,
   *  thickness and opacity, colour, undo and redo, then the tools. */
  let fold = $state(0);
  const FOLDS = 9;
  /** The More menu (what the toolbar has folded away) is open. */
  let moreOpen = $state(false);
  let moreButton = $state<HTMLButtonElement | null>(null);
  /** The colour button's swatches are open (a narrow pane's colours). */
  let colourOpen = $state(false);
  /** The thickness and opacity sliders are open. */
  let strokeOpen = $state(false);
  let zoomButton = $state<HTMLButtonElement | null>(null);
  /** pdf.js's highlight editor is ready (it starts once the first page is in). */
  let editing = $state(false);
  /** Whether pdf.js has a change to undo, or an undone one to redo. */
  let canUndo = $state(false);
  let canRedo = $state(false);
  let tool = $state<Tool>("select");
  /** The colour new highlights get. */
  let color = $state(kept.highlight.color);
  /** A highlight is selected, and the colour pdf.js last reported for it. */
  let hasSelection = $state(false);
  let selectedColor = $state<string | null>(null);
  /** How thick freehand highlights are drawn (pdf.js's units) and how
   *  opaque new highlights are; and the selected highlight's, which only a
   *  freehand one has a thickness for. */
  let thickness = $state(kept.highlight.thickness);
  let opacity = $state(kept.highlight.opacity);
  /** The pen's: new drawings' colour, thickness and opacity. */
  let penColor = $state(kept.draw.color);
  let penThickness = $state(kept.draw.thickness);
  let penOpacity = $state(kept.draw.opacity);
  let selectedThickness = $state<number | null>(null);
  let selectedOpacity = $state<number | null>(null);
  let selectedFree = $state(false);
  /** The selected annotation is a drawing. */
  let selectedInk = $state(false);
  /** A pen stroke is being drawn: it becomes a drawing of its own when it ends. */
  let stroking = false;
  /** pdf.js's highlight class, once pdf.js hands it over. */
  let highlighter: HighlightClass | null = null;
  /** The last click was on a highlight. pdf.js also selects each highlight
   *  it makes, but a colour picked then is meant for the next one. */
  let clickedHighlight = $state(false);
  /** A highlight clicked with the select tool is being edited: letting go of
   *  it goes back to selecting. */
  let backToSelect = false;
  /** The highlights on the pages when the pointer last went down, and whether
   *  a highlight was then picked to edit: one selected that is in neither was
   *  just made, and pdf.js's selecting it (outline and bin) is let go. */
  let beforePress = new Set<string>();
  let pickedToEdit = false;
  /** The editing mode last asked of pdf.js that it hasn't reported
   *  reaching. Leaving NONE takes it a moment (the pages are drawn again
   *  first); until then it reports the old mode, and ignores being asked for
   *  that one. */
  let askedMode: number | null = null;
  /** Highlights saved in the file to delete once pdf.js has made them
   *  editable, by id: those the eraser touched just after it was picked up
   *  or as their page came into view, and those deleted from the sidebar.
   *  Each with what to do if pdf.js stops editing first. */
  const toErase = new Map<string, () => void>();
  /** Each page's annotations in the file, read once as it's first drawn
   *  (pdf.js asks its worker, and goes through the page's text, every time):
   *  as they're read, and once they are. */
  const reading = new WeakMap<PdfPage, Promise<PageAnnotation[]>>();
  const fileAnnotations = new WeakMap<PdfPage, PageAnnotation[]>();

  /** A swatch would recolour the selected highlight or drawing. */
  const recolouring = $derived(hasSelection && clickedHighlight);
  /** The toolbar is the pen's: drawing, or a drawing selected. */
  const inking = $derived(recolouring ? selectedInk : tool === "draw");
  const levels = $derived(inking ? PEN_THICKNESSES : HIGHLIGHT_THICKNESSES);
  const shownColor = $derived((recolouring && selectedColor) || (inking ? penColor : color));
  const shownThickness = $derived((recolouring && selectedThickness) || (inking ? penThickness : thickness));
  const shownOpacity = $derived((recolouring && selectedOpacity) || (inking ? penOpacity : opacity));
  /** The sliders' stops for them. */
  const thick = $derived(nearestLevel(levels, shownThickness));
  const opaque = $derived(nearestLevel(OPACITIES, shownOpacity));
  /** A text highlight has no thickness of its own: it follows the text. */
  const fixedThickness = $derived(recolouring && !selectedFree && !selectedInk);
  const findStatus = $derived(
    !query.trim() || !matches ? "" : matches.total === 0 ? "No matches" : `${matches.current} of ${matches.total}`,
  );

  // Highlights reach the file through a chain of saves, so two never overlap.
  // `saved` is pdf.js's hash of the highlights the file last got.
  let saved = "";
  let saving: Promise<void> = Promise.resolve();
  let activeSaves = 0;
  let docLength: number | null = null;
  let rangeFailure: Promise<never> | null = null;
  let saveTimer: ReturnType<typeof setTimeout> | undefined;
  /** The file is being deleted: highlights are no longer saved. */
  let gone = false;
  /** The latest write to the file (counted per file, see `writePdf`) that
   *  the document showing has: this view's own, or one it reloaded. */
  let generation = 0;
  /** A newer write that arrived while the initial document was still loading. */
  let pendingReload: { bytes: Uint8Array; written: number } | null = null;
  let closed = false;
  /** Destroying the loading task frees the document and its worker. */
  let task: { destroy(): Promise<void> } | null = null;
  /** Where to put the reader once a reloaded document is laid out. */
  let reloadedAt: PdfPlace | null = null;

  /** The text last selected on the page: kept when the selection moves out
   *  (to the copilot's message box, say), so it can go with the message. */
  let selected = $state<string | null>(null);
  /** The document's text, worked out once when the copilot first asks. */
  let text: Promise<string> | null = null;
  let gotDoc!: (d: Doc) => void;
  let noDoc!: (e: unknown) => void;
  const docReady = new Promise<Doc>((resolve, reject) => ((gotDoc = resolve), (noDoc = reject)));
  docReady.catch(() => {});

  /** What the app's panels show of it and ask of it (outline, pages, annotations). */
  export const nav = new PdfNav({ goToOutline, goToAnnotation, deleteAnnotation });
  let readAnnotations: (() => Promise<PdfAnnotation[]>) | null = null;
  let annotationsTimer: ReturnType<typeof setTimeout> | undefined;
  let annotationsRun = 0;
  /** What the list was read from: the reader, and the edits' hash then. */
  let listed: { from: () => Promise<PdfAnnotation[]>; hash: string } | null = null;
  /** Wait this long after a change before listing the annotations again. */
  const ANNOTATIONS_MS = 300;

  /** The selected text's right-click menu, and the page it was opened on. */
  let textMenu = $state<{ x: number; y: number; page: number } | null>(null);
  /** The right-click menu over a highlight or drawing, which it selects:
   *  its colours and Delete. */
  let annotMenu = $state<{ x: number; y: number; back: HTMLElement } | null>(null);
  /** The selection as the right button went down, for the menu. */
  let pressed: { range: Range; anchor: DocCaret; focus: DocCaret } | null = null;
  function selectionAtPress(e: PointerEvent) {
    const whole = e.button === 2 || e.ctrlKey ? textglide?.controller.getSelection() : null;
    const s = document.getSelection();
    pressed = whole && s && !s.isCollapsed ? { range: s.getRangeAt(0).cloneRange(), anchor: whole.anchor, focus: whole.focus } : null;
  }
  /** WebKit selects the word right-clicked, even in a selection when that
   *  runs over from an earlier page: pressed inside it, it's put back. */
  function keepPressedSelection(e: MouseEvent) {
    const was = pressed;
    pressed = null;
    const at = was && document.caretRangeFromPoint(e.clientX, e.clientY);
    if (!at || !container.contains(at.startContainer) || !was.range.isPointInRange(at.startContainer, at.startOffset)) return;
    // Select all may have reached the PDF's last page since the press: that is
    // what's put back then, not the part of it selected at the press.
    const now = textglide?.controller.getSelection();
    const grown = now && now.anchor.page === was.anchor.page && now.focus.page > was.focus.page;
    const back = grown ? now : was;
    textglide?.controller.setSelection(back.anchor, back.focus);
  }
  function openTextMenu(e: MouseEvent) {
    keepPressedSelection(e);
    // With the select tool, text selected there is what's clicked, highlighted or not.
    const s0 = document.getSelection();
    const onText = tool === "select" && !!selected && !!s0 && !s0.isCollapsed && !!container?.contains(s0.anchorNode);
    const hit = editing && tool !== "erase" && !onText ? highlightAt(e.clientX, e.clientY) : null;
    if (hit) {
      e.preventDefault();
      // pdf.js won't select a highlight while there's text selected.
      document.getSelection()?.empty();
      editAnnotation(hit.uid, hit.ink);
      annotMenu = { x: e.clientX, y: e.clientY, back: container };
      return;
    }
    const s = document.getSelection();
    if (!selected || !s || s.isCollapsed || !container?.contains(s.anchorNode)) return; // the system's own menu
    e.preventDefault();
    // The page right-clicked (between pages, the one being read).
    const on = (e.target as Element | null)?.closest?.<HTMLElement>(".page[data-page-number]");
    textMenu = { x: e.clientX, y: e.clientY, page: Number(on?.dataset.pageNumber) || current };
  }
  function copyPageLink(page: number) {
    runText(() => navigator.clipboard.writeText(host.pageLink(page)));
  }
  /** The selected text as a Markdown quote with its page link under it. */
  function copyQuote(page: number) {
    if (textglide?.controller.isLoading()) return runText(() => copyWhole((text) => host.quote(text, page)));
    const text = codeText() ?? textglide?.controller.getSelection()?.text ?? document.getSelection()?.toString() ?? selected;
    if (text?.trim()) runText(() => navigator.clipboard.writeText(host.quote(text, page)));
  }
  /** Whether the selection takes in pages that aren't drawn. */
  const selectionBeyondDrawn = () =>
    !!textglide?.controller.getSelection()?.pages.some((p) => !container.querySelector(`.page[data-page-number="${p.page}"] .textLayer`));
  /** The selection with code's indentation and blank lines put back (null
   *  when it has none, or some of its pages aren't drawn and so can't be
   *  read from the page: the text as selected). */
  function codeText() {
    if (container && selectionBeyondDrawn()) return null;
    const s = document.getSelection();
    const lines = s && container && selectedLines(s, container);
    return lines ? linesText(lines) : null;
  }
  /** ⌘C on selected code copies it indented (runs on window capture before
   *  textglide's document capture handler). */
  function onCopy(e: ClipboardEvent) {
    if (!active || !container) return;
    if (!container.contains(e.target as Node)) {
      const s = document.getSelection();
      if (!s?.anchorNode || !container.contains(s.anchorNode)) return;
    }
    if (textglide?.controller.isLoading() && !editable(e.target) && !editable(document.activeElement)) {
      e.preventDefault();
      e.stopPropagation();
      void copyWhole();
      return;
    }
    const text = codeText();
    if (text === null || !e.clipboardData) return;
    e.preventDefault();
    e.stopPropagation();
    e.clipboardData.setData("text/plain", text);
  }
  const editable = (el: EventTarget | null) => el instanceof HTMLElement && (el.isContentEditable || el.matches("input, textarea"));
  let copies = 0;
  /** Copy the selected text, put through `as`, once all of its pages are
   *  read. The clipboard is asked for at once and given the text later:
   *  WebKit refuses a copy that starts long after the key was pressed. */
  async function copyWhole(as: (text: string) => string = (text) => text) {
    const controller = textglide?.controller;
    if (!controller) return;
    const copy = ++copies;
    const change = controller.changes();
    let failure = "Couldn't use the clipboard";
    let unread = 0;
    let told = false;
    const slow = setTimeout(() => {
      if (copy !== copies) return;
      told = true;
      host.notify("Copying…");
    }, 1000);
    const read = async () => {
      const text = await withWholeSelection(() => {
        if (controller.changes() !== change) return null;
        unread = controller.getSelection()?.incompletePages.length ?? 0;
        return codeText() ?? controller.getSelection()?.text;
      });
      if (typeof text === "string" && text) return new Blob([as(text)], { type: "text/plain" });
      failure = closed ? "Nothing copied: the PDF was closed" : "Nothing copied: the selection changed";
      throw new Error(failure);
    };
    try {
      await navigator.clipboard.write([new ClipboardItem({ "text/plain": read() })]);
      if (copy !== copies) return;
      if (unread) host.notify(`Copied without ${unread} ${unread === 1 ? "page" : "pages"} that couldn't be read`);
      else if (told) host.notify("Copied");
    } catch {
      // Copying again takes over from this one.
      if (copy === copies) host.notify(failure);
    } finally {
      clearTimeout(slow);
    }
  }
  /** Run `action` once the text of every page selected has been read (a
   *  book's takes a moment after Select all). */
  function withWholeSelection(action: () => unknown): unknown {
    const reading = () => !!textglide?.controller.isLoading();
    if (!reading()) return action();
    return new Promise<void>((resolve) => {
      const until = performance.now() + 60_000;
      const timer = setInterval(() => {
        if (!closed && reading() && performance.now() < until) return;
        clearInterval(timer);
        resolve();
      }, 50);
    }).then(() => (closed ? undefined : action()));
  }
  function runText(action: () => unknown) {
    runMenuItem(() => (textMenu = null), action, () => host.notify("Couldn't use the clipboard"));
  }

  function onSelectionChange() {
    const s = document.getSelection();
    if (!s || !s.anchorNode || !container?.contains(s.anchorNode)) return;
    selected = s.isCollapsed ? null : s.toString().trim() || null;
  }

  /** What the app asks of this view (find, save now, its text…). */
  export const handle: PdfHandle = {
    open: openFind,
    step: (previous) => find("again", previous),
    flush,
    discard,
    keep,
    fileChanged: (bytes, written) => void runQueued(() => reload(bytes, written)),
    hold,
    page: () => current,
    goTo: (n) => goTo(Math.min(Math.max(1, Math.round(n)), pages || 1)),
    pageTexts: () => (pageTexts ??= pagesNow()),
    // The page's own selection stops at the pages drawn; textglide's doesn't.
    selection: () => selected && (textglide?.controller.getSelection()?.text.trim() || selected),
    text: () => (text ??= textNow()),
    annotationCount,
    clearAnnotations,
  };

  let pageTexts: Promise<string[]> | null = null;
  /** Each page's text, for finding where something is printed. */
  function pagesNow(): Promise<string[]> {
    const job = docReady.then(() => pagesOf(doc!));
    job.catch(() => {
      if (pageTexts === job) pageTexts = null;
    });
    return job;
  }

  /** The text of the document showing now (another pane's save replaces
   *  it); not kept if it fails, so the next ask tries again. */
  function textNow(): Promise<string> {
    const job = docReady.then(() => textOf(doc!, (pageTexts ??= pagesNow())));
    job.catch(() => {
      if (text === job) text = null;
    });
    return job;
  }

  onMount(() => {
    window.addEventListener("copy", onCopy, true);
    let outlineTimer: ReturnType<typeof setTimeout> | undefined;
    void (async () => {
      try {
        const { lib: pdfjs, viewer: V, textglide: TG } = await loadPdfjs();
        if (closed) return;
        lib = pdfjs;
        const eventBus = new V.EventBus();
        const linkService = new V.PDFLinkService({ eventBus });
        // Searched at each key, as a note's find panel is (pdf.js waits 250 ms).
        const findController = new V.PDFFindController({ eventBus, linkService, delay: 0 });
        const pdfViewer = new V.PDFViewer({
          container,
          eventBus,
          linkService,
          findController,
          maxCanvasPixels: MAX_PAGE_PIXELS,
          annotationEditorMode: pdfjs.AnnotationEditorType.NONE,
          annotationEditorHighlightColors: highlightColorsOption(),
        });
        linkService.setViewer(pdfViewer);
        textglide = TG.attachTextglide(pdfViewer, {
          letterWidths: (page) => drawnWidths(page, pdfjs.OPS),
          textWriter: formulaCopy((n) => pdfViewer.pdfDocument?.getPage(n)),
          // A line highlighted near the pane's edge doesn't creep: only a
          // drag out of the pane scrolls it.
          edgeZonePx: () => (tool === "text" ? 0 : 20),
          shouldIgnoreTarget: (target) => {
            if ((tool !== "select" && tool !== "text") || stroking || (hasSelection && clickedHighlight) || annotMenu || textMenu) return true;
            return (
              target instanceof Element &&
              target.closest(".annotationEditorLayer .highlightEditor.selectedEditor, .annotationEditorLayer .inkEditor.selectedEditor") !== null
            );
          },
          onComplete: (sel) => {
            if (sel?.text) selected = sel.text.trim() || null;
          },
          onClear: () => {
            selected = null;
          },
        });
        links = linkService;
        // A link's page wins; otherwise the PDF opens at its last green
        // highlight, or where it was last read.
        let opening: Promise<PdfAnnotation | null> = Promise.resolve(null);
        eventBus.on("updateviewarea", (e: { visiblePages: readonly { id: number }[] }) => {
          visiblePages = e.visiblePages;
          clearTimeout(settledTimer);
          settledTimer = setTimeout(dropFarPages, SETTLED_AFTER);
        });
        eventBus.on("pagesinit", async () => {
          // The same file, reloaded (another pane saved it): stay put.
          if (reloadedAt) {
            const { page: pageNumber, top, left, zoom, wide } = reloadedAt;
            reloadedAt = null;
            reopenZoom(zoom, wide);
            pdfViewer.scrollPageIntoView({ pageNumber, destArray: [null, { name: "XYZ" }, left, top, null], allowNegativeOffset: true });
            return;
          }
          const saved = page ? null : host.place.get();
          // pdf.js draws the pages in view straight after this: page 1, which
          // the PDF rarely opens at. Nothing is drawn until it's placed.
          pdfViewer.update = () => {};
          // Yield one microtask when jumping to an explicit/resumed page so pane
          // placement settles (e2e "dragging the line between two PDF panes"),
          // without blocking page-1 render on a full-PDF annotation scan.
          const needBookmark = !page && !host.place.resume;
          const highlight = needBookmark
            ? await Promise.race([
                opening.catch(() => null),
                new Promise<PdfAnnotation | null>((r) => setTimeout(() => r(null), 80)),
              ])
            : (await Promise.resolve(), null);
          // pdf.js's own `update` again, once placed.
          const placed = () => delete (pdfViewer as { update?: unknown }).update;
          if (closed) return void placed();
          reopenZoom(saved?.zoom ?? "page-width", saved?.wide);
          if (page) pdfViewer.currentPageNumber = Math.min(page, pdfViewer.pagesCount);
          else if (highlight) goToAnnotation(highlight);
          else if (saved) {
            const pageNumber = Math.min(saved.page, pdfViewer.pagesCount);
            pdfViewer.scrollPageIntoView({ pageNumber, destArray: [null, { name: "XYZ" }, saved.left, saved.top, null], allowNegativeOffset: true });
          }
          placed();
          pdfViewer.update();
          // Only now: earlier moves are pdf.js laying out page 1.
          eventBus.on("updateviewarea", (e: { location?: { pageNumber: number; top: number; left: number } }) => {
            if (!e.location) return;
            const { pageNumber, top, left } = e.location;
            place = { page: pageNumber, top, left, zoom: wanted, wide: over };
            clearTimeout(placeTimer);
            placeTimer = setTimeout(rememberPlace, 500);
          });
        });
        eventBus.on("pagechanging", (e: { pageNumber: number }) => {
          current = e.pageNumber;
          nav.page = e.pageNumber;
          pageText = pageLabelOf(labels, e.pageNumber);
        });
        eventBus.on("scalechanging", (e: { scale: number; presetValue?: string }) => {
          scale = e.scale;
          // A refit of a fitted mode keeps the mode's name: pdf.js reports
          // the number it came to.
          const fitted = refitting && wanted !== "page-actual" && ZOOM_MODES.some((m) => m.value === wanted);
          scaleValue = fitted ? wanted : (e.presetValue ?? String(e.scale));
          if (refitting) return;
          wanted = scaleValue;
          over = byHand && e.scale > fitScale() + 0.005 ? e.scale / fitScale() : 1;
        });
        const counted = (e: { matchesCount: { current: number; total: number } }) => (matches = e.matchesCount);
        const placeMarks = findMarks(pdfjs.OPS);
        const marked = (index: number) => placeMarks(pdfViewer.getPageView(index) as MarkedPage | undefined);
        eventBus.on("updatetextlayermatches", (e: { pageIndex: number }) => {
          if (e.pageIndex >= 0) return marked(e.pageIndex);
          for (let i = 0; i < pdfViewer.pagesCount; i++) marked(i);
        });
        eventBus.on("textlayerrendered", (e: { pageNumber: number }) => marked(e.pageNumber - 1));
        eventBus.on("updatefindmatchescount", counted);
        eventBus.on("updatefindcontrolstate", counted);
        eventBus.on("annotationeditoruimanager", (e: { uiManager: EditorManager }) => {
          editor = e.uiManager;
          editing = true;
          viewOf.set(editor, container);
          trimKeys(editor);
          keepOffHighlighted(editor);
          highlightEachPage(editor);
          // The highlight class is only handed to the manager.
          const register = editor.registerEditorTypes.bind(editor);
          editor.registerEditorTypes = (types) => {
            // No stamp editor: it alone turns a pasted or dropped image into
            // an image on the page, and Orchid has no image tool.
            types = types.filter((t) => t._editorType !== pdfjs.AnnotationEditorType.STAMP);
            for (const t of types) focusWithoutScrolling(t);
            register(types);
            if (highlighter) return;
            highlighter = types.find((t) => t._editorType === pdfjs.AnnotationEditorType.HIGHLIGHT) ?? null;
            setDefaultOpacity(opacity);
            sendThickness(thickness);
            sendPen();
          };
        });
        eventBus.on("editingstateschanged", (e: { details: { hasSomethingToUndo?: boolean; hasSomethingToRedo?: boolean } }) => {
          canUndo = !!e.details.hasSomethingToUndo;
          canRedo = !!e.details.hasSomethingToRedo;
        });
        // A new tool starts with the toolbar's colour, thickness and opacity.
        eventBus.on("annotationeditormodechanged", (e: { mode: number }) => {
          sendColor(color);
          sendThickness(thickness);
          setDefaultOpacity(opacity);
          if (e.mode === askedMode) askedMode = null;
          // Highlights pdf.js kept over the page are shown by themselves.
          uncover((c) => !!c.of?.isConnected);
          // A tool was picked while pdf.js was still switching to the last one.
          if (askedMode === null && e.mode !== modeFor(tool)) setMode(modeFor(tool));
          else if (askedMode === null && toHighlight) highlightNow();
        });
        // A page's saved highlights have been made editable.
        eventBus.on("editorsrendered", (e: { pageNumber: number }) => {
          uncover((c) => c.page === e.pageNumber && !c.of);
          eraseTouched();
        });
        let outlineStarted = false;
        const startOutline = () => {
          if (outlineStarted || closed || !doc) return;
          outlineStarted = true;
          clearTimeout(outlineTimer);
          outlineOf(doc).then(
            (outline) => !closed && (nav.outline = outline),
            () => !closed && (nav.outline = []),
          );
          void refreshAnnotations();
        };
        eventBus.on("pagerendered", (e: { pageNumber: number }) => {
          uncover((c) => c.page === e.pageNumber && !!c.of);
          const pdfPage = pdfViewer.getPageView(e.pageNumber - 1)?.pdfPage;
          if (pdfPage) void annotationsOn(pdfPage);
          // Let the initial visible page paint before resolving hundreds of
          // outline destinations on the single shared pdf.js worker.
          startOutline();
        });
        // pdf.js asks to edit a highlight saved in the file (a double click on it).
        eventBus.on("switchannotationeditormode", (e: { mode?: number; editId?: string | null }) => {
          if (e.editId) editAnnotation(e.editId, e.mode === pdfjs.AnnotationEditorType.INK);
        });
        // Selecting a highlight shows its colour, thickness and opacity; the
        // toolbar then changes them.
        eventBus.on("annotationeditorparamschanged", (e: { details: [number, unknown][] }) => {
          const P = pdfjs.AnnotationEditorParamsType;
          for (const [type, value] of e.details) {
            if ((type === P.HIGHLIGHT_COLOR || type === P.INK_COLOR) && typeof value === "string") {
              selectedColor = annotationColorOf(value)?.hex ?? value;
              selectedInk = type === P.INK_COLOR;
            } else if (type === P.HIGHLIGHT_THICKNESS && typeof value === "number") selectedThickness = value;
            else if (type === P.HIGHLIGHT_FREE) selectedFree = !!value;
            else if (type === P.INK_THICKNESS && typeof value === "number") selectedThickness = value;
          }
          selectedOpacity = editor?.firstSelectedEditor?.opacity ?? null;
          letGoOfNew();
        });
        eventBus.on("editingstateschanged", (e: { details: { hasSelectedEditor?: boolean } }) => {
          const had = hasSelection;
          hasSelection = e.details.hasSelectedEditor ?? false;
          letGoOfNew();
          // A colour picked while a highlight was selected only reached that
          // one; new highlights get it from here on.
          // pdf.js can say so just before it lets go: sent then, the colour
          // would change that highlight (and undo would only take that back).
          if (had && !hasSelection) queueMicrotask(() => !closed && !editor?.firstSelectedEditor && sendColor(color));
          if (had && !hasSelection && backToSelect) setTool("select");
          scheduleSave();
        });
        // Pages drawn on GPU canvases (pdf.js keeps them on the CPU by default).
        await host.beforeOpen();
        if (closed) return;
        generation = host.generation();
        let loading: ReturnType<typeof openPdf>;
        if (host.openRange) {
          const opened = await ((host.aheadKey && takeAhead(host.aheadKey, generation)) || openRanged(pdfjs, host.openRange, host.loading));
          if (closed) {
            void opened.task.destroy();
            return;
          }
          docLength = opened.length;
          rangeFailure = opened.failure;
          loading = opened.task;
        } else {
          resetRangeState(null);
          loading = openSource(pdfjs, { url: host.url });
        }
        task = loading;
        let loaded = await (rangeFailure ? Promise.race([loading.promise, rangeFailure]) : loading.promise);
        if (closed) return;
        // Apply any newer write that finished while the initial open was in flight
        // before handing the document to the viewer (avoids dropping it or flashing).
        while (pendingReload && pendingReload.written > generation) {
          const { bytes, written } = pendingReload;
          pendingReload = null;
          const nextLoading = openSource(pdfjs, { data: bytes });
          try {
            const nextLoaded = await nextLoading.promise;
            if (closed) {
              void nextLoading.destroy();
              void task?.destroy();
              task = null;
              return;
            }
            void task?.destroy();
            task = nextLoading;
            loaded = nextLoaded;
            resetRangeState(bytes.byteLength);
            generation = written;
          } catch {
            void nextLoading.destroy();
          }
        }
        pendingReload = null;
        // Read only highlights (no page text extraction) while the first page
        // loads; skip on large range-loaded books so `disableAutoFetch` isn't
        // defeated by a full-document annotation sweep starving page 1.
        const largeRange = !!host.openRange && loaded.numPages > 60;
        if (!page && !host.place.resume && !largeRange) opening = openingHighlightOf(loaded);
        adopt(loaded, pdfViewer, linkService);
        void loaded.getPageLabels().then(
          (found) => {
            const usable = usableLabels(found, loaded.numPages);
            if (closed || !usable) return;
            labels = usable;
            pageText = pageLabelOf(usable, current);
          },
          () => {},
        );
        gotDoc(loaded);
        viewer = pdfViewer;
        bus = eventBus;
        // Fallback if the tab mounts hidden (so pagerendered hasn't fired yet).
        outlineTimer = setTimeout(startOutline, 500);
      } catch (e) {
        noDoc(e);
        if (!closed) error = errorText(e);
      }
    })();
    return () => {
      closed = true;
      window.removeEventListener("copy", onCopy, true);
      textglide?.detach();
      textglide = null;
      clearTimeout(outlineTimer);
      clearTimeout(annotationsTimer);
      clearTimeout(coversGone);
      clearTimeout(placeTimer);
      clearTimeout(settledTimer);
      resetErase();
      stopFreehand?.();
      rememberPlace();
      stopSliding();
      // The document must outlive its last save. Then pdf.js's editing
      // goes with it: left, it would go on hearing the window's keys and
      // selections.
      const flushed = flush();
      host.onFlush(flushed);
      void flushed.finally(() => {
        // WebKit keeps a dropped canvas's pixels (some 20 MB a page on Retina)
        // until it happens to collect garbage; emptied, they go now.
        for (const canvas of viewer?.container.querySelectorAll("canvas") ?? []) canvas.width = canvas.height = 0;
        viewer?.setDocument(null as unknown as Doc);
        void task?.destroy();
      });
    };
  });

  // The toolbar folds as little as it can and still fit on one row. It is
  // measured rather than given breakpoints, since what fits depends on the
  // page count, the font and the zoom. Each try is laid out but not drawn.
  // The fold classes sit on the toolbar, so a try restyles only the bar and
  // not the pages under it (a font change refolds every open PDF).
  // A pixel over is slack: the groups' widths can come out fractional (a high
  // pixel density, the font), and scrollWidth rounds that up, which no
  // amount of folding takes away.
  let refoldFrame = 0;
  function scheduleRefold() {
    if (!toolbar) return;
    cancelAnimationFrame(refoldFrame);
    refoldFrame = requestAnimationFrame(refold);
  }

  /** Whether the toolbar's content spills past its inner right edge (its right
   *  padding isn't counted by `scrollWidth`, so check the last group too). */
  function toolbarOverflows(): boolean {
    if (toolbar.scrollWidth > toolbar.clientWidth + 1) return true;
    const end = toolbar.lastElementChild as HTMLElement | null;
    if (!end) return false;
    const padRight = parseFloat(getComputedStyle(toolbar).paddingRight) || 0;
    return end.offsetLeft + end.offsetWidth > toolbar.clientWidth - padRight + 1;
  }

  function refold() {
    if (!toolbar || !toolbar.clientWidth) return;
    // Fast path: when completely unfolded and already fitting, one layout read suffices.
    if (fold === 0 && !toolbarOverflows()) return;
    let next = fold;
    if (toolbarOverflows()) {
      // Shrinking: step up from the current fold rather than resetting from 0.
      while (next < FOLDS) {
        next++;
        toolbar.classList.add(`fold-${next}`);
        if (!toolbarOverflows()) break;
      }
    } else {
      // Growing: try unfolding one step at a time until it overflows.
      while (next > 0) {
        toolbar.classList.remove(`fold-${next}`);
        if (toolbarOverflows()) {
          toolbar.classList.add(`fold-${next}`);
          break;
        }
        next--;
      }
    }
    for (let i = 1; i <= FOLDS; i++) toolbar.classList.toggle(`fold-${i}`, i <= fold);
    fold = next;
    if (next < 5) moreOpen = false;
  }

  // Refold when the toolbar's own text changes length (page count loads, page
  // number gains digits, zoom changes digit count) without resizing the bar.
  $effect(() => {
    void [active, pages, pageText.length, String(Math.round(scale * 100)).length];
    scheduleRefold();
  });

  onMount(() => {
    // Only watch the toolbar container itself (not children whose fold-class
    // toggles would re-trigger the observer); height changes catch `--ui-scale`.
    let lastWidth = -1;
    let lastHeight = -1;
    const observer = new ResizeObserver((entries) => {
      const box = entries[0]?.contentRect;
      const nextWidth = Math.round(box?.width ?? toolbar.clientWidth);
      const nextHeight = Math.round(box?.height ?? toolbar.clientHeight);
      if (nextWidth === lastWidth && nextHeight === lastHeight) return;
      lastWidth = nextWidth;
      lastHeight = nextHeight;
      scheduleRefold();
    });
    observer.observe(toolbar);
    // Refold when root font or scale CSS variables change.
    const rootObserver = new MutationObserver(scheduleRefold);
    rootObserver.observe(document.documentElement, { attributes: true, attributeFilter: ["style", "class"] });
    const fonts = document.fonts;
    fonts?.addEventListener?.("loadingdone", scheduleRefold);
    void fonts?.ready.then(scheduleRefold);
    return () => {
      cancelAnimationFrame(refoldFrame);
      observer.disconnect();
      rootObserver.disconnect();
      fonts?.removeEventListener?.("loadingdone", scheduleRefold);
    };
  });

  /** The zoom that just fits the page's width in the pane, as pdf.js fits
   *  it (inside 40px of padding). */
  function fitScale(width = container?.clientWidth) {
    const view = viewer?.getPageView(viewer.currentPageNumber - 1);
    if (!view?.width || !width) return Infinity;
    return ((width - 40) / view.width) * view.scale;
  }

  /** The zoom a fitted mode comes to in the pane, as pdf.js works it out
   *  (page-width inside 40px of padding, page-fit inside 5px of height,
   *  auto no more than 125%). */
  function modeScale(mode: string, paneWidth: number, paneHeight: number) {
    const view = viewer?.getPageView(viewer.currentPageNumber - 1);
    if (!view?.width || !view.height || !paneWidth) return Infinity;
    const width = fitScale(paneWidth);
    const height = ((paneHeight - 5) / view.height) * view.scale;
    if (mode === "page-fit") return Math.min(width, height);
    if (mode === "auto") return Math.min(1.25, view.width <= view.height ? width : Math.min(width, height));
    return width;
  }

  /** How long after the pane last changed size the pages are drawn at the
   *  new zoom. Until then pdf.js stretches the drawings it has, so a drag
   *  of the pane's edge is smooth: drawing every page again at each frame
   *  of it is what lagged. */
  const REFIT_DRAW_MS = 150;

  /** The zoom the pages take in a pane `width` by `height` (see `refit`). */
  function fittedScale(width: number, height: number) {
    if (wanted !== "page-actual" && ZOOM_MODES.some((m) => m.value === wanted)) return modeScale(wanted, width, height);
    const target = wanted === "page-actual" ? 1 : Number(wanted);
    return Math.min(target, fitScale(width) * over);
  }

  /** A fitted zoom fits the pane again. A set one (Actual size included)
   *  shows smaller while the pane is too narrow for the page, so a sidebar
   *  or the pane beside never hides part of it, and back up to it as the
   *  pane widens; zoomed in past the pane by hand, the page stays as much
   *  wider than the pane as it was (`over`). */
  function refit() {
    if (!viewer?.pagesCount || !container?.clientWidth) return;
    const next = fittedScale(container.clientWidth, container.clientHeight);
    if (!(next > 0) || next === Infinity || Math.abs(next - viewer.currentScale) < 0.005) return;
    refitting = true;
    try {
      viewer.updateScale({ scaleFactor: next / viewer.currentScale, drawingDelay: REFIT_DRAW_MS });
    } finally {
      refitting = false;
    }
  }

  /** Open at the zoom last read at, in full: one zoomed in by hand past the
   *  pane (`wide`; for a place kept without it, wider than the pane is now)
   *  isn't shrunk to fit, however the pane's size settles as the app opens. */
  function reopenZoom(zoom: string, wide?: number) {
    if (!viewer) return;
    viewer.currentScaleValue = zoom;
    over = wide ?? Math.max(1, Number(zoom) / fitScale() || 1);
    refit();
  }

  /** The width the pages are held at while a sidebar's edge is dragged (`hold`). */
  let heldWidth = $state<number | null>(null);
  let holdTimer = 0;
  let holdFrame = 0;

  function hold(ms: number) {
    // Hidden (another tab in front), it has nothing to hold.
    if (!container?.clientWidth || !viewer?.pagesCount) return;
    // Its whole width, scrollbar and all.
    heldWidth ??= container.offsetWidth;
    cancelAnimationFrame(holdFrame);
    holdFrame = requestAnimationFrame(follow);
    clearTimeout(holdTimer);
    holdTimer = window.setTimeout(letGo, ms);
  }

  /** Scale the held pages to the zoom the pane now gives them, about the
   *  middle of its top edge (as `refit` keeps the place). */
  function follow() {
    if (heldWidth === null || !viewer) return;
    if (stage.offsetWidth > heldWidth) heldWidth = stage.offsetWidth;
    const next = fittedScale(stage.clientWidth, stage.clientHeight);
    const by = next > 0 && next !== Infinity ? next / viewer.currentScale : 1;
    pagesBox.style.transformOrigin = `50% ${container.scrollTop}px`;
    pagesBox.style.transform = Math.abs(by - 1) < 0.005 ? "" : `scale(${by})`;
    holdFrame = requestAnimationFrame(follow);
  }

  /** The drag is done: the pages fill the pane again at the zoom they were
   *  shown at, in the same frame. */
  function letGo() {
    cancelAnimationFrame(holdFrame);
    heldWidth = null;
    flushSync();
    pagesBox.style.transform = "";
    refit();
  }
  onMount(() => () => {
    clearTimeout(holdTimer);
    cancelAnimationFrame(holdFrame);
  });

  // The zoom refits when the pane changes size (a sidebar opens or is
  // dragged, the window resizes, a hidden tab comes to the front, a slide
  // it was held through ends).
  onMount(() => {
    let frame = 0;
    let size = "";
    const observer = new ResizeObserver(() => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        // Hidden (another tab in front), it has no size to fit; held, it
        // fits once let go.
        if (!container.clientWidth || heldWidth !== null) return;
        const now = `${container.clientWidth}x${container.clientHeight}`;
        if (now === size) return;
        size = now;
        refit();
      });
    });
    observer.observe(container);
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
    };
  });

  /** How long the reader stays put before the pages read past are let go. */
  const SETTLED_AFTER = 10_000;
  let settledTimer: ReturnType<typeof setTimeout> | undefined;

  /** Let go of the drawn pages (~27 MB each on Retina) but those in view and
   *  one either side, as pdf.js does when its cache is full. Not while text
   *  or a highlight is selected: its page may be one of them. */
  function dropFarPages() {
    if (!active || closed || !viewer || !visiblePages.length || stroking || hasSelection || window.getSelection()?.isCollapsed === false) return;
    const ids = visiblePages.map((v) => v.id);
    const first = Math.min(...ids) - 1;
    const last = Math.max(...ids) + 1;
    for (const pageView of viewer.getCachedPageViews()) {
      if (pageView.canvas && (pageView.id < first || pageView.id > last)) pageView.destroy();
    }
  }

  // Keep the visible portion warm for quick returns, sharing one page's
  // pixel budget across smaller pages. Release the rest of the book later.
  let wasActive = true;
  $effect(() => {
    const shown = active;
    if (shown === wasActive) return;
    wasActive = shown;
    if (!viewer) return;
    if (!shown) {
      const hidden = viewer;
      const keep = new Set([hidden.currentPageNumber]);
      const pixels = (id: number) => {
        const canvas = hidden.getPageView(id - 1)?.canvas;
        return canvas ? canvas.width * canvas.height : 0;
      };
      let remaining = MAX_PAGE_PIXELS - pixels(hidden.currentPageNumber);
      for (const { id } of visiblePages) {
        if (keep.has(id)) continue;
        const size = pixels(id);
        if (!size || size > remaining) continue;
        remaining -= size;
        keep.add(id);
      }
      const release = () => {
        for (const pageView of hidden.getCachedPageViews()) {
          if (keep.has(pageView.id)) continue;
          pageView.reset({ keepAnnotationLayer: true, keepAnnotationEditorLayer: true, keepTextLayer: true });
          pageView.pdfPage?.cleanup();
        }
      };
      release();
      const timer = setTimeout(() => {
        if (active || closed) return;
        keep.clear();
        release();
        hidden.cleanup();
        void doc?.cleanup();
      }, 12_000);
      return () => clearTimeout(timer);
    }
    const frame = requestAnimationFrame(() => {
      if (active) viewer?.update();
    });
    return () => cancelAnimationFrame(frame);
  });

  // The annotations are read while a panel lists them.
  $effect(() => {
    if (nav.watching > 0) untrack(refreshAnnotations);
  });

  /** `again`: even if nothing changed since the list was read. */
  async function refreshAnnotations(again = false) {
    clearTimeout(annotationsTimer);
    if (!nav.watching || !readAnnotations || !doc) return;
    // A click or key that changed nothing leaves the list as it is, rather
    // than listing every annotation again.
    const from = readAnnotations;
    const { hash } = doc.annotationStorage.serializable;
    if (!again && nav.annotations && listed?.from === from && listed.hash === hash) return;
    const run = ++annotationsRun;
    let list: PdfAnnotation[];
    try {
      list = await from();
    } catch {
      list = [];
    }
    // One the bin is still deleting stays off the list.
    if (run !== annotationsRun) return;
    nav.annotations = list.filter((a) => !toErase.has(a.key));
    listed = { from, hash };
  }

  function annotationsSoon() {
    clearTimeout(annotationsTimer);
    annotationsTimer = setTimeout(refreshAnnotations, ANNOTATIONS_MS);
  }

  function goToOutline(item: PdfOutlineItem) {
    if (item.url) host.openExternal(item.url);
    else if (item.dest) void links?.goToDestination(item.dest as string | unknown[]);
    else if (item.page) goTo(item.page);
  }

  /** Scroll so `a` is near the top left. */
  function goToAnnotation(a: PdfAnnotation) {
    viewer?.scrollPageIntoView({
      pageNumber: a.page + 1,
      destArray: [null, { name: "XYZ" }, Math.max(0, a.rect[0] - 24), a.rect[3] + 48, null],
      allowNegativeOffset: true,
    });
  }

  /** The highlight editor holding `a`, if pdf.js has made one. */
  function editorOf(a: PdfAnnotation): Highlight | null {
    if (a.editorId) return editor?.getEditor(a.editorId) ?? null;
    return savedEditor(a.key);
  }

  /** The highlight editor pdf.js made for the one saved in the file as `key`. */
  function savedEditor(key: string): Highlight | null {
    if (!editor) return null;
    for (const div of container.querySelectorAll(EDITORS)) {
      const found = editor.getEditor(div.id);
      if (found?.annotationElementId === key) return found;
    }
    return null;
  }

  const nextFrame = () => new Promise(requestAnimationFrame);
  /** pdf.js's elements for highlights and drawings. */
  const EDITORS = ".highlightEditor, .inkEditor";

  /** Delete `a` as the eraser does (undo brings it back). One saved in the
   *  file waits, as the eraser's do, for pdf.js to make it editable on its
   *  page; with the select tool, pdf.js edits just long enough for that. */
  async function deleteAnnotation(a: PdfAnnotation) {
    if (!editor || !lib || !a.deletable) return;
    // Its card goes at once, not with the list read after the delete; a read
    // already under way (from before) is dropped.
    annotationsRun++;
    if (nav.annotations) nav.annotations = nav.annotations.filter((b) => b.key !== a.key);
    const found = editorOf(a);
    if (found) return erase(found);
    toErase.set(a.key, couldNotDelete);
    goToAnnotation(a);
    if (tool === "select") {
      // pdf.js makes editable only the pages drawn when it starts editing.
      const drawn = () => container?.querySelector(`.annotationLayer [data-annotation-id="${CSS.escape(a.key)}"]`);
      for (let i = 0; i < 180 && container && !drawn(); i++) await nextFrame();
      if (!container) return;
      // A highlighter picked up meanwhile makes the pages editable anyway.
      if (tool === "select" && toErase.has(a.key)) {
        if (drawn()) setMode(lib.AnnotationEditorType.HIGHLIGHT);
        else {
          toErase.delete(a.key);
          return couldNotDelete();
        }
      }
    }
    eraseTouched();
  }

  /** The bin's delete didn't happen: its card comes back. */
  function couldNotDelete() {
    host.notify("Couldn't delete that annotation");
    void refreshAnnotations(true);
  }

  // A link to another page of this PDF (`[[file.pdf#page=3]]`) while it's open.
  $effect(() => {
    if (page && viewer && pages) viewer.currentPageNumber = Math.min(page, pages);
  });

  function goTo(n: number) {
    if (viewer) viewer.currentPageNumber = n;
    pageText = pageLabelOf(labels, viewer?.currentPageNumber ?? current);
  }
  /** The page box's entry: a printed label, else a physical page number. */
  const goToTyped = () => goTo(pageFromLabelInput(pageText, current, pages, labels));

  function setZoom(value: string) {
    if (viewer) viewer.currentScaleValue = value;
    refit();
    zoomOpen = false;
  }

  function zoom(dir: 1 | -1) {
    if (!viewer) return;
    byHand = true;
    try {
      viewer.currentScale = zoomStep(scale, dir);
    } finally {
      byHand = false;
    }
  }

  /** Pinch on the trackpad zooms about the fingers (pinch.ts): pdf.js zooms
   *  and redraws once, when they lift. (Zooming pdf.js at each step queues
   *  a redraw of every page per step.) */
  onMount(() =>
    pinchZoom(container, container.querySelector<HTMLElement>(".pdfViewer")!, {
      zoom: () => viewer?.currentScale ?? null,
      min: 0.1,
      max: 25,
      stretching: (to) => (scale = to), // the toolbar follows the fingers
      settle(to) {
        if (!viewer) return;
        // A delay of 0 keeps the old drawing, stretched, until the new one is in.
        byHand = true;
        try {
          viewer.updateScale({ drawingDelay: 0, scaleFactor: Math.round(to * 100) / 100 / viewer.currentScale });
        } finally {
          byHand = false;
        }
        scale = viewer.currentScale;
      },
      pages: () => [...container.querySelectorAll<HTMLElement>(".pdfViewer .page")],
    }),
  );

  function setTool(next: Tool) {
    if (!viewer || !lib || !editing) return;
    // A blue band picked with Select is text selection, not a highlight:
    // let go of it when the tool changes, so it can't be taken for one.
    const selection = document.getSelection();
    if (selection?.anchorNode && container?.contains(selection.anchorNode)) selection.removeAllRanges();
    textglide?.controller.clear();
    tool = next;
    backToSelect = false;
    setMode(modeFor(next));
    if (modeFor(next) !== lib.AnnotationEditorType.HIGHLIGHT) stopFreehand?.();
    if (next === "erase") editor?.unselectAll();
    container.focus();
  }

  /** Text to highlight once pdf.js is in its highlighting mode, and the tool to go back to. */
  let toHighlight: { range: Range; boxes: Map<number, PageBox[]>; back: Tool } | null = null;
  /** The printed letters' boxes by page, while the selection is highlighted. */
  let printedBoxes: Map<number, PageBox[]> | null = null;
  /** Highlight the selected text in the toolbar's colour, keeping the tool in hand. */
  function highlightSelected() {
    const s = document.getSelection();
    if (!viewer || !lib || !editing || !s || s.isCollapsed) return;
    if (selectionBeyondDrawn()) host.notify("Highlighted only the pages loaded so far");
    toHighlight = { range: s.getRangeAt(0).cloneRange(), boxes: textglide?.controller.getTextBoxes() ?? new Map(), back: tool };
    tool = "text";
    backToSelect = false;
    pickedToEdit = false;
    if ((viewer.annotationEditorMode as unknown as number) === modeFor(tool)) highlightNow();
    else setMode(modeFor(tool));
  }
  function highlightNow() {
    const { range, boxes, back } = toHighlight!;
    toHighlight = null;
    const s = document.getSelection();
    s?.removeAllRanges();
    s?.addRange(range);
    printedBoxes = boxes;
    try {
      editor?.highlightSelection("context_menu");
    } finally {
      printedBoxes = null;
    }
    s?.removeAllRanges();
    textglide?.controller.clear();
    // Once pdf.js has let go of the new one (`letGoOfNew`).
    setTimeout(() => {
      if (closed) return;
      scheduleSave();
      if (tool === "text" && back !== "text") setTool(back);
    });
  }

  /** pdf.js's editing mode for `t`. The eraser works on pdf.js's
   *  highlights and drawings, so it needs them editable too. */
  function modeFor(t: Tool): number {
    const types = lib!.AnnotationEditorType;
    return t === "select" ? types.NONE : t === "draw" ? types.INK : types.HIGHLIGHT;
  }

  /** Put pdf.js in `mode`, then select highlight `editId` if given. */
  function setMode(mode: number, editId: string | null = null) {
    if (!viewer) return;
    // Typed as what it's set to, but read back as the mode itself.
    const from = viewer.annotationEditorMode as unknown as number;
    if (from !== mode) askedMode = mode;
    const none = lib?.AnnotationEditorType.NONE;
    if ((from === none) !== (mode === none)) coverRedraw(mode !== none);
    viewer.annotationEditorMode = { mode, editId };
    // Out of editing, saved highlights can't be made editable.
    if (mode === none) {
      for (const missed of toErase.values()) missed();
      toErase.clear();
    }
  }

  /** What keeps a page's look while pdf.js draws it again (`coverRedraw`):
   *  a copy of the page, or (`of`) of one highlight or drawing over it. */
  type Cover = { el: Element; page: number; of?: Element };
  let covers: Cover[] = [];
  let coversGone = 0;

  /** Out of editing, pdf.js draws the highlights and drawings saved in the
   *  file into the page; while editing, it puts them over the page instead.
   *  Between the two it draws each page that has any again, and they'd
   *  flash: going in, the page comes without them a moment before they're
   *  put over it; coming out, they're taken off before the page with them
   *  comes. So a page keeps its look meanwhile: under a copy of it as drawn
   *  until they're over it, or under copies of them until it's drawn. */
  function coverRedraw(editing: boolean) {
    if (!viewer) return;
    uncover();
    // The pages pdf.js draws again now; others wait until they're scrolled to.
    const { views } = viewer._getVisiblePages() as { views: { id: number; view: ReturnType<Viewer["getPageView"]> }[] };
    for (const { id: page, view } of views) {
      const canvas = view?.canvas as HTMLCanvasElement | null | undefined;
      const wrapper = canvas?.parentElement;
      if (!view?.hasEditableAnnotations() || !canvas?.isConnected || !wrapper) continue;
      if (editing) {
        const copy = document.createElement("canvas");
        copy.width = canvas.width;
        copy.height = canvas.height;
        copy.getContext("2d")?.drawImage(canvas, 0, 0);
        copy.ariaHidden = "true";
        copy.className = "cover";
        // Over pdf.js's canvases (the zoomed-in detail one too), under
        // highlights made since the PDF opened.
        [...wrapper.querySelectorAll(":scope > canvas")].at(-1)!.after(copy);
        covers.push({ el: copy, page });
      } else {
        for (const svg of wrapper.querySelectorAll(":scope > svg:not(.highlightOutline)")) {
          const clone = svg.cloneNode(true) as Element;
          clone.classList.add("cover");
          wrapper.append(clone);
          covers.push({ el: clone, page, of: svg });
        }
      }
    }
    // In case pdf.js gives up drawing a page (it's scrolled away).
    if (covers.length) coversGone = window.setTimeout(uncover, 2000);
  }

  function uncover(which: (c: Cover) => boolean = () => true) {
    if (!covers.length) return;
    covers = covers.filter((c) => {
      if (!which(c)) return true;
      c.el.remove();
      // WebKit caps all canvases' memory: a copy's goes now, not when collected.
      if (c.el instanceof HTMLCanvasElement) c.el.width = c.el.height = 0;
      return false;
    });
    if (!covers.length) clearTimeout(coversGone);
  }

  /** The highlight or drawing at (x, y). The select tool leaves them out of
   *  the pointer's way (it selects the text under them), so they're let in
   *  just to look. */
  function highlightAt(x: number, y: number) {
    container.classList.add("hit-highlights");
    const target = document.elementFromPoint(x, y);
    container.classList.remove("hit-highlights");
    return annotationAt(target, x, y);
  }

  /** The highlight or drawing at (x, y), over `target`, by id, and whether
   *  it's a drawing: one made since the PDF opened (pdf.js clips a highlight
   *  to its shape, so a freehand one is on its line only; a drawing is found
   *  on its line), or one saved in the file. */
  function annotationAt(target: Element | null, x: number, y: number): { uid: string; ink: boolean } | null {
    const made = target?.closest(".highlightEditor");
    const highlight = made && editor?.getEditor(made.id);
    if (highlight) return { uid: highlight.uid, ink: false };
    const drawing = drawingAt(target, x, y);
    if (drawing) return { uid: drawing.uid, ink: true };
    const on = pointOnPage(target, x, y);
    const annotations = on && fileAnnotations.get(on.pdfPage);
    const id = annotations ? annotationIdAt(annotations, ...on.at, isDeleted) : null;
    return id ? { uid: id, ink: kindOf(annotations!.find((a) => a.id === id)!) === "Drawing" } : null;
  }

  /** The drawing made since the PDF opened whose line passes (x, y), the
   *  top one if several do. Its element is its whole box, so it's tested
   *  against its lines. */
  function drawingAt(target: Element | null, x: number, y: number): Highlight | null {
    const on = pointOnPage(target, x, y);
    const page = target?.closest(".page");
    if (!on || !page || !editor) return null;
    const drawings = [...page.querySelectorAll<HTMLElement>(".inkEditor")].reverse();
    for (const div of drawings) {
      const box = div.getBoundingClientRect();
      if (x < box.left - 8 || x > box.right + 8 || y < box.top - 8 || y > box.bottom + 8) continue;
      const drawing = editor.getEditor(div.id);
      const data = drawing?.serialize?.();
      if (!drawing || !data?.paths?.points) continue;
      const line = { id: drawing.uid, annotationType: 15, rect: data.rect, inkLists: data.paths.points, borderStyle: { width: Math.max(data.thickness ?? 1, 6) } };
      if (annotationIdAt([line], ...on.at)) return drawing;
    }
    return null;
  }

  const isDeleted = (id: string) => !!editor?.isDeletedAnnotationElement(id);

  /** A text highlight never goes over letters already highlighted: pdf.js
   *  makes it from the selection's boxes, so those lose what the page's text
   *  highlights (saved in the file, or made since) cover. One wholly over
   *  them isn't made, and the selection goes as if it had been. */
  function keepOffHighlighted(manager: EditorManager) {
    const boxesOf = manager.getSelectionBoxes.bind(manager);
    manager.getSelectionBoxes = (textLayer) => {
      // pdf.js listens for selections in the whole window: one in another
      // view (another pane's PDF, or this PDF opened again after this view
      // closed) is that view's to highlight. Taken here, it would be lost
      // to a page that isn't there.
      if (closed || !textLayer || !container?.contains(textLayer)) return null;
      const on = pageOf(textLayer);
      const printed = on && (printedBoxes ?? textglide?.controller.getTextBoxes())?.get(on.index + 1);
      const native = boxesOf(textLayer);
      const boxes = native && printed?.length ? printed : native;
      if (!boxes || tool !== "text") return boxes;
      const pdfPage = on?.view.pdfPage;
      if (!on || !pdfPage) return boxes;
      const covered: number[][] = [];
      for (const a of fileAnnotations.get(pdfPage) ?? []) if (kindOf(a) === "Text" && !isDeleted(a.id)) covered.push(...quadBoxes(a.quadPoints, a.rect));
      for (const made of manager.getEditors(on.index)) {
        const quads = made.editorType === "highlight" && made.serialize?.()?.quadPoints;
        if (quads) covered.push(...quadBoxes(quads, null));
      }
      const left = uncoveredBoxes(boxes, covered, pdfPage.view);
      if (left.length) return left;
      document.getSelection()?.empty();
      return null;
    };
  }

  /** pdf.js highlights nothing when the selection runs over a page break:
   *  it's highlighted a page at a time. */
  function highlightEachPage(manager: EditorManager) {
    const highlight = manager.highlightSelection.bind(manager);
    manager.highlightSelection = (how) => {
      const s = document.getSelection();
      const parts = s && !s.isCollapsed && container ? rangesByLayer(s.getRangeAt(0), container) : [];
      if (!s || parts.length < 2) highlight(how);
      else {
        for (const part of parts) {
          s.removeAllRanges();
          s.addRange(part);
          highlight(how);
        }
      }
      textglide?.controller.clear();
    };
  }

  /** The page `target` is on: its element, index (from 0) and pdf.js's view. */
  function pageOf(target: Element | null) {
    const page = target?.closest<HTMLElement>(".page[data-page-number]");
    const index = Number(page?.dataset.pageNumber) - 1;
    const view = page && viewer?.getPageView(index);
    return page && view ? { page, index, view } : null;
  }

  /** The page (pdf.js's) under `target`, and (x, y) on it in PDF units. */
  function pointOnPage(target: Element | null, x: number, y: number): { pdfPage: PdfPage; at: [number, number] } | null {
    const { page, view } = pageOf(target) ?? {};
    if (!page || !view?.pdfPage) return null;
    const box = page.getBoundingClientRect();
    return { pdfPage: view.pdfPage, at: view.viewport.convertToPdfPoint(x - box.left - page.clientLeft, y - box.top - page.clientTop) as [number, number] };
  }

  /** The annotations in the file on `pdfPage`, read once. Highlights saved
   *  there are found from these rather than the page: pdf.js hides them
   *  while it switches tools, and stops them taking the pointer. */
  function annotationsOn(pdfPage: PdfPage): Promise<PageAnnotation[]> {
    let read = reading.get(pdfPage);
    if (!read) {
      read = pdfPage.getAnnotations().then(
        (list) => list as PageAnnotation[],
        () => [],
      );
      read.then((list) => fileAnnotations.set(pdfPage, list));
      reading.set(pdfPage, read);
    }
    return read;
  }

  /** pdf.js selects each highlight and drawing it makes; only one clicked
   *  shows as selected. */
  function letGoOfNew() {
    const made = pickedToEdit ? undefined : editor?.firstSelectedEditor;
    if (made && !beforePress.has(made.id)) queueMicrotask(() => editor?.firstSelectedEditor === made && editor.unselectAll());
  }

  /** Select highlight or drawing `uid` to recolour or delete it, from the
   *  select tool (or a right-click): a drawing with the pen in hand. */
  function editAnnotation(uid: string, ink: boolean) {
    if (!viewer || !lib || !editing) return;
    const from = tool;
    tool = ink ? "draw" : "text";
    selectedInk = ink;
    clickedHighlight = true;
    const mode = modeFor(tool);
    const already = (viewer.annotationEditorMode as unknown as number) === mode;
    setMode(mode, uid);
    // pdf.js selects `uid` only as it changes mode: with this tool already
    // in hand (a right-click with the highlighter), it's selected here.
    if (already && editor) {
      for (let page = 0; page < pages; page++)
        for (const made of editor.getEditors(page)) if (made.uid === uid) editor.setSelected(made);
    }
    backToSelect = from === "select";
    pickedToEdit = true;
    container.focus();
  }

  /** The eraser: delete the highlight or drawing under the pointer, if any. */
  let lastEraseX = Number.NaN;
  let lastEraseY = Number.NaN;
  function resetErase() {
    lastEraseX = Number.NaN;
    lastEraseY = Number.NaN;
  }
  function eraseAtMove(x: number, y: number) {
    const rx = Math.round(x);
    const ry = Math.round(y);
    if (rx === lastEraseX && ry === lastEraseY) return;
    lastEraseX = rx;
    lastEraseY = ry;
    eraseAt(x, y);
  }

  function eraseAt(x: number, y: number) {
    const target = document.elementFromPoint(x, y);
    const made = target?.closest(".highlightEditor");
    const highlight = (made && editor?.getEditor(made.id)) || drawingAt(target, x, y);
    if (highlight) return erase(highlight);
    // One saved in the file: where it touched becomes an id now, so
    // scrolling or zooming before pdf.js makes it editable doesn't matter.
    const on = pointOnPage(target, x, y);
    if (!on) return;
    void annotationsOn(on.pdfPage).then((annotations) => {
      const id = annotationIdAt(annotations, ...on.at, isDeleted);
      if (!id || tool !== "erase" || toErase.has(id)) return;
      toErase.set(id, () => {});
      eraseTouched();
    });
  }

  /** Delete the saved highlights waiting in `toErase` that are editable now. */
  function eraseTouched() {
    for (const id of toErase.keys()) {
      const highlight = savedEditor(id);
      if (!highlight) continue;
      toErase.delete(id);
      erase(highlight);
    }
  }

  /** Delete `highlight` (undo brings it back). */
  function erase(highlight: Highlight) {
    const manager = editor;
    if (!manager) return;
    // Removed as pdf.js's delete does, but without selecting it first.
    manager.addCommands({ cmd: () => highlight.remove(), undo: () => manager.rebuild(highlight), mustExec: true });
    scheduleSave();
  }

  /** Tell pdf.js the colour: the selected highlight's, else new ones'. */
  function sendColor(hex: string) {
    if (lib) bus?.dispatch("switchannotationeditorparams", { source: null, type: lib.AnnotationEditorParamsType.HIGHLIGHT_COLOR, value: hex });
  }

  /** Tell pdf.js one of the pen's settings: the selected drawing's, else
   *  new drawings'. */
  function sendInk(type: "INK_COLOR" | "INK_THICKNESS" | "INK_OPACITY", value: unknown) {
    if (lib) bus?.dispatch("switchannotationeditorparams", { source: null, type: lib.AnnotationEditorParamsType[type], value });
  }

  function sendPen() {
    sendInk("INK_COLOR", penColor);
    sendInk("INK_THICKNESS", penThickness);
    sendInk("INK_OPACITY", penOpacity);
  }

  function remember() {
    try {
      localStorage.setItem(
        TOOLS_KEY,
        JSON.stringify({ highlight: { color, thickness, opacity }, draw: { color: penColor, thickness: penThickness, opacity: penOpacity } }),
      );
    } catch {
      // Storage is off or full: the settings last this session.
    }
  }

  /** A swatch picks the colour for the next highlight or drawing and
   *  recolours the selected one; with no tool in hand it takes up the text
   *  highlighter. */
  function pickColor(hex: string) {
    colourOpen = false;
    annotMenu = null;
    if (recolouring) {
      selectedColor = hex;
      if (selectedInk) sendInk("INK_COLOR", hex);
      else {
        // pdf.js gives a recoloured highlight the default opacity; it keeps its own.
        setDefaultOpacity(shownOpacity);
        sendColor(hex);
        setDefaultOpacity(opacity);
      }
      scheduleSave();
    } else if (tool === "draw") {
      penColor = hex;
      remember();
      if (hasSelection) editor?.unselectAll();
      sendInk("INK_COLOR", hex);
    } else {
      color = hex;
      remember();
      if (tool === "select") setTool("text");
      else {
        // pdf.js gives a colour to the selected highlight if there is one.
        if (hasSelection) editor?.unselectAll();
        sendColor(hex);
      }
    }
    // Back to the page, so Escape and the tool keys work.
    container.focus();
  }

  /** Delete the selected highlight or drawing (the right-click menu's). */
  function deleteSelected() {
    annotMenu = null;
    const selected = editor?.firstSelectedEditor;
    if (selected) erase(selected);
    container.focus();
  }

  /** Tell pdf.js the thickness: the selected highlight's, else new ones'. */
  function sendThickness(n: number) {
    if (lib) bus?.dispatch("switchannotationeditorparams", { source: null, type: lib.AnnotationEditorParamsType.HIGHLIGHT_THICKNESS, value: n });
  }

  /** New highlights' opacity, which pdf.js keeps on its highlight class. */
  function setDefaultOpacity(op: number) {
    if (!highlighter) return;
    highlighter._DEFAULT_OPACITY = op;
    highlighter._defaultDrawingOptions?.updateProperty("fill-opacity", op);
  }

  /** The thickness slider sets the selected freehand highlight's or
   *  drawing's, else the next one's. */
  function pickThickness(n: number) {
    if (recolouring) {
      selectedThickness = n;
      if (selectedInk) sendInk("INK_THICKNESS", n);
      else sendThickness(n);
      scheduleSave();
      return;
    }
    if (hasSelection) editor?.unselectAll();
    if (inking) {
      penThickness = n;
      sendInk("INK_THICKNESS", n);
    } else {
      thickness = n;
      sendThickness(n);
    }
    remember();
  }

  /** The opacity slider sets the selected highlight's or drawing's, else
   *  new ones'. */
  function pickOpacity(op: number) {
    const selected = recolouring ? editor?.firstSelectedEditor : null;
    if (selected && selectedInk) {
      selectedOpacity = op;
      sendInk("INK_OPACITY", op);
      scheduleSave();
      return;
    }
    if (lib && selected?.color && selected._updateColorAndOpacity) {
      selectedOpacity = op;
      selected._updateColorAndOpacity(selected.color, op, lib.AnnotationEditorParamsType.HIGHLIGHT_COLOR);
      scheduleSave();
      return;
    }
    if (hasSelection) editor?.unselectAll();
    if (inking) {
      penOpacity = op;
      sendInk("INK_OPACITY", op);
    } else {
      opacity = op;
      setDefaultOpacity(op);
    }
    remember();
  }

  function onPointerDownCapture(e: PointerEvent) {
    const target = e.target as Element;
    selectionAtPress(e);
    beforePress = tool === "select" || tool === "erase"
      ? new Set()
      : new Set([...container.querySelectorAll(EDITORS)].map((el) => el.id));
    pickedToEdit = false;
    annotMenu = null;
    // The eraser leaves pdf.js out: no selecting, dragging or new highlights
    // (nor editing on a double click, see the container).
    if (tool === "erase") {
      e.stopPropagation();
      e.preventDefault();
      if (e.button === 0) {
        lastEraseX = Math.round(e.clientX);
        lastEraseY = Math.round(e.clientY);
        eraseAt(e.clientX, e.clientY);
      }
      return;
    }
    if (tool === "draw" && e.button === 0) {
      // A drawing picked with the select tool: a press off it lets it go
      // and goes back to selecting, rather than drawing a dot.
      if (backToSelect && hasSelection) {
        e.stopPropagation();
        e.preventDefault();
        editor?.unselectAll();
        return;
      }
      stroking = true;
    }
    clickedHighlight = !!target.closest(".highlightEditor");
    // In the text tool, a drag off the text selects rather than draws:
    // pdf.js would start a freehand highlight there.
    if (tool === "text" && (target.classList.contains("textLayer") || target.classList.contains("endOfContent"))) e.stopPropagation();
    const page = target.closest<HTMLElement>(".page");
    if (tool === "freehand" && e.button === 0 && page) paintFreehand(page);
  }

  /** The freehand highlight being drawn on `page` is painted on a canvas of
   *  the viewer's, a frame at a time, until it's let go: pdf.js draws it in
   *  an SVG through `<use>`, which WebKit repaints late or not at all while
   *  its path changes (that SVG is hidden meanwhile, see the styles). The
   *  shape is pdf.js's own path, and it multiplies over the page as pdf.js's
   *  highlight does (text shows through), so nothing changes when pdf.js
   *  takes over. The canvas does the multiplying itself, over the page's own
   *  drawing: WebKit is as slow to repaint a page-sized blend. */
  let stopFreehand: (() => void) | null = null;
  function paintFreehand(page: HTMLElement) {
    stopFreehand?.();
    startFreehand(
      page,
      () => closed,
      (fn) => {
        stopFreehand = fn;
      },
    );
  }

  /** ⌘Z and ⇧⌘Z are the toolbar's Undo and Redo. True when `e` is one. */
  function undoKey(e: KeyboardEvent): boolean {
    if (e.key.toLowerCase() !== "z" || !(e.metaKey || e.ctrlKey) || e.altKey) return false;
    e.preventDefault();
    if (editing && (e.shiftKey ? canRedo : canUndo)) history(e.shiftKey ? "redo" : "undo");
    return true;
  }

  function onKeydown(e: KeyboardEvent) {
    if ((e.target as Element).closest("input, textarea, [contenteditable]")) return;
    // No key deletes a highlight (trimKeys), and ⌫ isn't WebKit's Back either.
    if (e.key === "Backspace" || e.key === "Delete") return void e.preventDefault();
    // ⌘A with a highlighter in hand selected every highlight; it selects
    // nothing now (with the select tool it still selects the text).
    if (e.key.toLowerCase() === "a" && (e.metaKey || e.ctrlKey) && tool !== "select") return void e.preventDefault();
    // Taken here, as textglide leaves it to WebKit until it has a page's text:
    // pressed right after the PDF opened, it selected only the pages drawn.
    if (e.key.toLowerCase() === "a" && (e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && textglide && viewer?.pdfDocument) {
      e.preventDefault();
      textglide.controller.selectAll();
      return;
    }
    if (undoKey(e)) return;
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    const picked = TOOLS.find((t) => t.key.toLowerCase() === e.key.toLowerCase());
    if (e.key === "Escape" && (colourOpen || strokeOpen)) colourOpen = strokeOpen = false;
    else if (picked) setTool(picked.tool);
    else if (e.key === "Escape" && tool !== "select" && !hasSelection) setTool("select");
    else return;
    e.preventDefault();
  }

  /** pdf.js focuses a new highlight or drawing as it's added, and the focus
   *  scrolls it into view: with the page wider than the pane, making one
   *  moved the page. It's focused without scrolling instead. The classes
   *  are pdf.js's, shared by every PDF open, so it's done once. */
  function focusWithoutScrolling(type: HighlightClass) {
    type Added = { div?: HTMLElement | null; onceAdded(focus: boolean): void; _focusKept?: true };
    const proto = (type as unknown as { prototype: Added }).prototype;
    if (Object.hasOwn(proto, "_focusKept")) return;
    const onceAdded = proto.onceAdded;
    proto.onceAdded = function (this: Added, focus: boolean) {
      onceAdded.call(this, false);
      if (focus) this.div?.focus({ preventScroll: true });
    };
    proto._focusKept = true;
  }

  /** Undo and redo are Orchid's own keys (`undoKey`: only for the PDF in
   *  use) and the toolbar's buttons, and a highlight is deleted only by the eraser, the right-click menu's Delete or the
   *  Annotations bin: pdf.js's ⌘Z, ⇧⌘Z, ⌃Y, ⌘A (select all), ⌫ and Delete
   *  are taken out of its keymap (one for every PDF open). Its other keys
   *  reach a PDF only from inside its view: pdf.js hears the whole window's,
   *  hidden tabs' PDFs too. So do copy and paste, and cut only copies. */
  function trimKeys(manager: EditorManager) {
    type Checker = (self: object, e: KeyboardEvent) => boolean;
    type Shortcut = { callback: unknown; options: { checker?: Checker | null; _inView?: true } };
    const ui = manager.constructor as unknown as {
      prototype: EditorManager;
      _keyboardManager: { callbacks: Map<string, Shortcut[]> };
    };
    const { undo, redo, selectAll, delete: remove } = ui.prototype as unknown as Record<string, unknown>;
    const dropped = [undo, redo, selectAll, remove];
    for (const [key, shortcuts] of ui._keyboardManager.callbacks) {
      const kept = shortcuts.filter((s) => !dropped.includes(s.callback));
      if (kept.length) ui._keyboardManager.callbacks.set(key, kept);
      else ui._keyboardManager.callbacks.delete(key);
      for (const { options } of kept) {
        if (options._inView) continue;
        const checker = options.checker;
        options.checker = (self, e) => !!viewOf.get(self)?.contains(e.target as Node) && (!checker || checker(self, e));
        options._inView = true;
      }
    }
    // Set before pdf.js binds them, which it does once editing starts.
    type Clip = (e: ClipboardEvent) => unknown;
    const clip = manager as unknown as { copy: Clip; cut: Clip; paste: Clip };
    const { copy, paste } = clip;
    const inView = (e: Event) => !!viewOf.get(manager)?.contains(e.target as Node);
    clip.copy = (e) => inView(e) && copy.call(manager, e);
    clip.cut = (e) => inView(e) && copy.call(manager, e);
    clip.paste = (e) => inView(e) && paste.call(manager, e);
  }

  function history(step: "undo" | "redo") {
    if (!editor) return;
    const picked = editor.firstSelectedEditor;
    editor[step]();
    // pdf.js selects and focuses one it brings back; only one clicked is
    // selected (`letGoOfNew`), and the focus would leave with it later.
    if (editor.firstSelectedEditor !== picked) editor.unselectAll();
    if (document.activeElement?.closest(".annotationEditorLayer") && !editor.firstSelectedEditor) container.focus({ preventScroll: true });
    scheduleSave();
  }

  function scheduleSave() {
    if (sliding) return void (saveAfterSlide = true);
    annotationsSoon();
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => void flush(), SAVE_MS);
  }

  /** Skip expensive annotationStorage serialization on plain clicks/keypresses
   *  in Select mode when no annotation editor is selected (actual edits still
   *  trigger `scheduleSave` via pdf.js's `onSetModified`). */
  function scheduleSaveIfEditing() {
    if (tool === "select" && !hasSelection) return;
    scheduleSave();
  }

  /** A slider is held. Saving the file stalls the page for a moment, so it
   *  waits until the slider is let go rather than landing on a pause in the drag. */
  let sliding = false;
  let saveAfterSlide = false;

  function startSlide() {
    sliding = true;
    // A save already waiting goes after the slide too.
    clearTimeout(saveTimer);
    saveAfterSlide = true;
    window.addEventListener("pointerup", endSlide);
    window.addEventListener("pointercancel", endSlide);
  }

  function endSlide() {
    stopSliding();
    if (saveAfterSlide) scheduleSave();
    saveAfterSlide = false;
  }

  function stopSliding() {
    sliding = false;
    window.removeEventListener("pointerup", endSlide);
    window.removeEventListener("pointercancel", endSlide);
  }

  function runQueued(job: () => Promise<void>): Promise<void> {
    const run = activeSaves === 0 ? job() : saving.then(job);
    activeSaves++;
    const done = run.finally(() => {
      activeSaves--;
    });
    // Keep the shared queue alive even if a job rejects unexpectedly.
    saving = done.catch(() => {});
    return done;
  }

  /** Save the highlights now if they changed since the last save. */
  function flush(): Promise<void> {
    clearTimeout(saveTimer);
    return runQueued(save);
  }

  /** Reset cached file length and range-error guard when switching documents. */
  function resetRangeState(length: number | null) {
    docLength = length;
    rangeFailure = null;
  }

  /** Wait for a PDF.js byte read, failing immediately if the range transport errors. */
  function withRangeGuard<T>(promise: Promise<T>): Promise<T> {
    return rangeFailure ? Promise.race([promise, rangeFailure]) : promise;
  }

  async function save() {
    if (!doc || gone) return;
    const shown = doc;
    const { hash } = shown.annotationStorage.serializable;
    if (hash === saved) return;
    try {
      // The host stores them (Orchid after any save from another pane
      // showing it, which this one then reloads).
      const written = await host.save(async () => {
        if (gone) return null;
        // With every new highlight removed, the file goes back to how it was.
        const bytes = await withRangeGuard(hash ? shown.saveDocument() : shown.getData());
        const kept = docLength ?? (docLength = (await withRangeGuard(shown.getDownloadInfo())).length);
        return { bytes, kept };
      });
      if (written !== null) generation = written;
      saved = hash;
      host.onSaveError(null);
    } catch (e) {
      host.onSaveError(errorText(e));
      host.notify(`Couldn't save the annotations in ${host.name}: ${errorText(e)}`);
    }
  }
  /** The file is about to be deleted: never save into it again. */
  function discard(): Promise<void> {
    gone = true;
    clearTimeout(saveTimer);
    return saving;
  }

  /** The delete failed: highlights save again (those made meanwhile too). */
  function keep() {
    if (closed) return; // its document is gone with the view
    gone = false;
    scheduleSave();
  }

  /** This view has no highlights the file hasn't got. */
  const unchanged = (d: Doc) => d.annotationStorage.serializable.hash === saved;

  /** Another pane showing this PDF saved `bytes` into it as its `written`th
   *  write: show them, where the reader is, so this view's next save keeps
   *  that pane's highlights. Not if this view already shows a later write
   *  (its own save may have come after: the bytes are out of date), nor
   *  while it has highlights of its own not yet saved (rare: one pane is
   *  edited at a time; that save wins). Runs in the chain of saves. */
  async function reload(bytes: Uint8Array, written: number) {
    if (closed || gone) return;
    if (written <= generation) return;
    if (!doc || !lib || !viewer || !links) {
      if (!pendingReload || written > pendingReload.written) pendingReload = { bytes, written };
      return;
    }
    if (!unchanged(doc)) return;
    // A highlight made while it loads would be lost with the old document.
    await show(bytes, written, () => unchanged(doc!));
  }

  /** Start opening the PDF as this view needs it. Glyphs are drawn as paths,
   *  not through FontFaces: a book often embeds its fonts again for each page,
   *  and WebKit is slow to load each new face (a fresh page of a book 200 → 70 ms). */
  const openSource = (pdfjs: Lib, source: Parameters<typeof openPdf>[1]) => openPdf(pdfjs, { ...source, ...host.loading, ...VIEWED });

  /** `loaded` is the document shown, saved and annotated from here on. */
  function adopt(loaded: Doc, viewer: Viewer, links: Links) {
    // Typed as `null`, but pdf.js calls it on the first change after a save.
    (loaded.annotationStorage as { onSetModified: (() => void) | null }).onSetModified = scheduleSave;
    readAnnotations = annotationReader(loaded);
    viewer.setDocument(loaded);
    links.setDocument(loaded);
    pages = loaded.numPages;
    doc = loaded;
  }

  /** Show `bytes` (the file's `written`th write) where the reader is, if
   *  `still()` once they're loaded. */
  async function show(bytes: Uint8Array, written: number, still: () => boolean) {
    if (!lib || !viewer || !links) return;
    const loading = openSource(lib, { data: bytes });
    let loaded: Doc;
    try {
      loaded = await loading.promise;
    } catch {
      void loading.destroy();
      return; // keep showing what it showed
    }
    if (closed || gone || !doc || !viewer || !links || !still()) {
      void loading.destroy();
      return;
    }
    const old = task;
    task = loading;
    reloadedAt = place ?? { page: current, top: 0, left: 0, zoom: wanted, wide: over };
    adopt(loaded, viewer, links);
    resetRangeState(bytes.byteLength);
    saved = "";
    generation = written;
    text = null; // worked out again from this document if asked
    pageTexts = null;
    void refreshAnnotations();
    void old?.destroy();
  }

  /** How many highlights and drawings there are to clear. */
  async function annotationCount(): Promise<number> {
    await docReady;
    if (!readAnnotations) return 0;
    return (await readAnnotations()).filter((a) => a.deletable && !toErase.has(a.key)).length;
  }

  /** Delete every highlight and drawing, new or saved (other apps'
   *  annotations stay), and save; the view then shows the file as saved,
   *  so pdf.js's undo starts afresh. Runs in the chain of saves. */
  function clearAnnotations(): Promise<void> {
    clearTimeout(saveTimer);
    return runQueued(async () => {
      if (!doc || !lib || gone) return;
      const [shown, pdfjs] = [doc, lib];
      let cleared: Uint8Array | null = null;
      try {
        const written = await host.save(async () => {
          if (gone) return null;
          const now = await withRangeGuard(shown.annotationStorage.serializable.hash ? shown.saveDocument() : shown.getData());
          cleared = await withoutOrchidAnnotations(pdfjs, now);
          return { bytes: cleared, kept: 0 };
        });
        host.onSaveError(null);
        if (written === null || !cleared) return;
        toErase.clear();
        // A copy: pdf.js hands the bytes it opens to its worker.
        await show((cleared as Uint8Array).slice(), written, () => doc === shown);
      } catch (e) {
        host.onSaveError(errorText(e));
        throw e;
      }
    });
  }


  function openFind() {
    findOpen = true;
    queueMicrotask(() => findBar?.focus());
  }

  function closeFind() {
    findOpen = false;
    bus?.dispatch("findbarclose", { source: null });
    container.focus();
  }

  function find(type: "" | "again", previous = false) {
    if (!query.trim()) {
      matches = null;
      bus?.dispatch("find", {
        source: null,
        type: "",
        query: "",
        caseSensitive: matchCase,
        entireWord: wholeWord,
        highlightAll: false,
        findPrevious: false,
        matchDiacritics: false,
      });
      return;
    }
    bus?.dispatch("find", {
      source: null,
      type,
      query,
      caseSensitive: matchCase,
      entireWord: wholeWord,
      highlightAll: true,
      findPrevious: previous,
      matchDiacritics: false,
    });
  }


  /** A pen stroke has ended: pdf.js would add the next to the same drawing
   *  until the tool changes, so it's made a drawing of its own now (once
   *  pdf.js has taken the stroke's end), and so selects, erases and lists
   *  alone. */
  function onWindowPointerUp() {
    if (!stroking) return;
    stroking = false;
    setTimeout(() => {
      if (tool === "draw" && !hasSelection) editor?.unselectAll();
    });
  }

  /** The zoom menu, the colours and the sliders close on a click elsewhere or Escape. */
  function onWindowPointerDown(e: PointerEvent) {
    const target = e.target as Element;
    if (annotMenu && !target.closest(".context-menu")) annotMenu = null;
    if (zoomOpen && !target.closest(".zoom-wrap")) zoomOpen = false;
    if (colourOpen && !target.closest(".colour-wrap")) colourOpen = false;
    if (strokeOpen && !target.closest(".stroke-wrap")) strokeOpen = false;
    if (moreOpen && !target.closest(".more-wrap")) moreOpen = false;
  }

  /** Escape in an annotation's menu lets go of the annotation too (the menu
   *  keeps the key from pdf.js), which goes back to the select tool. */
  function dismissAnnotMenu() {
    annotMenu = null;
    editor?.unselectAll();
  }

  /** Select all (⌘A or the Edit menu) selects this PDF's text. With nothing
   *  focused, as after a click on the toolbar, WebKit selects the whole
   *  window instead, which starts at the body; a drag never does. */
  function onSelectStart(e: Event) {
    if (!focused || e.target !== document.body) return;
    const at = document.activeElement;
    if (at && at !== document.body && !stage.parentElement!.contains(at)) return;
    e.preventDefault();
    if (tool === "select") textglide?.controller.selectAll();
  }

  /** Escape closes the More menu, wherever focus is (a clicked button
   *  doesn't take it in WebKit). */
  function onWindowKey(e: KeyboardEvent) {
    if (e.key === "Escape") moreOpen = false;
    // Nothing has the focus once a menu closes or a highlight goes: the
    // PDF in the pane in use still takes ⌘Z.
    if (focused && e.target === document.body) undoKey(e);
  }

  /** Escape in the More menu closes it, back on its button. */
  function moreKey(e: KeyboardEvent) {
    if (e.key !== "Escape") return;
    e.preventDefault();
    e.stopPropagation();
    moreOpen = false;
    moreButton?.focus();
  }

  /** Escape in the sliders closes them, back on their button. */
  function strokeKey(e: KeyboardEvent) {
    if (e.key !== "Escape") return;
    e.preventDefault();
    e.stopPropagation();
    strokeOpen = false;
    toolbar.querySelector<HTMLElement>(".stroke-button")?.focus();
  }

  /** Web and mail links open in the browser, never in Orchid's window. */
  function onClick(e: MouseEvent) {
    const link = (e.target as Element).closest("a[href]");
    const href = link?.getAttribute("href") ?? "";
    if (!/^(https?|mailto):/i.test(href)) return;
    e.preventDefault();
    host.openExternal(href);
  }
</script>

<svelte:window
  onpointerdown={(e) => active && onWindowPointerDown(e)}
  onpointerup={() => {
    resetErase();
    if (active) onWindowPointerUp();
  }}
  onpointercancel={() => {
    stroking = false;
    resetErase();
  }}
  onkeydown={(e) => active && onWindowKey(e)}
/>
<svelte:document onselectstart={onSelectStart} onselectionchange={() => active && onSelectionChange()} />

<!-- The colours as dots; the chosen one wears a ring. -->
{#snippet swatches()}
  {#each ANNOTATION_COLORS as c (c.hex)}
    <button
      class="chip swatch"
      role="radio"
      aria-checked={shownColor === c.hex}
      aria-label={c.label}
      disabled={!editing}
      style:--ink={c.hex}
      onclick={() => pickColor(c.hex)}
    >
      <span class="colour-dot"></span>
    </button>
  {/each}
{/snippet}

<!-- svelte-ignore a11y_no_static_element_interactions -->
<div class="pdf-view" onkeydown={onKeydown}>
  <!-- A preview stroke over the thickness and opacity sliders. -->
  {#snippet strokeControls()}
    <svg class="stroke-preview" viewBox="0 0 132 32" aria-hidden="true">
      <path d="M10 20c12-11 24-11 36-2s24 9 36 0 26-9 40-2" stroke={shownColor} stroke-opacity={shownOpacity} stroke-width={shownThickness * 0.75} />
    </svg>
    <label>
      <span>Thickness</span>
      <!-- By level, as the levels aren't evenly apart. -->
      <Slider
        min={0}
        max={levels.length - 1}
        value={levels.indexOf(thick)}
        valuetext={String(thick)}
        disabled={fixedThickness}
        onchange={(i) => pickThickness(levels[i])}
      />
    </label>
    <!-- In percent, so every step is a whole number. -->
    <label>
      <span>Opacity</span>
      <Slider min={10} max={100} step={10} value={Math.round(opaque * 100)} valuetext="{Math.round(opaque * 100)}%" onchange={(v) => pickOpacity(v / 100)} />
    </label>
  {/snippet}
  <div class="toolbar" class:fold-1={fold >= 1} class:fold-2={fold >= 2} class:fold-3={fold >= 3} class:fold-4={fold >= 4} class:fold-5={fold >= 5} class:fold-6={fold >= 6} class:fold-7={fold >= 7} class:fold-8={fold >= 8} class:fold-9={fold >= 9} role="toolbar" aria-label="PDF" bind:this={toolbar}>
    <div class="side">
      <div class="seg nav">
        <button class="chip" aria-label="Previous page" disabled={current <= 1} onclick={() => goTo(current - 1)}>
          <Icon name="chevron-left" />
        </button>
        <span class="folio">
          <label class="count">
            <input
              class="page"
              aria-label="Page"
              inputmode="numeric"
              style:--digits={Math.max(1, pageText.length)}
              bind:value={pageText}
              onchange={goToTyped}
              onkeydown={(e) => e.key === "Enter" && goToTyped()}
              onfocus={(e) => e.currentTarget.select()}
            />
            <span class="of" style:visibility={pages ? null : "hidden"}><span class="long">of {pages || "…"}</span><span class="short">/ {pages || "…"}</span></span>
          </label>
        </span>
        <button class="chip" aria-label="Next page" disabled={current >= pages} onclick={() => goTo(current + 1)}>
          <Icon name="chevron-right" />
        </button>
      </div>
    </div>

    <!-- The tools, then the colour they mark in. -->
    <div class="annot">
      <div class="seg history">
        <button class="chip" aria-label="Undo" disabled={!editing || !canUndo} onclick={() => history("undo")}>
          <Icon name="undo" />
        </button>
        <button class="chip" aria-label="Redo" disabled={!editing || !canRedo} onclick={() => history("redo")}>
          <Icon name="redo" />
        </button>
      </div>
      <div class="seg tool-group" role="radiogroup" aria-label="Tool">
        {#each TOOLS as t (t.tool)}
          <button
            class="chip tool"
            role="radio"
            aria-checked={tool === t.tool}
            aria-label={t.label}
            disabled={!editing}
            onclick={() => setTool(t.tool)}
          >
            <Icon name={t.icon} />
          </button>
        {/each}
      </div>
      <div class="seg swatches" role="radiogroup" aria-label="Colour">
        {@render swatches()}
      </div>
      <!-- In a narrower pane the colours fold into one dot. -->
      <div class="colour-wrap">
        <div class="seg">
          <button
            class="chip swatch colour-button"
            aria-label="Colour"
            aria-haspopup="true"
            aria-expanded={colourOpen}
            disabled={!editing}
            style:--ink={shownColor}
            onclick={() => (colourOpen = !colourOpen)}
          >
            <span class="colour-dot"></span>
          </button>
        </div>
        {#if colourOpen}
          <div class="colour-pop" role="radiogroup" aria-label="Colour">
            {@render swatches()}
          </div>
        {/if}
      </div>
      <!-- How thick freehand highlights and drawings are, and how strongly they show. -->
      <div class="stroke-wrap">
        <div class="seg">
          <button
            class="chip stroke-button"
            aria-label="Thickness and opacity"
            aria-haspopup="true"
            aria-expanded={strokeOpen}
            disabled={!editing}
            onclick={() => (strokeOpen = !strokeOpen)}
          >
            <Icon name="line-weight" />
          </button>
        </div>
        {#if strokeOpen}
          <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
          <div class="stroke-pop strokes" role="group" aria-label="Thickness and opacity" onkeydown={strokeKey} onpointerdown={startSlide}>
            {@render strokeControls()}
          </div>
        {/if}
      </div>
    </div>

    <div class="side end">
      <div class="seg zoom-group">
        <button class="chip" aria-label="Zoom out" onclick={() => zoom(-1)}><Icon name="minus" /></button>
        <div class="zoom-wrap">
          <button class="chip zoom" aria-label="Zoom" aria-haspopup="menu" aria-expanded={zoomOpen} bind:this={zoomButton} onclick={() => (zoomOpen = !zoomOpen)}>
            <!-- Its zoom is known once it's open; "100%" till then would jump. -->
            <span style:visibility={pages ? null : "hidden"}>{Math.round(scale * 100)}%</span>
          </button>
          {#if zoomOpen}
            <!-- svelte-ignore a11y_interactive_supports_focus -->
            <div class="context-menu zoom-menu" role="menu" aria-label="Zoom" onkeydown={(e) => menuKeys(e, e.currentTarget, () => (zoomOpen = false), zoomButton)} {@attach focusMenu}>
              {#each ZOOM_MODES as choice (choice.value)}
                <button role="menuitemradio" tabindex="-1" aria-checked={scaleValue === choice.value} onclick={() => setZoom(choice.value)}>{choice.label}</button>
              {/each}
            </div>
          {/if}
        </div>
        <button class="chip" aria-label="Zoom in" onclick={() => zoom(1)}><Icon name="plus" /></button>
      </div>
      <!-- What a narrow pane has no room for, in the order the bar shows it. -->
      <div class="more-wrap">
        <div class="seg">
          <button class="chip" aria-label="More" aria-haspopup="true" aria-expanded={moreOpen} bind:this={moreButton} onclick={() => (moreOpen = !moreOpen)}>
            <Icon name="ellipsis" />
          </button>
        </div>
        {#if moreOpen && fold >= 5}
          <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
          <div class="more-pop" role="group" aria-label="More" onkeydown={moreKey}>
            {#if fold >= 8}
              <div class="more-items">
                <button disabled={!editing || !canUndo} onclick={() => history("undo")}><Icon name="undo" />Undo</button>
                <button disabled={!editing || !canRedo} onclick={() => history("redo")}><Icon name="redo" />Redo</button>
              </div>
            {/if}
            {#if fold >= 9}
              <div class="more-items" role="radiogroup" aria-label="Tool">
                {#each TOOLS as t (t.tool)}
                  <button role="radio" aria-checked={tool === t.tool} disabled={!editing} onclick={() => { setTool(t.tool); moreOpen = false; }}>
                    <Icon name={t.icon} />{t.label}<kbd>{t.key}</kbd>
                  </button>
                {/each}
              </div>
            {/if}
            {#if fold >= 7}
              <div class="seg more-swatches" role="radiogroup" aria-label="Colour">
                {@render swatches()}
              </div>
            {/if}
            {#if fold >= 6}
              <div class="strokes" role="group" aria-label="Thickness and opacity" onpointerdown={startSlide}>
                {@render strokeControls()}
              </div>
            {/if}
            <div class="more-items">
              <div class="more-zoom">
                <button class="chip" aria-label="Zoom out" onclick={() => zoom(-1)}><Icon name="minus" /></button>
                <span>{Math.round(scale * 100)}%</span>
                <button class="chip" aria-label="Zoom in" onclick={() => zoom(1)}><Icon name="plus" /></button>
              </div>
              <div role="radiogroup" aria-label="Zoom">
                {#each ZOOM_MODES as choice (choice.value)}
                  <button role="radio" aria-checked={scaleValue === choice.value} onclick={() => { setZoom(choice.value); moreOpen = false; }}>{choice.label}</button>
                {/each}
              </div>
            </div>

          </div>
        {/if}
      </div>
    </div>
  </div>
  <div class="stage" class:held={heldWidth !== null} bind:this={stage}>
    {#if error}
      <p class="notice">Couldn't open {host.name}: {error}</p>
    {/if}
    <!-- pdf.js needs an absolutely placed, scrolling container. -->
    <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
    <div
      class="container tool-{tool}"
      bind:this={container}
      style:width={heldWidth === null ? null : `${heldWidth}px`}
      tabindex="0"
      onclick={onClick}
      onpointerdowncapture={onPointerDownCapture}
      ondblclickcapture={(e) => tool === "erase" && e.stopPropagation()}
      onpointermove={(e) => tool === "erase" && e.buttons & 1 && eraseAtMove(e.clientX, e.clientY)}
      onpointerup={() => {
        resetErase();
        scheduleSaveIfEditing();
      }}
      onkeyup={scheduleSaveIfEditing}
      oncontextmenu={openTextMenu}
    >
      <div class="pdfViewer" bind:this={pagesBox}></div>
    </div>
    {#if textMenu}
      <ContextMenu x={textMenu.x} y={textMenu.y} label="Selected text" onclose={() => (textMenu = null)}>
        {#each host.textActions as action (action.label)}
          <button role="menuitem" tabindex="-1" onclick={() => runText(() => withWholeSelection(action.run))}>{action.label}</button>
        {/each}
        {#if editing}
          <button role="menuitem" tabindex="-1" onclick={() => runText(highlightSelected)}>Highlight</button>
        {/if}
        <button role="menuitem" tabindex="-1" onclick={() => runText(() => document.execCommand("copy"))}>Copy</button>
        <button role="menuitem" tabindex="-1" onclick={() => copyQuote(textMenu!.page)}>Copy as quote</button>
        <button role="menuitem" tabindex="-1" onclick={() => copyPageLink(textMenu!.page)}>Copy link to page</button>
      </ContextMenu>
    {/if}
    {#if annotMenu}
      <ContextMenu x={annotMenu.x} y={annotMenu.y} label={inking ? "Drawing" : "Highlight"} back={annotMenu.back} onclose={() => (annotMenu = null)} ondismiss={dismissAnnotMenu}>
        <div class="annot-colours" role="group" aria-label="Colour">
          {#each ANNOTATION_COLORS as c (c.hex)}
            <button class="chip swatch" role="menuitemradio" tabindex="-1" aria-checked={shownColor === c.hex} aria-label={c.label} style:--ink={c.hex} onclick={() => pickColor(c.hex)}>
              <span class="colour-dot"></span>
            </button>
          {/each}
        </div>
        <button role="menuitem" tabindex="-1" class="danger" onclick={deleteSelected}>Delete</button>
      </ContextMenu>
    {/if}
  </div>
  {#if findOpen}
    <FindBar
      label="Find in PDF"
      bind:this={findBar}
      bind:query
      bind:matchCase
      bind:wholeWord
      status={findStatus}
      hasMatches={!!matches?.total}
      onfind={find}
      onclose={closeFind}
    />
  {/if}
</div>

<style>
  /* The module's own base: an app's page styles needn't match Orchid's. */
  .pdf-view {
    font: calc(var(--type-md) * var(--ui-scale))/1.4 var(--font-ui);
    color: var(--fg);
  }
  .pdf-view,
  .pdf-view :global(*) {
    box-sizing: border-box;
  }
  .pdf-view :global(button) {
    font: inherit;
    color: inherit;
  }
  /* Over the button colour above. */
  .pdf-view :global(.context-menu > button.danger) {
    margin-top: 8px;
    color: var(--danger);
  }
  .pdf-view {
    flex: 1;
    min-height: 0;
    display: flex;
    flex-direction: column;
  }
  /* One row at every width: the page box left, the tools centred, zoom
     right. When they don't fit, things fold rather than wrap or
     overlap (see `refold`). The bar is page white, lifted off the grey by
     a shadow rather than a line. Every group (`.seg`) is a row of the
     same 26px chips, so the bar reads as one kit. */
  .toolbar {
    position: relative;
    z-index: 3;
    display: grid;
    grid-template-columns: 1fr auto 1fr;
    align-items: center;
    column-gap: 10px;
    flex-shrink: 0;
    height: calc(38px * var(--ui-scale));
    padding: 0 8px;
    background: var(--bg);
    border-radius: var(--radius-card) var(--radius-card) 0 0;
  }
  .side {
    display: flex;
    align-items: center;
    gap: 6px;
  }
  .side.end {
    justify-content: flex-end;
  }
  .seg {
    display: flex;
    align-items: center;
    gap: 1px;
    padding: 2px;
  }
  .chip {
    position: relative;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    min-width: calc(var(--icon-button) * var(--ui-scale));
    height: calc(var(--icon-button) * var(--ui-scale));
    padding: 0 5px;
    border: 0;
    border-radius: var(--radius-md);
    background: none;
    color: var(--fg-muted);
    cursor: pointer;
    transition:
      background-color 0.12s,
      color 0.12s;
  }
  .chip:hover:not(:disabled) {
    color: var(--fg);
  }
  .chip:disabled {
    opacity: 0.3;
    cursor: default;
  }
  /* The chosen tool, and a chip whose menu is open. */
  .chip[aria-checked="true"],
  .chip[aria-expanded="true"]:not(:disabled),
  .chip[aria-checked="true"]:hover:not(:disabled) {
    background: none;
    color: var(--accent);
  }
  .chip:focus-visible {
    z-index: 1;
    outline: 2px solid var(--accent);
    outline-offset: 1px;
  }

  /* The page box: "4 of 12", the page bold and the count in one quiet
     tone, on the bar itself. A click anywhere on it types a page. */
  .nav {
    white-space: nowrap;
  }
  .folio {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 0 6px 0 2px;
  }
  .count {
    display: flex;
    align-items: center;
    gap: 4px;
    height: 24px;
    padding: 0 3px;
    font: 400 calc(var(--type-md) * var(--ui-scale))/1 var(--font-ui);
    font-variant-numeric: tabular-nums lining-nums;
    cursor: text;
  }
  .page {
    width: calc(var(--digits) * 0.62em + 8px);
    height: 100%;
    padding: 0 4px;
    font: inherit;
    font-weight: 600;
    text-align: center;
    color: var(--fg);
    background: none;
    border: 0;
    outline: none;
  }
  .of {
    color: var(--fg-muted);
  }
  .of .short {
    display: none;
  }

  .annot {
    display: flex;
    align-items: center;
    gap: 6px;
  }

  /* The colours: dots (`.colour-dot`), the chosen one ringed. */
  .swatch {
    min-width: calc(24px * var(--ui-scale));
    padding: 0;
  }

  /* The colour button and its dots, for a narrower pane. */
  .colour-wrap {
    position: relative;
    display: none;
  }
  .colour-pop {
    position: absolute;
    top: calc(100% + 6px);
    left: 50%;
    z-index: 20;
    display: flex;
    gap: 2px;
    padding: 4px;
    transform: translateX(-50%);
    background: var(--bg-raised);
    border-radius: var(--radius-lg);
    box-shadow: var(--shadow-menu);
  }
  .colour-pop .swatch[aria-checked="true"] {
    --ring: var(--bg);
  }

  /* The thickness and opacity sliders, under a preview stroke. */
  .stroke-wrap {
    position: relative;
  }
  .stroke-pop {
    position: absolute;
    top: calc(100% + 6px);
    left: 50%;
    z-index: 20;
    width: calc(236px * var(--ui-scale));
    box-sizing: border-box;
    container-type: inline-size;
    padding: 10px 12px 12px;
    transform: translateX(-50%);
    background: var(--bg-raised);
    border-radius: var(--radius-lg);
    box-shadow: var(--shadow-menu);
  }
  .stroke-preview {
    width: 100%;
    height: 32px;
    fill: none;
    stroke-linecap: round;
  }
  /* The labels' column as wide as the longer label, at any interface size. */
  .strokes {
    display: grid;
    grid-template-columns: max-content 1fr;
    gap: 10px;
    font: 400 calc(var(--type-sm) * var(--ui-scale))/1 var(--font-ui);
    color: var(--fg-muted);
  }
  .strokes > * {
    grid-column: 1 / -1;
  }
  .strokes label {
    display: grid;
    grid-template-columns: subgrid;
    align-items: center;
    column-gap: 14px;
  }

  .zoom-wrap {
    position: relative;
  }
  .zoom {
    gap: 3px;
    min-width: 58px;
    padding: 0 4px 0 7px;
    color: var(--fg);
    font: 500 calc(var(--type-md) * var(--ui-scale))/1 var(--font-ui);
    font-variant-numeric: tabular-nums lining-nums;
    white-space: nowrap;
  }
  /* The zoom modes, a list like the app's other menus (− and + step). */
  .zoom-menu {
    position: absolute;
    top: calc(100% + 8px);
    right: -28px;
    min-width: 12rem;
  }
  .zoom-menu button {
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
  }
  .zoom-menu button:focus-visible {
    outline: none;
    background: var(--bg-hover);
  }

  /* Fold 1: the dots become one, and "of 12" becomes "/12". */
  .fold-1 .swatches {
    display: none;
  }
  .fold-1 .colour-wrap {
    display: block;
  }
  .fold-1 .of .long {
    display: none;
  }
  .fold-1 .of .short {
    display: inline;
  }
  .fold-1 .folio {
    gap: 6px;
    padding: 0 2px;
  }
  .fold-1 .zoom {
    min-width: 0;
  }

  /* Fold 2: the sides take what they need, and the tools centre in the
     rest. */
  .toolbar.fold-2 {
    grid-template-columns: auto 1fr auto;
    column-gap: 4px;
    padding: 0 4px;
  }
  .fold-2 > .annot {
    justify-self: center;
    gap: 4px;
  }
  .fold-2 .zoom {
    padding: 0 7px;
  }
  /* Near the pane's end now, so the dots open leftward. */
  .fold-2 .colour-pop {
    left: auto;
    right: -2px;
    transform: none;
  }
  /* The sliders hang from the bar's end, as the More menu does, so in a
     pane narrower than them they shrink to it rather than run off its far
     side. */
  .fold-2 .stroke-wrap {
    position: static;
  }
  .fold-2 .stroke-pop {
    top: calc(100% + 2px);
    left: auto;
    right: 4px;
    width: min(calc(236px * var(--ui-scale)), calc(100% - 8px));
    transform: none;
  }

  /* Fold 3: narrower chips, and the page box without its count. */
  .fold-3 .chip {
    min-width: 22px;
    padding: 0 3px;
  }
  .fold-3 .of {
    display: none;
  }
  .fold-3 .count {
    padding: 0 3px;
  }
  /* Fold 4: the page box alone (typing a page still goes there). */
  .fold-4 .nav > .chip {
    display: none;
  }

  /* Folds 5 to 9: whole groups go into the More menu, least used first. */
  .more-wrap {
    display: none;
  }
  .fold-5 .more-wrap {
    display: block;
  }
  .fold-5 .zoom-group,
  .fold-6 .stroke-wrap,
  .fold-7 .colour-wrap,
  .fold-8 .history,
  .fold-9 .tool-group {
    display: none;
  }
  /* The menu hangs from the bar's end rather than the button's, so in a
     pane narrower than it, it shrinks to the pane instead of running off
     its far side. */
  .more-pop {
    position: absolute;
    top: calc(100% + 2px);
    right: 4px;
    z-index: 20;
    display: grid;
    gap: 10px;
    width: min(236px, calc(100% - 8px));
    box-sizing: border-box;
    container-type: inline-size;
    padding: var(--list-pad);
    background: var(--bg-raised);
    border-radius: var(--radius-lg);
    box-shadow: var(--shadow-menu);
    font: 400 calc(var(--type-md) * var(--ui-scale))/1 var(--font-ui);
  }
  .more-items {
    display: grid;
  }
  .more-items button:not(.chip) {
    display: flex;
    align-items: center;
    gap: var(--gap);
    width: 100%;
    min-height: calc(var(--row) * var(--ui-scale));
    padding: 0 var(--row-pad);
    border: 0;
    border-radius: var(--radius-md);
    background: none;
    color: var(--fg);
    font: inherit;
    text-align: left;
    cursor: pointer;
  }
  .more-items button:not(.chip):hover:not(:disabled) {
    color: var(--accent);
  }
  .more-items button:not(.chip):focus-visible {
    outline: none;
    background: var(--bg-hover);
  }
  .more-items button:disabled {
    opacity: 0.4;
    cursor: default;
  }
  .more-items [aria-checked="true"] {
    background: var(--accent-soft);
    color: var(--accent);
  }
  .more-items kbd {
    margin-left: auto;
    color: var(--fg-muted);
    font: inherit;
  }
  .more-zoom {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 0 4px;
    min-height: calc(var(--row) * var(--ui-scale));
    font-variant-numeric: tabular-nums;
  }
  /* Every part starts on the items' text: the dots and − inset by their
     chips' own padding. */
  .more-swatches {
    flex-wrap: wrap;
    padding: 0 3px;
  }
  .more-swatches .swatch[aria-checked="true"] {
    --ring: var(--bg-raised);
  }
  .more-pop .strokes {
    padding: 4px var(--row-pad) 8px;
  }
  /* Too narrow for a label beside its slider: the label goes above. */
  @container (width < 200px) {
    .strokes label {
      grid-template-columns: 1fr;
      row-gap: 8px;
    }
  }

  .stage {
    position: relative;
    flex: 1;
    min-height: 0;
    background: var(--bg-alt);
  }
  .container {
    position: absolute;
    inset: 0;
    overflow: auto;
    outline: none;
    /* Or WebKit gives every page after a drawn one layers of its own (~2,300
       for a 581-page book), and those near the view a page-sized picture. */
    isolation: isolate;
  }
  /* Held while a sidebar's edge is dragged (see `hold`): moved with the pane, never
     laid out or painted again until it's let go. */
  .stage.held {
    overflow: clip;
  }
  .stage.held > .container {
    right: auto;
    left: 50%;
    transform: translateX(-50%);
    contain: strict;
    will-change: transform;
  }
  .stage.held :global(.pdfViewer) {
    will-change: transform;
  }
  /* The text tool selects text; the freehand highlighter and the pen draw
     over it too. */
  .container.tool-text :global(.textLayer),
  .container.tool-text :global(.textLayer span) {
    cursor: text;
  }
  .container:is(.tool-freehand, .tool-draw) :global(:is(.textLayer, .annotationEditorLayer)) {
    cursor: crosshair;
    user-select: none;
    -webkit-user-select: none;
  }
  .container:is(.tool-freehand, .tool-draw, .tool-erase) :global(.textLayer :is(span, br)) {
    pointer-events: none;
  }
  /* The freehand highlight being drawn (the last one on its page, whose text
     layer is `free` until it's let go) is hidden: WebKit repaints its SVG late
     or not at all while it changes, so the viewer paints the stroke on a
     canvas under the text instead (paintFreehand). */
  .container :global(.page:has(> .textLayer.free) > .canvasWrapper > svg.highlight.free:last-of-type) {
    visibility: hidden;
  }
  .container :global(.page > canvas.freehand-live) {
    position: absolute;
    pointer-events: none;
  }
  /* A stroke can start on a highlight: pdf.js would select it instead. */
  .container:is(.tool-freehand, .tool-draw) :global(.highlightEditor .internal) {
    pointer-events: none;
  }
  /* A drawing's element is its whole box: it never takes the pointer (Orchid
     finds a drawing on its line, see drawingAt), so a stroke can start in
     another's box and text beside one can be selected. */
  .container :global(.annotationEditorLayer .inkEditor) {
    pointer-events: none;
  }
  /* Nor when pdf.js looks for what a second click landed on, which would
     reopen any drawing whose box holds it. */
  .container :global(.annotationEditorLayer.getElements > .inkEditor) {
    pointer-events: none !important;
  }
  /* A freehand highlight saved in the file takes the pointer on its line,
     not over its whole box (so text beside it can still be selected). */
  .container :global(.annotationLayer section.inkAnnotation) {
    pointer-events: none;
  }
  .container :global(.annotationLayer:not(.disabled) section.inkAnnotation polyline) {
    pointer-events: stroke;
  }
  /* The eraser takes a highlight made since the PDF opened even while
     pdf.js is still switching to the eraser's mode. A right-click looks for
     one under it (highlightAt). */
  .container.tool-erase :global(.highlightEditor .internal),
  .container.hit-highlights :global(:is(.highlightEditor .internal, section.highlightAnnotation)) {
    pointer-events: auto;
  }
  /* The select tool selects text, highlighted or not: no highlight or
     drawing takes the pointer. */
  .container.tool-select:not(.hit-highlights) :global(:is(.highlightEditor, .highlightEditor .internal, section.highlightAnnotation, section.inkAnnotation, section.inkAnnotation polyline)) {
    pointer-events: none;
  }
  /* The right-click menu over a highlight or drawing: its colours in a row,
     then Delete. */
  .annot-colours {
    display: flex;
    gap: 2px;
    padding: 2px 4px 0;
  }
  .annot-colours.annot-colours button {
    padding: 5px 10px;
  }
  .annot-colours.annot-colours button:focus-visible {
    outline: none;
    background: var(--bg-hover);
  }
  /* The eraser selects nothing; a highlight under it outlines as it would go. */
  .container.tool-erase {
    --eraser: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='22' height='22' viewBox='0 0 24 24' fill='white' stroke='black' stroke-width='1.8' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='m7 21-4.3-4.3c-1-1-1-2.5 0-3.4l9.6-9.6c1-1 2.5-1 3.4 0l5.6 5.6c1 1 1 2.5 0 3.4L13 21'/%3E%3Cpath d='M22 21H7'/%3E%3Cpath d='m5 11 9 9'/%3E%3C/svg%3E") 4 20, crosshair;
  }
  .container.tool-erase :global(:is(.textLayer, .annotationEditorLayer, .highlightEditor .internal)) {
    cursor: var(--eraser);
    user-select: none;
    -webkit-user-select: none;
  }
  /* A selected highlight: outlined in the accent (the toolbar's swatches
     recolour it). */
  .container {
    --outline-color: var(--accent);
    --hover-outline-color: color-mix(in srgb, var(--accent) 45%, transparent);
    --textglide-color: var(--accent);
    --textglide-opacity: 0.22;
    --textglide-bar-color: var(--accent);
  }
  /* No floating bar on a selected highlight or drawing: Delete, the eraser,
     its right-click menu and the Annotations panel delete it. */
  .container :global(.annotationEditorLayer .editToolbar) {
    display: none;
  }
  /* pdf.js builds its outlines from these on :root, so the built ones are
     declared again here too. A selected drawing is outlined in the accent,
     like a highlight, without pdf.js's grey ring or its resize handles. */
  .container :global(.annotationEditorLayer) {
    --outline-color: var(--accent);
    --hover-outline-color: color-mix(in srgb, var(--accent) 45%, transparent);
    --outline-around-color: transparent;
    --editor-selection-outline: solid var(--outline-width) var(--outline-color);
    --hover-outline: solid var(--outline-width) var(--hover-outline-color);
    --focus-outline-around: solid var(--outline-around-width) transparent;
    --hover-outline-around: solid var(--outline-around-width) transparent;
  }
  .container :global(.annotationEditorLayer .inkEditor > .resizers) {
    display: none;
  }
  /* Find matches in the theme's colours (pdf.js's own are green and pink). */
  .container :global(.textLayer .highlight) {
    --highlight-bg-color: var(--mark);
    --highlight-selected-bg-color: color-mix(in srgb, var(--accent) 40%, transparent);
  }
  /* A match inside a line is drawn by a box on the printed word (findMarks.ts). */
  .container :global(.textLayer .highlight > i) {
    position: absolute;
    inset-block: -0.08em;
    box-sizing: content-box;
    margin-left: -1px;
    padding-inline: 1px;
    border-radius: inherit;
    background-color: var(--highlight-bg-color);
  }
  .container :global(.textLayer .highlight.selected > i) {
    background-color: var(--highlight-selected-bg-color);
  }
  .container :global(.textLayer .highlight:has(> i)),
  .container :global(.textLayer.placing .highlight) {
    background-color: transparent;
  }
  /* Pages sit on the grey, a little apart, like Firefox. */
  .container :global(.pdfViewer .page) {
    margin: var(--page-gap) auto;
    border: 0;
    box-shadow: var(--page-shadow);
  }
  /* Each page's drawing is a layer of its own. Otherwise WebKit paints the
     canvases again whenever anything near them changes: a folder opening
     (pdf.js touches every text layer on any click in the window) or the
     sidebar being dragged costs ~100 ms a frame on a Retina screen. */
  .container :global(.pdfViewer .canvasWrapper canvas) {
    will-change: transform;
  }
  /* A text layer with nothing to show (its text is see-through, and the
     selection is drawn under it) isn't painted: WebKit would keep a picture
     of it as big as the page's own (~26 MB). Find's matches do show. */
  .container :global(.textLayer.selectionRendering:not(:has(.highlight))) {
    opacity: 0;
  }
  /* The first page starts right under the toolbar. */
  .container :global(.pdfViewer .page:first-child) {
    margin-top: 0;
  }
  .notice {
    position: absolute;
    inset: 0;
    margin: 0;
    padding: 2rem;
    color: var(--fg-muted);
  }
</style>
