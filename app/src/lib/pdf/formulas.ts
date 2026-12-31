// Formulas selected in a PDF copy as LaTeX, `$…$` in a line and `$$…$$` on
// their own. One that isn't fully understood copies as its characters.

import type { PageTextWriter } from "textglide/latex";
import type { OperatorList } from "./letterWidths";

/** What's read of pdf.js's page; `_intentStates` holds its drawing instructions, one list for each use. */
interface PdfPage {
  view: number[];
  commonObjs: unknown;
  getOperatorList(): Promise<OperatorList>;
  getStructTree(): Promise<unknown>;
  cleanup(): boolean;
  _intentStates?: Map<string, { operatorList?: OperatorList | null }>;
}

/** A page's drawing instructions: those it was drawn with, if it's on the
 *  screen. Else pdf.js makes them, and lets go of them and the page's
 *  pictures once they're read (it would keep them until the PDF closes). */
async function instructions(page: PdfPage): Promise<OperatorList> {
  for (const { operatorList } of page._intentStates?.values() ?? []) if (operatorList?.lastChunk) return operatorList;
  const list = await page.getOperatorList();
  setTimeout(() => {
    // More than one: the page has been drawn meanwhile, and still needs its own.
    if (page._intentStates?.size === 1) page.cleanup();
  });
  return list;
}

/** Loaded with the first text selected, so opening a PDF doesn't wait for it. */
export function formulaCopy(getPage: (page: number) => Promise<unknown> | undefined): PageTextWriter {
  let writer: PageTextWriter | undefined;
  const read = async (n: number) => {
    const page = (await getPage(n)) as PdfPage | undefined;
    return page && { view: page.view, commonObjs: page.commonObjs, getStructTree: () => page.getStructTree(), getOperatorList: () => instructions(page) };
  };
  const load = async () => {
    const { latexCopy } = await import("textglide/latex");
    return (writer ??= latexCopy({ getPage: read }));
  };
  return {
    prepare: async (layouts) => (writer ?? (await load())).prepare(layouts),
    // Undefined (not ready yet) copies the plain text.
    write: (...args) => writer?.write(...args),
    reset: () => writer?.reset(),
  };
}
