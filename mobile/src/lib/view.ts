import { extensionOf, isHtml, isImage, isLatex, isMarkdown, isPdf, isText, isTypst } from "@orchid/shared/paths";

/** What a file opens as. */
export type View = "markdown" | "latex" | "typst" | "html" | "code" | "image" | "pdf" | "video" | "other";

export function viewOf(path: string): View {
  if (isMarkdown(path)) return "markdown";
  if (isLatex(path)) return "latex";
  if (isTypst(path)) return "typst";
  if (isHtml(path)) return "html";
  // Before text: an SVG is both.
  if (isImage(path)) return "image";
  if (isPdf(path)) return "pdf";
  if (/^\.(mp4|mov|webm|m4v)$/i.test(extensionOf(path))) return "video";
  return isText(path) ? "code" : "other";
}

/** Text files with a rendered view beside the source. */
export const hasPreview = (v: View) => v === "markdown" || v === "latex" || v === "typst" || v === "html";
export const isEditable = (v: View) => v === "code" || hasPreview(v);
