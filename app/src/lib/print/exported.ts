// Which PDFs a note's export made, so exporting it again replaces its own PDF
// and never another of the same name: the book its notes are beside, or an
// export highlighted since (saving highlights writes past the mark).

/** A PDF comment, after its end. */
const MARK = new TextEncoder().encode("\n%Orchid export\n");

export function marked(pdf: Uint8Array): Uint8Array {
  const out = new Uint8Array(pdf.length + MARK.length);
  out.set(pdf);
  out.set(MARK, pdf.length);
  return out;
}

export const isMarked = (pdf: Uint8Array): boolean =>
  pdf.length >= MARK.length && MARK.every((byte, i) => pdf[pdf.length - MARK.length + i] === byte);
