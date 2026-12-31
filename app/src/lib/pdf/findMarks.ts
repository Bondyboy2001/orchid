// Where find's marks go. pdf.js marks a match around its letters in the text
// layer, which aren't quite where the printed ones are (letterWidths.ts), so
// each mark is placed by the printed letters' widths instead.

import { drawnWidths, type FontWidths, fontWidths, type OperatorList, printedAt, type TextItem, type TextOps } from "./letterWidths";

/** One of pdf.js's pages: what's asked of it here. */
export interface TextPage {
  getOperatorList(): Promise<OperatorList>;
  getTextContent(options: { includeMarkedContent: boolean; disableNormalization: boolean }): Promise<{
    items: unknown[];
    styles: Record<string, { vertical?: boolean }>;
  }>;
}

/** One of pdf.js's drawn pages. */
export interface MarkedPage {
  pdfPage?: TextPage | null;
  textLayer?: { div: HTMLElement; highlighter?: { textDivs: Node[] | null } | null } | null;
}

interface PageText {
  /** In the text layer's order; null for a line whose letters can't be placed. */
  items: (TextItem | null)[];
  widths: FontWidths;
}

async function readText(page: TextPage, ops: TextOps): Promise<PageText> {
  const [widths, text] = await Promise.all([
    drawnWidths(page, ops) ?? page.getOperatorList().then((list) => fontWidths(list, ops)),
    page.getTextContent({ includeMarkedContent: true, disableNormalization: true }),
  ]);
  const items = (text.items as Partial<TextItem>[])
    .filter((item) => item.str !== undefined)
    .map((item) => (text.styles[item.fontName!]?.vertical ? null : (item as TextItem)));
  return { items, widths };
}

/** Puts one view's find marks on the printed words. */
export function findMarks(ops: TextOps) {
  const texts = new WeakMap<TextPage, PageText | Promise<PageText | null> | null>();

  function put(view: MarkedPage, { items, widths }: PageText) {
    const divs = view.textLayer?.highlighter?.textDivs;
    if (!divs) return;
    let indexes: Map<Node, number> | undefined;
    for (const mark of view.textLayer!.div.querySelectorAll<HTMLElement>(".highlight.appended:not(:has(> i))")) {
      indexes ??= new Map(divs.map((div, i) => [div, i]));
      const line = mark.parentNode!;
      const item = items[indexes.get(line) ?? -1];
      if (!item || item.str !== line.textContent) continue;
      let from = 0;
      for (let n = mark.previousSibling; n; n = n.previousSibling) from += n.textContent!.length;
      const place = printedAt(item, widths, from, from + mark.textContent!.length);
      if (!place) continue;
      const box = document.createElement("i");
      box.style.left = `${place[0] * 100}%`;
      box.style.width = `${(place[1] - place[0]) * 100}%`;
      mark.append(box);
    }
  }

  /** Called after pdf.js has marked a page. */
  return function place(view: MarkedPage | undefined) {
    const page = view?.pdfPage;
    const layer = view?.textLayer?.div;
    if (!page || !layer?.querySelector(".highlight.appended")) return;
    const known = texts.get(page);
    if (known === null) return;
    if (known && !(known instanceof Promise)) return put(view, known);
    // Not shown until they're in place, so none is seen to move.
    layer.classList.add("placing");
    if (known) return;
    const reading = readText(page, ops).catch(() => null);
    texts.set(page, reading);
    void reading.then((text) => {
      texts.set(page, text);
      if (text && view.pdfPage === page) put(view, text);
      layer.classList.remove("placing");
      view.textLayer?.div.classList.remove("placing");
    });
  };
}
