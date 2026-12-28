// The copilot's agent's `typeset_errors` tool: whether a Typst or LaTeX file
// compiles as it is now, by its preview (opened if need be), so an agent
// can check its edit as the user sees it.
import type { TypesetError } from "@orchid/shared/gen/TypesetError";
import { isTypeset } from "../paths";
import { errorList } from "../state/typesetResults";
import { refused, toolPath, type ToolReply } from "./toolReply";

export interface TypesetToolDeps {
  /** The vault path of `path` (absolute, or relative to the vault); throws outside it. */
  vaultPath(path: string): string;
  /** Show `path` (and so its preview); its text's revision, or null if it can't. */
  shown(path: string): Promise<number | null>;
  /** The errors of `revision` of `path` once compiled; null if it takes longer than `ms`. */
  compiled(path: string, revision: number, ms: number): Promise<TypesetError[] | null>;
}

/** How long a compile is waited for (a long LaTeX file's first one is slow). */
const COMPILE_WAIT_MS = 60_000;

/** Answer `typeset_errors` with `args` (the file's `path`). */
export async function typesetTool(
  deps: TypesetToolDeps,
  args: Record<string, unknown>,
  wait = COMPILE_WAIT_MS,
): Promise<ToolReply> {
  const path = toolPath(deps, args, "file");
  if (typeof path !== "string") return path;
  if (!isTypeset(path)) return refused(`“${path}” isn't a Typst or LaTeX file`);
  const revision = await deps.shown(path);
  if (revision === null) return refused(`Couldn't open “${path}”`);
  const errors = await deps.compiled(path, revision, wait);
  if (errors === null) return refused(`“${path}” is still compiling after ${Math.round(wait / 1000)} s.`);
  if (!errors.length) return { text: "It compiles, with no errors.", isError: false };
  return { text: `It doesn't compile:\n${errorList(errors, 50)}`, isError: false };
}
