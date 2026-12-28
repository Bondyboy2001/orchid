// What Orchid's MCP tools for the copilot's agent answer. The copilot imports
// this, so nothing here may import the editor.

/** The image types a model can be sent. */
export const MODEL_IMAGES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);

export interface ToolReplyImage {
  data: string;
  mimeType: string;
}

export interface ToolReply {
  text: string;
  isError: boolean;
  images?: ToolReplyImage[];
}

/** The tool couldn't do what it was asked, for `text`'s reason. */
export const refused = (text: string): ToolReply => ({ text, isError: true });

/** The vault path of `args.path`, or the refusal saying why not (`noun`
 *  names what the tool wants: "Give the PDF's path"). */
export function toolPath(deps: { vaultPath(path: string): string }, args: Record<string, unknown>, noun = "file"): string | ToolReply {
  if (typeof args.path !== "string") return refused(`Give the ${noun}'s path`);
  try {
    return deps.vaultPath(args.path);
  } catch {
    return refused(`“${args.path}” isn't in the vault`);
  }
}
