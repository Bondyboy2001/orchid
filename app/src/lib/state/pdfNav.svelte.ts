// Which PDF view the sidebar follows for each path: with a PDF in two
// panes, the active one's.
import type { PdfNav } from "../pdf/nav.svelte";
import { PathStacks } from "./pathStacks.svelte";

const navs = new PathStacks<PdfNav>();

/** Show `nav` for the PDF at `path`; returns the function that stops. With
 *  the PDF in two panes, the sidebar shows the nav of the active one: one
 *  shown in a pane that isn't (`active` false) goes under the other. */
export function showPdfNav(path: string, nav: PdfNav, active = true): () => void {
  return navs.push(path, nav, active);
}

/** The pane showing `nav` became the active one: the sidebar follows it. */
export function raisePdfNav(path: string, nav: PdfNav) {
  navs.raise(path, nav);
}

export const pdfNavFor = (path: string) => navs.top(path);
