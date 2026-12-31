// PDF pages drawn by macOS's PDFKit (through Rust) rather than pdf.js, where
// the app can: a hover preview or an embed of a PDF then needn't load pdf.js
// (1.6 MB of JavaScript and its worker). Elsewhere (a plain browser, Linux)
// there's none and pdf.js draws. Part of the PDF module.

/** A page's size as shown, in PDF units. */
export type PageSize = { width: number; height: number };
/** A run of a page's text on one line, its box in PDF units from the top left,
 *  and where each of its words starts and ends (empty when not known). */
export type TextRun = { text: string; x: number; y: number; width: number; height: number; words?: number[] };

/** What the app gives to draw natively (Orchid's backend, `pdf_kit.rs`);
 *  each part absent where it can't. */
export interface NativeHost {
  pdfPageSizes?(path: string): Promise<PageSize[] | null>;
  pdfPageImage?(path: string, page: number, width: number): Promise<Uint8Array | null>;
  vaultPathOf?(url: string): string | null;
  typesetPageSizes?(keys: string[]): Promise<(PageSize | null)[] | null>;
  typesetPageImage?(key: string, width: number): Promise<Uint8Array | null>;
  typesetPageText?(key: string): Promise<TextRun[] | null>;
}

let backend: NativeHost | null = null;

/** Draw natively through `b`, once the app has it. */
export function useNativePdf(b: NativeHost) {
  backend = b;
}

export interface NativePdf {
  /** Each page's size as shown, in PDF units. */
  sizes: PageSize[];
  /** Page `page` (1-based) drawn `width` pixels wide, or null. */
  draw(page: number, width: number): Promise<ImageBitmap | null>;
}

/** The vault PDF at `path`, drawn natively; null where it can't be. */
export async function nativePdfAt(path: string): Promise<NativePdf | null> {
  const b = backend;
  if (!b?.pdfPageSizes || !b.pdfPageImage) return null;
  const sizes = await b.pdfPageSizes(path).catch(() => null);
  if (!sizes?.length) return null;
  const image = b.pdfPageImage.bind(b);
  return {
    sizes,
    async draw(page, width) {
      const png = await image(path, page, width).catch(() => null);
      return png?.byteLength ? createImageBitmap(new Blob([png as BlobPart], { type: "image/png" })) : null;
    },
  };
}

/** The vault PDF at `url` (a vault file's URL, as embeds have), drawn
 *  natively; null where it can't be or it's not a vault file. */
export function nativePdfOf(url: string): Promise<NativePdf | null> {
  const path = backend?.vaultPathOf?.(url);
  return path ? nativePdfAt(path) : Promise.resolve(null);
}

/** Fill `canvas` (already sized) with `bitmap`, and let the bitmap go. */
export function paintBitmap(canvas: HTMLCanvasElement, bitmap: ImageBitmap) {
  canvas.getContext("2d")?.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close();
}
