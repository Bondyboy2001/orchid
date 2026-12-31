// What the finders of places where only a few names fit (rustPlace.ts,
// pythonPlace.ts, juliaPlace.ts, rPlace.ts) share.

/** A name that fits a place, with the kind its icon shows. */
export interface Fit {
  label: string;
  type: "class" | "function" | "namespace" | "property" | "constant" | "keyword";
  /** What it shows, and writes, where that isn't its label. */
  displayLabel?: string;
  apply?: string;
}

/** How far back the code around the caret is read. */
const REACH = 4000;

/** The end of `before` with its strings and comments `blanked`, null unless
 *  `mayLead` finds it could lead to a place: most words are told apart by it. */
export function codeBefore(before: string, mayLead: RegExp, blanked: (code: string) => string): string | null {
  if (!mayLead.test(before.slice(-200))) return null;
  // From a line's start: a string cut in two would read inside out.
  const cut = before.length > REACH ? before.indexOf("\n", before.length - REACH) + 1 : 0;
  const code = blanked(before.slice(cut));
  // Not inside a string or a comment.
  return mayLead.test(code) ? code : null;
}

/** `text` as spaces, its lines kept. */
export const spaces = (text: string) => text.replace(/[^\n]/g, " ");

/** The innermost bracket open at the end of `code`, or -1. */
export function openBracket(code: string): number {
  let depth = 0;
  for (let i = code.length - 1; i >= 0; i--) {
    const ch = code[i]!;
    if (")]}".includes(ch)) depth++;
    else if ("([{".includes(ch) && --depth < 0) return i;
  }
  return -1;
}

/** Where the bracket `code` is in at `from` closes, or -1. */
export function closing(code: string, from: number): number {
  let depth = 0;
  for (let i = from; i < code.length; i++) {
    if ("([{".includes(code[i]!)) depth++;
    else if (")]}".includes(code[i]!) && --depth < 0) return i;
  }
  return -1;
}

/** Each of `names`, with how often it's there. */
export function counted(names: Iterable<string>): Map<string, number> {
  const uses = new Map<string, number>();
  for (const name of names) uses.set(name, (uses.get(name) ?? 0) + 1);
  return uses;
}

/** The modules of an `import` line's list: `os.path as p, sys` names `os` and `sys`. */
export const listedModules = (list: string) => list.split(",").map((part) => part.trim().split(/[ .]/, 1)[0]!).filter(Boolean);

/** `names`, those with most `uses` first. */
export const mostUsed = (names: readonly string[], uses: ReadonlyMap<string, number>) => [...names].sort((a, b) => (uses.get(b) ?? 0) - (uses.get(a) ?? 0));
