// The copilot's agent's `page_errors` tool: the runtime errors an HTML page
// has reported from its live preview (opened if need be), so an agent can see
// what the user sees when a 3D scene is blank.
import { isHtml } from "../paths";
import { pageErrorList } from "../pageErrors";
import { refused, toolPath, type ToolReply } from "./toolReply";

export interface PageErrorsDeps {
  /** The vault path of `path` (absolute, or relative to the vault); throws outside it. */
  vaultPath(path: string): string;
  /** Show `path` (and so its preview); false if it can't. */
  shown(path: string): Promise<boolean>;
  /** The errors the page's preview has reported. */
  errors(path: string): string[];
}

/** How long a page that has reported nothing yet is given to run its scripts. */
const SETTLE_MS = 2500;

/** Answer `page_errors` with `args` (the page's `path`). */
export async function pageErrorsTool(
  deps: PageErrorsDeps,
  args: Record<string, unknown>,
  settle = SETTLE_MS,
): Promise<ToolReply> {
  const path = toolPath(deps, args, "page");
  if (typeof path !== "string") return path;
  if (!isHtml(path)) return refused(`“${path}” isn't an HTML page`);
  if (!(await deps.shown(path))) return refused(`Couldn't open “${path}”`);
  if (!deps.errors(path).length) await new Promise((resolve) => setTimeout(resolve, settle));
  const errors = deps.errors(path);
  if (!errors.length) return { text: "The page has reported no errors.", isError: false };
  return { text: `The page reported:\n${pageErrorList(errors)}`, isError: false };
}
