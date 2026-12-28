// The copilot's agent's `lean_check` tool: checks a `.lean` file using Orchid's
// warm Lean worker (reusing cached Lake/toolchain env and incremental snapshots)
// and reports line-numbered errors, sorry/axiom notes, or optionally the English
// translation.
import type { LeanReading } from "../ipc";
import { isLean } from "../paths";
import { errorMessage } from "../primitives/errorMessage";
import { refused, toolPath, type ToolReply } from "./toolReply";

export interface LeanToolDeps {
  /** The vault path of `path` (absolute, or relative to the vault); throws outside it. */
  vaultPath(path: string): string;
  /** Flush any unsaved editor buffer for `path` to disk before checking. */
  flush(path: string): Promise<void>;
  /** Check `path` with Orchid's warm Lean worker (and update any open English pane). */
  check(path: string): Promise<LeanReading>;
}

const MAX_ERRORS = 40;
const MAX_ENGLISH_CHARS = 24_000;

function formatLeanErrors(errors: readonly { line: number; text: string }[], limit = MAX_ERRORS): string {
  const shown = errors.slice(0, limit).map((e) => `Line ${e.line}: ${e.text.trim()}`);
  const extra = errors.length > limit ? `\n… ${errors.length - limit} more errors` : "";
  return `${shown.join("\n")}${extra}`;
}

/** Answer `lean_check` with `args` (`path`, optional `english`). */
export async function leanTool(deps: LeanToolDeps, args: Record<string, unknown>): Promise<ToolReply> {
  const path = toolPath(deps, args, "file");
  if (typeof path !== "string") return path;
  if (!isLean(path)) return refused(`“${path}” isn't a Lean file`);
  const wantEnglish = args.english === true;
  let reading: LeanReading;
  try {
    await deps.flush(path);
    reading = await deps.check(path);
  } catch (e) {
    return refused(`Couldn't check “${path}”: ${errorMessage(e)}`);
  }
  if (reading.errors.length) {
    return { text: `Lean reported ${reading.errors.length === 1 ? "1 error" : `${reading.errors.length} errors`}:\n${formatLeanErrors(reading.errors)}`, isError: false };
  }
  const notes: string[] = [];
  if (/\*\*Not proven:|\*\*This rests on something not proven \(sorry\)\.\*\*/.test(reading.text)) notes.push("contains sorry");
  if (/\*\*Assumed, not proven\.\*\*|\*\*This rests on what the file assumes:/.test(reading.text)) notes.push("uses custom axioms");
  const status = notes.length ? `It checks with no errors (${notes.join(", ")}).` : "It checks with no errors.";
  if (!wantEnglish) return { text: status, isError: false };
  const body = reading.text.trim();
  if (!body) return { text: `${status}\n(No declarations to translate.)`, isError: false };
  const clipped = body.length > MAX_ENGLISH_CHARS ? `${body.slice(0, MAX_ENGLISH_CHARS - 1).trimEnd()}…` : body;
  return { text: `${status}\n\n${clipped}`, isError: false };
}
