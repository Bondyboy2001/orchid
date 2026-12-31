// Reactive runs in a notebook's editor: running cells runs what depends on
// them too (state/reactive.ts decides what, from what each cell defines and
// uses). Blocks of other languages than the notebook's run on their own.
import type { EditorView } from "@codemirror/view";
import type { Symbols } from "../ipc";
import { canonicalLanguage } from "../notebook/notebook";
import { sentCode, withSliderValues } from "../notebook/sliders";
import { type GraphCell, plan } from "../state/reactive";
import { cellIdsByStart, keepPlaces, languageOfBlocks, reseed } from "./cells";
import { cellHooks, type CellHooks } from "./cellsShown";
import { type CodeBlock, codeBlocks } from "./codeBlocks";
import { cellMagic, namesCrate, packageCrate, writefileModule } from "../notebook/cellMagic";

/** How many times the cells are analysed, at most, when their code changes
 *  while they're analysed. */
const RETRIES = 3;

function languageOf(view: EditorView, hooks: CellHooks, blocks: readonly CodeBlock[]): string | null {
  const fence = languageOfBlocks(view.state, blocks, (language) => hooks.runs(language));
  return fence ? canonicalLanguage(fence) : null;
}

/** Run the blocks starting at `targets` and what depends on them. */
export async function runReactive(view: EditorView, targets: readonly number[]): Promise<void> {
  const start = view.state.facet(cellHooks);
  if (!start?.analyze) return;
  if (targets.length) {
    const blocks = codeBlocks(view.state);
    const startLanguage = languageOf(view, start, blocks);
    const targetSet = new Set(targets);
    const byStart = cellIdsByStart(view.state);
    let hasPrimary = false;
    for (const b of blocks) {
      if (!targetSet.has(b.from) || !start.runs(b.language)) continue;
      const lang = canonicalLanguage(b.language);
      if (lang === startLanguage) hasPrimary = true;
      else run(start, lang, b, byStart.get(b.from), start.notebook().sliders);
    }
    if (!hasPrimary) {
      reseed(view);
      return;
    }
  }
  // The rest are kept track of, as the text may change meanwhile.
  const kept = keepPlaces(view, targets);
  try {
    await gather(view, kept.places);
  } finally {
    kept.done();
  }
}

/** The blocks in `language` that `hooks` run. */
const graphOf = (blocks: readonly CodeBlock[], hooks: CellHooks, language: string) =>
  blocks.filter((b) => hooks.runs(b.language) && canonicalLanguage(b.language) === language);

const WRITEFILE_PREFIX = "\0writefile:";
const PACKAGE_PREFIX = "\0package:";

/** Analyze slider defaults for cache reuse. Files don't execute, and an
 *  intentional failure can use earlier names without defining new ones. */
async function analyzeBlocks(analyze: NonNullable<CellHooks["analyze"]>, language: string, codes: string[]) {
  const headers = codes.map((code) => cellMagic(code, language === "python"));
  const writtenMods = new Set<string>();
  const modFor = headers.map((h) => {
    const mod = language === "python" && h?.writeTarget ? writefileModule(h.writeTarget) : null;
    if (mod) writtenMods.add(mod);
    return mod;
  });
  const sources = codes.map((code, i) => {
    const header = headers[i];
    if (header?.writesFile) return "";
    return withSliderValues(header ? code.slice(header.body) : code, language, {});
  });
  // A Rust cell uses the `%%package`s it names; so does one of a package's
  // cells, and what the cells above it wrote of that package.
  const crates = headers.map((h) => (language === "rust" ? packageCrate(h?.packageName) : null));
  const allCrates = [...new Set(crates.filter((c) => c !== null))];
  const cratesUsed = (i: number) =>
    allCrates.filter((c) => c === crates[i] || namesCrate(codes[i], c)).map((c) => PACKAGE_PREFIX + c);
  const found = await analyze(language, sources);
  const known = new Map<string, Symbols | null>();
  codes.forEach((code, i) => {
    const symbols = found[i];
    const header = headers[i];
    if (header && symbols) {
      const mod = modFor[i];
      const crate = crates[i];
      const defines = mod ? [WRITEFILE_PREFIX + mod] : crate ? [PACKAGE_PREFIX + crate] : [];
      known.set(code, { defines, uses: [...symbols.uses, ...cratesUsed(i)], builtins: symbols.builtins, imports: false });
      return;
    }
    if (symbols?.importedModules?.length && writtenMods.size && language === "python") {
      const extra = symbols.importedModules.filter((name) => writtenMods.has(name)).map((name) => WRITEFILE_PREFIX + name);
      if (extra.length) {
        known.set(code, { ...symbols, uses: [...symbols.uses, ...extra] });
        return;
      }
    }
    const used = symbols ? cratesUsed(i) : [];
    known.set(code, symbols && used.length ? { ...symbols, uses: [...symbols.uses, ...used] } : symbols);
  });
  return known;
}

async function gather(view: EditorView, targets: () => readonly number[]): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    const beforeState = view.state;
    const asked = beforeState.facet(cellHooks);
    const startBlocks = asked?.analyze ? codeBlocks(beforeState) : [];
    const language = asked?.analyze ? languageOf(view, asked, startBlocks) : null;
    const initial = asked && language ? graphOf(startBlocks, asked, language) : [];
    const codes = initial.map((b) => b.code);
    if (!asked?.analyze || !language || !codes.length) return;
    const known = await analyzeBlocks(asked.analyze.bind(asked), language, codes);
    // Edited meanwhile: the cells as they are now, the ones asked for where
    // they went. Those whose code changed are analysed again, a few times;
    // then they count as defining and using nothing, so typing on in one
    // never drops the run.
    const state = view.state;
    const hooks = state.facet(cellHooks);
    const nowBlocks = hooks?.analyze ? (state === beforeState ? startBlocks : codeBlocks(state)) : [];
    if (!hooks?.analyze || languageOf(view, hooks, nowBlocks) !== language) {
      if (attempt < RETRIES) continue;
      return;
    }
    const graph = nowBlocks === startBlocks && hooks === asked ? initial : graphOf(nowBlocks, hooks, language);
    if (attempt < RETRIES && graph.some((b) => !known.has(b.code))) continue;
    const symbols = graph.map((b) => known.get(b.code));
    const book = hooks.notebook();
    const byStart = cellIdsByStart(state);
    const ids = graph.map((b) => byStart.get(b.from));
    const at = new Set(targets());
    const wanted: number[] = [];
    for (let i = 0; i < graph.length; i++) if (at.has(graph[i].from)) wanted.push(i);
    if (symbols.some((s) => s === null)) {
      // Not analysed: the cells asked for run, alone, in order.
      for (const i of wanted) run(hooks, language, graph[i], ids[i], book.sliders);
      reseed(view);
      return;
    }
    const incomplete = symbols.some((s) => s === undefined);
    const cells: GraphCell[] = graph.map((b, i) => {
      const cell = ids[i] === undefined ? undefined : book.cells[ids[i]!];
      // One still running (or queued) with this code is as good: what
      // depends on it waits behind it rather than starting it again.
      const going = cell?.status === "ok" || cell?.status === "running" || cell?.status === "queued";
      const expected = sentCode(b.code, language, book.sliders);
      const fresh = !!cell && cell.epoch === book.epoch && cell.code === b.code && (cell.ran === undefined || cell.ran === expected) && going;
      const s = symbols[i] ?? { defines: [], uses: [], imports: false };
      return { defines: s.defines, uses: s.uses, builtins: s.builtins, imports: s.imports, openImport: s.openImport, fresh };
    });
    const order = plan(cells, wanted);
    // Names no cell defines any more (deleted, or the code changed) go from
    // the session, as they would after a restart. Skip when analysis was
    // incomplete after retries so live variables are never deleted by mistake.
    if (!incomplete) {
      const now = new Set<string>();
      for (const c of cells) {
        for (const d of c.defines) {
          if (!d.startsWith(WRITEFILE_PREFIX)) now.add(d);
        }
      }
      const prevDefined = book.defined.get(language);
      const gone: string[] = [];
      if (prevDefined) {
        for (const n of prevDefined) {
          if (!now.has(n)) gone.push(n);
        }
      }
      book.defined.set(language, now);
      hooks.forget?.(language, gone);
    }
    // A cell runs even when one above it failed, as in a script run cell by
    // cell: what it needs may have been defined before the failure. The
    // first installs what all of them import, in one go.
    if (language === "rust" && order.length >= 2 && hooks.runBatch) {
      const items = order.map((i) => {
        const block = graph[i];
        const send = sentCode(block.code, language, book.sliders);
        return {
          language: block.language,
          code: block.code,
          at: block.from,
          id: ids[i],
          send: send === block.code ? undefined : send,
        };
      });
      hooks.runBatch(language, items);
    } else {
      const ahead = order.slice(1).map((i) => sentCode(graph[i].code, language, book.sliders));
      book.defer(() => {
        order.forEach((i, n) => run(hooks, language, graph[i], ids[i], book.sliders, n === 0 ? ahead : []));
      });
    }
    reseed(view);
    return;
  }
}

function run(hooks: CellHooks, language: string, block: CodeBlock, id: number | undefined, sliders: Readonly<Record<string, number>>, ahead: string[] = []): number {
  const send = sentCode(block.code, language, sliders);
  return hooks.run(block.language, block.code, block.from, id, { send: send === block.code ? undefined : send, ahead: ahead.length ? ahead : undefined });
}
