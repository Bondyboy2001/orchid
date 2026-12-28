// Reactive runs, as in Pluto: running a cell runs every cell that uses what
// it defines. Cells it depends on that haven't run in this session (or whose
// code changed since) run first, but nothing else does: never the whole
// notebook. The notebook flows top to bottom, as in Jupyter: a cell uses the
// nearest definition of a name above it, never one below, so cells can't
// depend on each other in a loop and always run in document order. A cell
// using a name only defined below it fails as it would in a script.
// Pure: the editor gathers the cells.

export interface GraphCell {
  defines: readonly string[];
  uses: readonly string[];
  /** Names in `uses` that are standard builtins: shadowing them still links,
   *  but they don't count as unresolved for open-import invalidation. */
  builtins?: readonly string[];
  /** It imports packages: cells below may use names no analysis sees. */
  imports: boolean;
  /** It brings names into scope blindly (`from m import *`, `library()`,
   *  `using Foo`, `include()`, `use m::*`). */
  openImport?: boolean;
  /** It ran in this session, with this code, and succeeded (or is running
   *  or queued to). */
  fresh: boolean;
}

/** The cells (by index) to run for running `targets`, in the order to run
 *  them. */
export function plan(cells: readonly GraphCell[], targets: readonly number[]): number[] {
  if (!targets.length) return [];
  const lastDefiner = new Map<string, number>();
  const unresolved = new Uint8Array(cells.length);
  const parents = cells.map((cell, i) => {
    const inputs: number[] = [];
    const builtins = cell.builtins;
    let builtinSet: Set<string> | null = null;
    for (const name of cell.uses) {
      const source = lastDefiner.get(name);
      if (source !== undefined) {
        inputs.push(source);
        continue;
      }
      if (!builtins?.length) {
        unresolved[i] = 1;
        continue;
      }
      if (builtins.length <= 8) {
        if (!builtins.includes(name)) unresolved[i] = 1;
      } else {
        builtinSet ??= new Set(builtins);
        if (!builtinSet.has(name)) unresolved[i] = 1;
      }
    }
    for (const name of cell.defines) lastDefiner.set(name, i);
    return inputs;
  });

  // Inputs always precede their users. Walk back through even fresh cells
  // to find stale ancestors, then forward to include every affected user.
  const needed = new Uint8Array(cells.length);
  const chosen = new Uint8Array(cells.length);
  let last = -1;
  for (const i of targets) {
    chosen[i] = 1;
    last = Math.max(last, i);
  }
  for (let i = last; i >= 0; i--) {
    const cell = cells[i];
    if (!cell.fresh && (needed[i] || cell.imports)) chosen[i] = 1;
    if (chosen[i] || needed[i]) {
      for (const input of parents[i]) needed[input] = 1;
    }
  }

  // A chosen cell that brings names in blindly (wildcard import, `library()`,
  // `using Foo`, `include()`) invalidates later cells with unresolved
  // non-builtin names.
  let openImport = false;
  const order: number[] = [];
  for (let i = 0; i < cells.length; i++) {
    const cell = cells[i];
    const hitByParent = parents[i].some((input) => chosen[input]);
    const hitByImport = openImport && unresolved[i] === 1;
    if (!chosen[i] && !hitByParent && !hitByImport) continue;
    chosen[i] = 1;
    if (cell.openImport ?? (cell.imports && cell.defines.length === 0)) openImport = true;
    order.push(i);
  }
  return order;
}
