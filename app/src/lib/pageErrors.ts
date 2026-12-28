// The runtime errors an HTML page beside its editor (or in the copilot's
// preview) reported (`pagePlace.js`), kept per page path until it is drawn
// again. The copilot sends them with a message about the page, and its
// agent's `page_errors` tool reads them.
import { under, parentOf } from "./paths";

const MAX_ERRORS = 20;
const MAX_LENGTH = 500;

/** `list` with `msg` added: cut to 500 characters, a repeat dropped, the oldest past 20 forgotten. */
export function addPageError(list: readonly string[], msg: string): string[] {
  const text = msg.slice(0, MAX_LENGTH);
  if (!text || list.includes(text)) return list as string[];
  return [...list, text].slice(-MAX_ERRORS);
}

/** The error a page's iframe posted in `e` (its `orchidError`), or null if
 *  `e` isn't one. Reports it for `path` when it came from the newest iframe in `host`. */
export function reportFrom(store: PageErrors, path: string, e: MessageEvent, host: ParentNode | null | undefined): string | null {
  const said = (e.data as { orchidError?: unknown } | null)?.orchidError;
  if (typeof said !== "string") return null;
  const latest = host?.querySelector<HTMLIFrameElement>("iframe:last-of-type");
  if (latest && e.source === latest.contentWindow) store.report(path, said);
  return said;
}

/** Whether a vault change in `changed` should draw the page at `path` again:
 *  the page itself or a file in its folder subtree (a stylesheet, a model). */
export function pageChanged(changed: readonly string[], path: string): boolean {
  const dir = parentOf(path);
  return changed.some((p) => p === path || (dir ? under(p, dir) : !p.includes("/")));
}

/** The errors as lines for the copilot, a line each. */
export function pageErrorList(errors: readonly string[]): string {
  return errors.map((e) => `- ${e.replace(/\s*\n\s*/g, " ")}`).join("\n");
}

export class PageErrors {
  #errors = new Map<string, string[]>();

  report(path: string, msg: string) {
    this.#errors.set(path, addPageError(this.#errors.get(path) ?? [], msg));
  }

  /** The page at `path` is drawn again. */
  clear(path: string) {
    this.#errors.delete(path);
  }

  errors(path: string): string[] {
    return this.#errors.get(path) ?? [];
  }
}
