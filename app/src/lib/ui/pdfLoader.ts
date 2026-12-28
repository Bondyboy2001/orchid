/** Start the viewer and its worker together. Neither reads the PDF until the tab opens. */
export function loadPdfPane() {
  void import("../pdf/pdfjs").then((m) => m.loadPdfjs()).catch(() => {});
  return import("./PdfPane.svelte");
}
