// What each open Typst or LaTeX preview last made of its file: the errors of
// its latest compile and the text revision compiled. The copilot sends them
// with a message about the file, and its agent's `typeset_errors` tool waits
// here for the compile of the text as it is now.
import type { TypesetError } from "@orchid/shared/gen/TypesetError";

interface Result {
  revision: number;
  errors: TypesetError[];
}

export class TypesetResults {
  #results = new Map<string, Result>();
  #waiting = new Set<() => void>();

  /** The preview of `path` compiled text `revision`, with `errors`. */
  report(path: string, revision: number, errors: TypesetError[]) {
    this.#results.set(path, { revision, errors });
    for (const check of [...this.#waiting]) check();
  }

  /** The preview of `path` is gone: its errors no longer known. */
  forget(path: string) {
    this.#results.delete(path);
  }

  /** The errors of `path`'s latest compile (none if it has no preview). */
  errors(path: string): TypesetError[] {
    return this.#results.get(path)?.errors ?? [];
  }

  /** The errors of text `revision` of `path` (or a later one), once it is
   *  compiled; null if that takes longer than `ms`. */
  compiled(path: string, revision: number, ms: number): Promise<TypesetError[] | null> {
    return new Promise((resolve) => {
      const check = () => {
        const result = this.#results.get(path);
        if (result && result.revision >= revision) end(result.errors);
      };
      const end = (errors: TypesetError[] | null) => {
        clearTimeout(timer);
        this.#waiting.delete(check);
        resolve(errors);
      };
      const timer = setTimeout(() => end(null), ms);
      this.#waiting.add(check);
      check();
    });
  }
}

/** The most of one error's message passed on. */
const MESSAGE_MAX = 500;

/** `errors` as a list for the agent, a line each, the first `max` of them. */
export function errorList(errors: TypesetError[], max = 10): string {
  const lines = errors.slice(0, max).map(({ line, message }) => {
    const said = message.trim().slice(0, MESSAGE_MAX);
    return line === null ? `- ${said}` : `- line ${line}: ${said}`;
  });
  if (errors.length > max) lines.push(`(and ${errors.length - max} more)`);
  return lines.join("\n");
}
