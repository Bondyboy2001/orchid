// The copilot's agent's `pdf_annotations` tool: returns the user's highlights,
// notes and annotations on a PDF in the vault.
import { isPdf } from "../paths";
import { colourName, type PdfAnnotation } from "../pdf/model";
import { refused, toolPath, type ToolReply } from "./toolReply";

/** What each kind is called to an agent ("Text" is a text highlight). */
const KIND_NAMES: Readonly<Record<string, string>> = { Text: "highlight", Freehand: "freehand highlight" };

export interface PdfToolDeps {
  vaultPath(path: string): string;
  /** A PDF's annotations, open or not; null if it couldn't be read. */
  annotations(path: string): readonly PdfAnnotation[] | null | Promise<readonly PdfAnnotation[] | null>;
}

export async function pdfAnnotationsTool(deps: PdfToolDeps, args: Record<string, unknown>): Promise<ToolReply> {
  const path = toolPath(deps, args, "PDF");
  if (typeof path !== "string") return path;
  if (!isPdf(path)) return refused(`“${path}” isn't a PDF`);
  const list = await deps.annotations(path);
  if (list === null) return refused(`“${path}” couldn't be read`);
  if (!list.length) return { text: `“${path}” has no highlights or annotations.`, isError: false };
  // Short lines: an agent reads every word ("p. 53 green highlight: …").
  const lines = list.map((a) => {
    const colour = colourName(a.colour).toLowerCase();
    const kind = KIND_NAMES[a.kind] ?? a.kind.toLowerCase();
    return `- p. ${a.page + 1} ${colour ? `${colour} ` : ""}${kind}${a.text ? `: ${a.text.replace(/\s+/g, " ").trim()}` : ""}`;
  });
  return { text: `${list.length} ${list.length === 1 ? "annotation" : "annotations"} in “${path}”:\n${lines.join("\n")}`, isError: false };
}
