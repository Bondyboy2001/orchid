import { describe, expect, test } from "vitest";
import { PdfNav } from "../pdf/nav.svelte";
import { pdfNavFor, raisePdfNav, showPdfNav } from "./pdfNav.svelte";

describe("the sidebar's PDF", () => {
  const nav = () => new PdfNav({ goToOutline: () => {}, goToAnnotation: () => {}, deleteAnnotation: () => {} });

  test("with a PDF in two panes, closing one leaves the other's outline and annotations", () => {
    const left = nav();
    const right = nav();
    const hideLeft = showPdfNav("Paper.pdf", left);
    const hideRight = showPdfNav("Paper.pdf", right);
    expect(pdfNavFor("Paper.pdf")).toBe(right);
    raisePdfNav("Paper.pdf", left); // its pane became the active one
    expect(pdfNavFor("Paper.pdf")).toBe(left);
    hideLeft();
    expect(pdfNavFor("Paper.pdf")).toBe(right);
    hideRight();
    expect(pdfNavFor("Paper.pdf")).toBeNull();
  });
});
