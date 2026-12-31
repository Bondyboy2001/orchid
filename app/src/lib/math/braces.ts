/** Where the `{…}` that opens at `at` ends, past its brace, or -1. */
export function endOfGroup(tex: string, at: number): number {
  let depth = 0;
  for (let i = at; i < tex.length; i++) {
    if (tex[i] === "\\") i++;
    else if (tex[i] === "{") depth++;
    else if (tex[i] === "}" && --depth === 0) return i + 1;
  }
  return -1;
}
