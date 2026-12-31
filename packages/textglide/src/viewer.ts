import { buildPageLayoutFromTextContent } from "./layout.ts";
import { createPdfSelection, type PdfSelectionController } from "./selection.ts";
import type { LetterWidths, PageLayout, PdfSelectionOptions, PdfTextItemLike, PdfTextStyles } from "./types.ts";

/** `PermissionFlag.COPY` in pdf.js. */
const PERMISSION_COPY = 0x10;

type TextContentLike = { items: readonly unknown[]; styles?: unknown };
type ViewportLike = { width: number; height: number; rotation?: number; transform?: readonly number[] };

type PdfPageLike = {
  rotate: number;
  getTextContent: (params?: { disableNormalization?: boolean }) => Promise<TextContentLike>;
  getViewport: (params: { scale: number; rotation?: number }) => ViewportLike;
};

type PageViewLike = {
  div: HTMLElement;
  pdfPage?: PdfPageLike | null;
  textLayer?: { div: HTMLElement; highlighter?: { textDivs?: readonly HTMLElement[] | null } | null } | null;
  canvas?: HTMLCanvasElement | null;
};

/** The parts of pdf.js `PDFViewer` (and `PDFSinglePageViewer`) that the adapter reads. */
export type PdfViewerLike = {
  container: HTMLElement;
  eventBus: {
    on: (name: string, listener: (event: any) => void) => void;
    off: (name: string, listener: (event: any) => void) => void;
  };
  pagesCount: number;
  pagesRotation: number;
  pdfDocument?: {
    getPage: (page: number) => Promise<PdfPageLike>;
    /** An array in PDF.js 5, a Set in PDF.js 6. */
    getPermissions?: () => Promise<Iterable<number> | ArrayLike<number> | null>;
  } | null;
  getPageView: (index: number) => unknown;
};

export type AttachTextglideOptions = Omit<PdfSelectionOptions, "scroller" | "pageCount" | "loadPageLayout"> & {
  /**
   * Set this when the viewer was created with `enablePermissions: true`. Documents that forbid
   * copying then keep the viewer's own text layer, which blocks it (default: false, as in pdf.js).
   */
  enablePermissions?: boolean;
  /**
   * Widths of the letters on a page, for a viewer opened with `disableFontFace: true`: the PDF's
   * fonts are then never loaded, so letters can't be measured with them.
   */
  letterWidths?: (page: object) => ReturnType<LetterWidths>;
};

export type TextglideAttachment = {
  controller: PdfSelectionController;
  /** Remove every listener and overlay and hand selection back to the browser. */
  detach: () => void;
};

/**
 * The text layer's spans, paired 1:1 with the items that produced them: from the array its search
 * highlighter holds, else from the page. pdf.js adds no element for an empty item, so there those get
 * a detached placeholder, and it takes the role off a line with an annotation, so they may not pair.
 * Returns null when the two do not line up.
 */
function pairTextDivs(
  textLayer: HTMLElement,
  items: readonly PdfTextItemLike[],
  own?: readonly HTMLElement[] | null,
): HTMLElement[] | null {
  if (own?.length === items.length && items.every((item, i) => (own[i].textContent ?? "") === (item.str ?? ""))) return [...own];
  const spans = textLayer.querySelectorAll<HTMLElement>('span[role="presentation"]');
  const placeholder = textLayer.ownerDocument.createElement("span");
  const divs: HTMLElement[] = [];
  let next = 0;
  for (const item of items) {
    if (!item.str) {
      divs.push(placeholder);
      continue;
    }
    const span = spans[next++];
    if (span?.textContent !== item.str) return null;
    divs.push(span);
  }
  return next === spans.length ? divs : null;
}

/**
 * Add textglide to a stock pdf.js viewer:
 *
 *     const pdfViewer = new PDFViewer({ container, eventBus, linkService });
 *     attachTextglide(pdfViewer);
 *
 * Pages are registered as their text layers render, released as the viewer evicts them, and read
 * straight from the document when a selection covers pages that were never on screen.
 */
export function attachTextglide(viewer: PdfViewerLike, options: AttachTextglideOptions = {}): TextglideAttachment {
  const { enablePermissions = false, letterWidths, ...selectionOptions } = options;
  /** Latest render per page. A newer render, an eviction or another document makes an older one stale. */
  type Mounted = { textLayer: HTMLElement; dispose?: () => void; register?: () => void; stale?: boolean };
  const mounted = new Map<number, Mounted>();
  /** Pages that are off the screen but not gone, when the viewer shows one page at a time. */
  const away = new Map<number, HTMLElement>();
  let permission: { of: object; copy: Promise<boolean> } | null = null;

  const readText = async (page: PdfPageLike) =>
    // The text layer is built without normalization, so ask for the same strings
    (await page.getTextContent({ disableNormalization: true })) as { items: PdfTextItemLike[]; styles?: PdfTextStyles };

  const mayCopy = (): Promise<boolean> => {
    const { pdfDocument } = viewer;
    if (!enablePermissions || !pdfDocument) return Promise.resolve(!enablePermissions);
    if (permission?.of !== pdfDocument) {
      const flags = Promise.resolve(pdfDocument.getPermissions?.());
      permission = { of: pdfDocument, copy: flags.then((all) => !all || Array.from(all).includes(PERMISSION_COPY)) };
    }
    return permission.copy;
  };

  const loadPageLayout = async (pageNumber: number): Promise<PageLayout | null> => {
    if (!(await mayCopy())) return null;
    const page = await viewer.pdfDocument?.getPage(pageNumber);
    if (!page) return null;
    const rotation = (page.rotate + viewer.pagesRotation) % 360;
    return buildPageLayoutFromTextContent(pageNumber, await readText(page), page.getViewport({ scale: 1, rotation }));
  };

  const controller = createPdfSelection({
    ...selectionOptions,
    scroller: viewer.container,
    loadPageLayout,
    get pageCount() {
      return viewer.pagesCount;
    },
  });

  const release = (pageNumber: number) => {
    mounted.get(pageNumber)?.dispose?.();
    mounted.delete(pageNumber);
  };

  const textLayerOf = (pageNumber: number) => (viewer.getPageView(pageNumber - 1) as PageViewLike | undefined)?.textLayer?.div;

  /** The viewer drops far-away pages without an event, but only ever while it renders another one. */
  const releaseEvicted = () => {
    for (const [pageNumber, { textLayer }] of mounted) {
      if (textLayer.isConnected) continue;
      release(pageNumber);
      away.set(pageNumber, textLayer);
    }
    for (const [pageNumber, textLayer] of away) if (textLayerOf(pageNumber) !== textLayer) away.delete(pageNumber);
  };

  /** A page that comes back as it was is not rendered again, so nothing else tells of it. */
  const onViewChanged = () => {
    for (const [pageNumber, textLayer] of away) if (textLayer.isConnected) void onTextLayerRendered({ pageNumber });
  };

  const onTextLayerRendered = async ({ pageNumber, error }: { pageNumber: number; error?: unknown }) => {
    releaseEvicted();
    const view = viewer.getPageView(pageNumber - 1) as PageViewLike | undefined;
    const textLayer = view?.textLayer?.div;
    if (error || !view?.pdfPage || !textLayer) return;

    away.delete(pageNumber);
    const entry: Mounted = { textLayer };
    // The previous registration stays until this one replaces it, so a zoom never flashes empty
    const previous = mounted.get(pageNumber);
    entry.dispose = previous?.dispose;
    mounted.set(pageNumber, entry);
    try {
      const [text, allowed] = await Promise.all([readText(view.pdfPage), mayCopy()]);
      if (!allowed || mounted.get(pageNumber) !== entry) return;
      if (!textLayer.isConnected) {
        // A viewer of single pages renders the next one before it shows it
        release(pageNumber);
        away.set(pageNumber, textLayer);
        return;
      }
      // While the next zoom is on its way the text is hidden and has no size. It is rendered again after that
      if (textLayer.hidden) return;
      const textDivs = pairTextDivs(textLayer, text.items, view.textLayer?.highlighter?.textDivs);
      const { pdfPage } = view;
      entry.register = () => {
        entry.stale = false;
        entry.dispose = controller.registerPage({
          page: pageNumber,
          pageElement: view.div,
          textLayer,
          canvas: view.canvas,
          ...(textDivs ? { items: text.items, styles: text.styles, textDivs } : {}),
          ...(letterWidths ? { letterWidths: () => letterWidths(pdfPage) } : {}),
        });
      };
      entry.register();
    } catch {
      // The document was closed while its text was loading
    }
  };

  /**
   * Marking search matches replaces the text of their lines, which the page was registered with.
   * It's read again only once a press may select from it, not at each key typed in the search.
   */
  const onMatchesMarked = ({ pageIndex }: { pageIndex: number }) => {
    for (const [pageNumber, entry] of mounted) if (pageIndex < 0 || pageNumber === pageIndex + 1) entry.stale = true;
  };
  const onPress = () => {
    for (const entry of mounted.values()) if (entry.stale && entry.textLayer.isConnected && !entry.textLayer.hidden) entry.register?.();
  };

  const onPagesDestroy = () => {
    mounted.clear();
    away.clear();
    permission = null; // it holds the document
    controller.reset();
  };

  const { eventBus } = viewer;
  eventBus.on("textlayerrendered", onTextLayerRendered);
  eventBus.on("pagesdestroy", onPagesDestroy);
  eventBus.on("updatetextlayermatches", onMatchesMarked);
  viewer.container.addEventListener("pointerdown", onPress, { capture: true });
  eventBus.on("updateviewarea", onViewChanged);
  // Pages that finished rendering before this call will not announce themselves again
  for (let i = 0; i < viewer.pagesCount; i++) {
    if ((viewer.getPageView(i) as PageViewLike | undefined)?.textLayer?.div.querySelector(".endOfContent")) {
      void onTextLayerRendered({ pageNumber: i + 1 });
    }
  }

  return {
    controller,
    detach: () => {
      eventBus.off("textlayerrendered", onTextLayerRendered);
      eventBus.off("pagesdestroy", onPagesDestroy);
      eventBus.off("updatetextlayermatches", onMatchesMarked);
      viewer.container.removeEventListener("pointerdown", onPress, { capture: true });
      eventBus.off("updateviewarea", onViewChanged);
      mounted.clear();
      away.clear();
      permission = null;
      controller.destroy();
    },
  };
}
