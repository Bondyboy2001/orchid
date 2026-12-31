// pdf.js, loaded the first time a PDF is opened (it's large), with its
// worker and the viewer's styles; and what is read from a document: its
// text, outline and annotations. Part of the PDF module.
import { ANNOTATION_KINDS, byPosition, colourCss, documentText, isOrchidAnnotation, kindOf, openingHighlight, pageText, quadBoxes, TEXT_KINDS, textUnder, type PageAnnotation, type PdfAnnotation, type PdfOutlineItem } from "./model";
import type { PdfHost } from "./host";
import workerSrc from "pdfjs-dist/build/pdf.worker.min.mjs?url";
import jbig2Src from "pdfjs-dist/wasm/jbig2.wasm?url";
import openjpegSrc from "pdfjs-dist/wasm/openjpeg.wasm?url";

type Lib = typeof import("pdfjs-dist");
type Viewer = typeof import("pdfjs-dist/web/pdf_viewer.mjs");
type Textglide = Pick<typeof import("textglide"), "attachTextglide">;

/** A page's canvas holds at most this many pixels (~32 MB), not pdf.js's
 *  128 MB default; a page bigger on screen is drawn at fewer and stretched. */
export const MAX_CANVAS_PIXELS = 8_388_608;

/** The same for a page in the viewer (~64 MB), so one fitted to the pane is
 *  drawn once, whole: A4 across a Mac's screen is 13 million pixels. Over the
 *  limit by much, pdf.js draws the part in view again and again as it
 *  scrolls, over a blurry page, which flashed (see vite.ts). */
export const MAX_PAGE_PIXELS = 16_777_216;

/** The smallest q (CSS px) covering whole device pixels at `ratio`, if
 *  it's a fraction p/q of small whole numbers (a window zoom: 83% on Retina
 *  is 5/3); else 1. As vite.ts's patch's `pixelFraction`. */
function pixelStep(ratio: number): number {
  for (let q = 1; q <= 8; q++) if (Math.abs(ratio * q - Math.round(ratio * q)) < 1e-3) return q;
  return 1;
}

/** The box (CSS px) to lay a page of about `width` × `height` out at, so
 *  it covers whole device pixels: at a fractional pixel ratio a page
 *  between them is stretched onto the screen, soft. The viewer's pages are
 *  sized so by vite.ts's patch; pages drawn outside it use this. */
export function wholePixelBox(width: number, height: number): { width: number; height: number } {
  const q = pixelStep(window.devicePixelRatio || 1);
  const whole = (x: number) => Math.max(q, Math.floor(x / q + 1e-3) * q);
  return { width: whole(width), height: whole(height) };
}

/** A canvas's size in pixels for a page `width` × `height` CSS px on
 *  screen: a pixel for each device pixel it covers (as the viewer's), fewer
 *  past `MAX_CANVAS_PIXELS`. */
export function canvasPixels(width: number, height: number): { width: number; height: number } {
  const ratio = window.devicePixelRatio || 1;
  const fit = Math.min(1, Math.sqrt(MAX_CANVAS_PIXELS / (width * ratio * height * ratio)));
  const pixels = (cssPixels: number) => Math.max(1, Math.round(cssPixels * ratio * fit));
  return { width: pixels(width), height: pixels(height) };
}

type UrlOrData =
  | { url: string }
  | { data: Uint8Array }
  | {
      range: {
        length: number;
        initialData: Uint8Array;
        read(begin: number, end: number): Promise<Uint8Array>;
        onError?: (err: unknown) => void;
      };
    };

/** Where a PDF comes from, and how pdf.js loads it. */
type Source = UrlOrData & Partial<PdfHost["loading"]> & { disableFontFace?: boolean; fontExtraProperties?: boolean };

/** How the PDF view opens a file: letters drawn as shapes, and the fonts' names kept, which copying formulas as LaTeX reads. */
export const VIEWED = { disableFontFace: true, fontExtraProperties: true } as const;

/** pdf.js's decoders for the pictures scanned pages are made of: JBIG2 and
 *  fax in one, JPEG 2000 in the other. Without them the pages are blank. */
const DECODERS: Record<string, string> = { "jbig2.wasm": jbig2Src, "openjpeg.wasm": openjpegSrc };

/** Hands pdf.js's worker the decoder it asks for, the first time a page
 *  needs it. pdf.js would take them from one folder by name; the build
 *  gives each its own address. */
class Decoders {
  async fetch({ filename }: { kind: string; filename: string }): Promise<Uint8Array> {
    const url = DECODERS[filename];
    if (!url) throw new Error(`Not bundled: ${filename}`);
    const response = await fetch(url);
    if (!response.ok) throw new Error(`Couldn't load ${filename}`);
    return new Uint8Array(await response.arrayBuffer());
  }
}

/** Open a PDF as every view does: on the one shared worker, its pages drawn
 *  with the GPU (pdf.js's `enableHWA`). */
export function openPdf(lib: Lib, source: Source) {
  if ("range" in source) {
    const { range, disableFontFace, fontExtraProperties } = source;
    if (range.initialData.byteLength >= range.length) {
      return lib.getDocument({ data: range.initialData, disableFontFace, fontExtraProperties, worker: sharedWorker(lib), enableHWA: true, BinaryDataFactory: Decoders });
    }
    const { range: _range, ...rest } = source;
    let aborted = false;
    class RangeTransport extends lib.PDFDataRangeTransport {
      requestDataRange(begin: number, end: number) {
        const stop = Math.min(end, range.length);
        void range.read(begin, stop).then(
          (bytes) => {
            if (aborted) return;
            if (bytes.byteLength !== stop - begin) {
              const err = new Error(`Short PDF range read (${bytes.byteLength} of ${stop - begin} bytes)`);
              range.onError?.(err);
              return;
            }
            this.onDataRange(begin, bytes);
          },
          (err) => {
            if (!aborted) range.onError?.(err);
          },
        );
      }
      abort() {
        aborted = true;
      }
    }
    const transport = new RangeTransport(range.length, range.initialData);
    return lib.getDocument({ ...rest, range: transport, worker: sharedWorker(lib), enableHWA: true, BinaryDataFactory: Decoders });
  }
  return lib.getDocument({ ...source, worker: sharedWorker(lib), enableHWA: true, BinaryDataFactory: Decoders });
}

/** A PDF opened by parts of its file: `failure` rejects once a part can't be read. */
interface RangedPdf {
  length: number;
  task: ReturnType<typeof openPdf>;
  failure: Promise<never>;
}

/** Open the PDF `openRange` reads. */
export async function openRanged(lib: Lib, openRange: NonNullable<PdfHost["openRange"]>, loading: PdfHost["loading"]): Promise<RangedPdf> {
  const opened = await openRange(loading.rangeChunkSize);
  let fail: (err: unknown) => void;
  const failure = new Promise<never>((_resolve, reject) => (fail = reject));
  failure.catch(() => {});
  const task = openPdf(lib, { range: { ...opened, onError: (err) => fail(err) }, ...loading, ...VIEWED });
  return { length: opened.length, task, failure };
}

/** How long a PDF opened ahead waits for its view. */
const AHEAD_MS = 2000;
let ahead: { key: string; generation: number; pdf: Promise<RangedPdf>; timer: ReturnType<typeof setTimeout> } | null = null;

function dropAhead() {
  if (!ahead) return;
  clearTimeout(ahead.timer);
  void ahead.pdf.then((p) => p.task.destroy()).catch(() => {});
  ahead = null;
}

/** Start opening a PDF whose view is about to be made (its file is being
 *  clicked). `generation`: its last write, as `PdfHost.generation`. */
export function openAhead(key: string, generation: number, openRange: NonNullable<PdfHost["openRange"]>, loading: PdfHost["loading"]) {
  dropAhead();
  const pdf = loadPdfjs().then(({ lib }) => openRanged(lib, openRange, loading));
  // Heard by whoever takes it, both as it opens and as pdf.js reads it.
  pdf.then((p) => p.task.promise).catch(() => {});
  ahead = { key, generation, pdf, timer: setTimeout(dropAhead, AHEAD_MS) };
}

/** The PDF opened ahead for `key`, unless it has been written since. */
export function takeAhead(key: string, generation: number): Promise<RangedPdf> | null {
  if (ahead?.key !== key) return null;
  if (ahead.generation !== generation) {
    dropAhead();
    return null;
  }
  clearTimeout(ahead.timer);
  const { pdf } = ahead;
  ahead = null;
  return pdf;
}

let loading: Promise<{ lib: Lib; viewer: Viewer; textglide: Textglide }> | null = null;
/** pdf.js's worker thread, started before pdf.js itself has loaded. */
let port: Worker | undefined;

/** Starts `port`; true once it's up, false if it failed to load. Given a
 *  ready-made port, pdf.js doesn't watch for that itself. */
function startWorker(): Promise<boolean> {
  const w = (port = new Worker(workerSrc, { type: "module" }));
  return new Promise((resolve) => {
    const ac = new AbortController();
    const done = (up: boolean) => {
      ac.abort();
      if (!up) w.terminate();
      resolve(up);
    };
    w.addEventListener("message", (e) => e.data?.action === "ready" && done(true), { signal: ac.signal });
    w.addEventListener("error", () => done(false), { signal: ac.signal });
  });
}

export function loadPdfjs() {
  loading ??= (async () => {
    // Started first, the worker and CSS load while pdf.js loads, not after it.
    const booted = startWorker();
    const cssP = import("pdfjs-dist/web/pdf_viewer.css?inline");
    const textglideCssP = import("textglide/styles.css?inline");
    const textglideP = import("textglide");
    const lib = await import("pdfjs-dist");
    lib.GlobalWorkerOptions.workerSrc = workerSrc;
    // The viewer module finds the library through this global.
    (globalThis as { pdfjsLib?: Lib }).pdfjsLib = lib;
    const [viewer, css, textglideCss, textglide, up] = await Promise.all([
      import("pdfjs-dist/web/pdf_viewer.mjs"),
      cssP,
      textglideCssP,
      textglideP,
      booted,
    ]);
    if (!up) port = undefined;
    sharedWorker(lib);
    addScopedStyles(`${css.default}\n${textglideCss.default}`);
    performance.mark?.("orchid:pdfjs-ready");
    return { lib, viewer, textglide };
  })();
  return loading;
}

let worker: import("pdfjs-dist").PDFWorker | null = null;

/** One worker for every PDF shown (viewers and embeds), rather than a
 *  thread, and pdf.js's script parsed again, each. Without `port` (it
 *  failed to load), pdf.js's own, which falls back to the main thread. */
function sharedWorker(lib: Lib) {
  worker ??= port ? lib.PDFWorker.create({ port }) : new lib.PDFWorker();
  return worker;
}

/** pdf.js's styles, kept inside `.pdf-view`: the sheet has global rules
 *  (`.sidebar`, `:root` variables) that would otherwise restyle the app. */
function addScopedStyles(css: string) {
  const style = document.createElement("style");
  style.dataset.pdfjs = "";
  style.textContent = `@scope (.pdf-view) {\n${css.replaceAll(":root", ":scope")}\n}`;
  document.head.append(style);
}

/** Each page of `doc`'s text, in order (blank pages as ""). */
export async function pagesOf(doc: import("pdfjs-dist").PDFDocumentProxy): Promise<string[]> {
  // Bound in-flight pages so the worker stays fed without holding all decoded
  // page proxies and text content objects in memory at once.
  const pages = new Array<string>(doc.numPages);
  let next = 0;
  const workers = Math.min(8, doc.numPages);
  await Promise.all(
    Array.from({ length: workers }, async () => {
      while (next < doc.numPages) {
        const i = next++;
        const page = await doc.getPage(i + 1);
        try {
          pages[i] = pageText((await page.getTextContent()).items as { str?: string; hasEOL?: boolean }[]);
        } finally {
          page.cleanup();
        }
      }
    }),
  );
  return pages;
}

/** The text of `doc`, its contents then page by page (see `documentText`). */
export async function textOf(
  doc: import("pdfjs-dist").PDFDocumentProxy,
  /** Its pages' text, when already being read (else read here). */
  pagesText: Promise<string[]> = pagesOf(doc),
): Promise<string> {
  const outline = outlineOf(doc).catch(() => []);
  const pages = await pagesText;
  return documentText(pages, await outline);
}

type Doc = import("pdfjs-dist").PDFDocumentProxy;

/** `read` of the PDF at `url`, opened just for it (no page drawn). */
async function withPdfAt<T>(url: string, read: (doc: Doc) => Promise<T>): Promise<T> {
  const { lib } = await loadPdfjs();
  const task = openPdf(lib, { url });
  try {
    return await read(await task.promise);
  } finally {
    void task.destroy();
  }
}

/** Text highlights keep their text in the file when Orchid makes them; other
 *  apps' don't, so theirs is read from the page. */
const HIGHLIGHT_KINDS: ReadonlySet<string> = new Set(["Text"]);

/** The annotations of the PDF at `url`, with the text under its highlights,
 *  read without showing it. */
export const annotationsAt = (url: string): Promise<PdfAnnotation[]> =>
  withPdfAt(url, (doc) => annotationReader(doc, TEXT_KINDS, HIGHLIGHT_KINDS)());

/** The outline (bookmarks) of the PDF at `url`, read without showing it. */
export const outlineAt = (url: string): Promise<PdfOutlineItem[]> => withPdfAt(url, outlineOf);

/** The page (1-based) a destination goes to, or null. `named`: the PDF's
 *  named destinations, read already; `pages`: each page object's index,
 *  looked up once. */
async function pageOf(doc: Doc, dest: unknown, named: Map<string, unknown[]> | null, pages: Map<string, Promise<number>>): Promise<number | null> {
  try {
    const explicit = typeof dest === "string" ? (named?.get(dest) ?? (await doc.getDestination(dest))) : dest;
    if (!Array.isArray(explicit)) return null;
    const [ref] = explicit;
    if (Number.isInteger(ref)) return ref + 1;
    if (ref && typeof ref === "object") {
      const key = `${ref.num}R${ref.gen}`;
      if (!pages.has(key)) pages.set(key, doc.getPageIndex(ref));
      return (await pages.get(key)!) + 1;
    }
  } catch {
    // a broken destination: the entry just goes nowhere
  }
  return null;
}

type OutlineNode = { title: string; dest: unknown; url: string | null; items: OutlineNode[] };

const OUTLINE_AND_TEXT_CONCURRENCY = 6;

async function mapLimit<T>(items: readonly T[], limit: number, fn: (item: T) => Promise<void>) {
  let next = 0;
  const worker = async () => {
    while (next < items.length) await fn(items[next++]);
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

/** `doc`'s outline (bookmarks), flattened in order, each with its page. */
export async function outlineOf(doc: Doc): Promise<PdfOutlineItem[]> {
  const flat: PdfOutlineItem[] = [];
  const walk = (nodes: OutlineNode[] | null, level: number) => {
    for (const node of nodes ?? []) {
      flat.push({ level, text: node.title.replace(/\s+/g, " ").trim(), page: null, dest: node.dest, url: node.url ?? null });
      walk(node.items, level + 1);
    }
  };
  walk((await doc.getOutline()) as OutlineNode[] | null, 1);
  // Named destinations read in one go, not a round trip to pdf.js's worker
  // each (a book's hundreds of bookmarks kept it busy while page 1 drew).
  const named = flat.some((item) => typeof item.dest === "string") ? await doc.getDestinations().catch(() => null) : null;
  const pages = new Map<string, Promise<number>>();
  await mapLimit(flat, OUTLINE_AND_TEXT_CONCURRENCY, async (item) => {
    item.page = item.dest ? await pageOf(doc, item.dest, named, pages) : null;
  });
  return flat;
}

/** An annotation as `getAnnotationsByType` gives it. */
interface FileAnnotation extends PageAnnotation {
  pageIndex: number;
  popupRef?: string | null;
  color?: ArrayLike<number> | null;
  contentsObj?: { str?: string };
  modificationDate?: string | null;
  creationDate?: string | null;
}

/** An annotation made or changed since the PDF opened, as pdf.js's
 *  `annotationStorage` holds it. */
interface EditedAnnotation {
  id?: string;
  deleted?: boolean;
  annotationType?: number;
  pageIndex: number;
  rect?: number[];
  color?: ArrayLike<number>;
  quadPoints?: ArrayLike<number> | null;
  value?: string;
}

const HIGHLIGHT = 9;
const INK = 15;

/** Reads a PDF's annotations: those in the file once, those made or changed
 *  since it opened each time, the text under the `textKinds` (underlines
 *  and strike-throughs: Orchid's highlights keep theirs in the file) from
 *  each page's text (kept). */
export function annotationReader(doc: Doc, textKinds: ReadonlySet<string> = TEXT_KINDS, emptyKinds: ReadonlySet<string> = new Set()) {
  let inFile: Promise<PdfAnnotation[]> | null = null;
  const texts = new Map<number, Promise<Parameters<typeof textUnder>[0]>>();
  const MAX_CACHED_TEXTS = 12;
  const textOfPage = (index: number) => {
    if (!texts.has(index)) {
      if (texts.size >= MAX_CACHED_TEXTS) {
        const oldest = texts.keys().next().value;
        if (oldest !== undefined) texts.delete(oldest);
      }
      texts.set(
        index,
        doc.getPage(index + 1).then(async (page) => {
          try {
            return (await page.getTextContent()).items as Parameters<typeof textUnder>[0];
          } finally {
            page.cleanup();
          }
        }),
      );
    }
    return texts.get(index)!;
  };
  const withText = async (a: PdfAnnotation, quads: ArrayLike<unknown> | null | undefined) => {
    // `emptyKinds` only when the file holds no text for them: reading a
    // page's text is most of the time a book's annotations take.
    if (textKinds.has(a.kind) || (!a.text && emptyKinds.has(a.kind))) {
      try {
        a.text = textUnder(await textOfPage(a.page), quadBoxes(quads, a.rect)) || a.text;
      } catch {
        // the page's text couldn't be read: the entry shows no text
      }
    }
    return a;
  };

  const readFile = async () => {
    const types = new Set(Object.keys(ANNOTATION_KINDS).map(Number));
    const found = (await doc.getAnnotationsByType(types, new Set())) as (FileAnnotation | null)[];
    const items = found.filter((a): a is FileAnnotation & { rect: number[] } => !!a?.rect && ANNOTATION_KINDS[a.annotationType] !== undefined);
    const out = new Array<PdfAnnotation>(items.length);
    const byPage = new Map<number, { idx: number; a: FileAnnotation & { rect: number[] } }[]>();
    for (let idx = 0; idx < items.length; idx++) {
      const a = items[idx];
      let list = byPage.get(a.pageIndex);
      if (!list) {
        list = [];
        byPage.set(a.pageIndex, list);
      }
      list.push({ idx, a });
    }
    try {
      await mapLimit([...byPage.values()], OUTLINE_AND_TEXT_CONCURRENCY, async (list) => {
        for (const { idx, a } of list) {
          out[idx] = await withText(
            {
              key: a.id,
              page: a.pageIndex,
              kind: kindOf(a)!,
              colour: colourCss(a.color),
              text: a.contentsObj?.str ?? "",
              rect: a.rect,
              date: a.modificationDate || a.creationDate || null,
              // The highlights and drawings Orchid makes (both freehand ones as ink).
              deletable: isOrchidAnnotation(a),
            },
            a.quadPoints,
          );
        }
      });
      return out;
    } finally {
      // Release per-page textContent payloads after initial file annotations finish.
      texts.clear();
    }
  };

  return async function read(): Promise<PdfAnnotation[]> {
    inFile ??= readFile();
    const items = new Map((await inFile).map((a) => [a.key, { ...a }]));
    const { map } = doc.annotationStorage.serializable as { map: Map<string, EditedAnnotation | null> | null };
    const edited: Promise<PdfAnnotation>[] = [];
    for (const [editorId, data] of map ?? []) {
      if (!data) continue;
      if (data.deleted) {
        if (data.id) items.delete(data.id);
        continue;
      }
      if ((data.annotationType !== HIGHLIGHT && data.annotationType !== INK) || !data.rect) continue;
      const key = data.id ?? editorId;
      items.delete(key);
      edited.push(
        withText(
          {
            key,
            editorId,
            page: data.pageIndex,
            // A freehand highlight has no quads; a drawing is ink.
            kind: data.annotationType === INK ? "Drawing" : data.quadPoints ? "Text" : "Freehand",
            colour: colourCss(data.color),
            text: data.value ?? "",
            rect: data.rect,
            deletable: true,
          },
          data.quadPoints,
        ),
      );
    }
    return [...items.values(), ...(await Promise.all(edited))].filter((a) => a.page >= 0).sort(byPosition);
  };
}

/** Locate the green text-highlight bookmark to open at without scanning non-highlight
 *  annotation kinds or extracting page text (`getTextContent`). */
export async function openingHighlightOf(doc: Doc): Promise<PdfAnnotation | null> {
  const found = (await doc.getAnnotationsByType(new Set([HIGHLIGHT]), new Set())) as (FileAnnotation | null)[];
  const candidates: PdfAnnotation[] = [];
  for (let i = 0; i < found.length; i++) {
    const a = found[i];
    if (!a?.rect || !a.quadPoints) continue;
    candidates.push({
      key: a.id,
      page: a.pageIndex,
      kind: "Text",
      colour: colourCss(a.color),
      text: "",
      rect: a.rect,
      date: a.modificationDate || a.creationDate || null,
      deletable: isOrchidAnnotation(a),
    });
  }
  return openingHighlight(candidates);
}

/** The PDF `bytes` without the highlights and drawings Orchid makes (other
 *  apps' annotations stay), as pdf.js saves it. */
export async function withoutOrchidAnnotations(lib: Lib, bytes: Uint8Array): Promise<Uint8Array> {
  const task = openPdf(lib, { data: bytes });
  try {
    const doc = await task.promise;
    const found = (await doc.getAnnotationsByType(new Set([HIGHLIGHT, INK]), new Set())) as (FileAnnotation | null)[];
    // Deleted as pdf.js records one deleted on a page it never made editable
    // (its saving reads only keys with its editors' prefix).
    const storage = doc.annotationStorage as unknown as { setValue(key: string, value: object): void };
    for (const a of found) {
      if (a && isOrchidAnnotation(a)) storage.setValue(`pdfjs_internal_editor_cleared_${a.id}`, { id: a.id, deleted: true, pageIndex: a.pageIndex, popupRef: a.popupRef ?? "" });
    }
    return await doc.saveDocument();
  } finally {
    void task.destroy();
  }
}
