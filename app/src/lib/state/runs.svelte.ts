// Run file (⌘R): each file's output panel, or for a manim scene file the
// videos it renders.
// Panels belong to a file, so every tab showing it shows the same one.
import type { Backend, RunExit, RunOutput } from "../ipc";
import { extensionOf, movedPath } from "../paths";
import { errorMessage } from "../primitives/errorMessage";
import { type RunKind, runKind } from "../notebook/run";
import { ID_BASE } from "../window";
import { English } from "./english.svelte";

/** A stretch of output: a command line, or text from one stream. */
interface OutputPart {
  kind: "command" | "stdout" | "stderr" | "truncated";
  text: string;
}

/** A video or picture a run rendered (an absolute path). */
type Rendered = Extract<RunOutput, { type: "media" }>;

const PANEL_MIN = 80;
const PANEL_DEFAULT = 240;
/** Coalesce consecutive same-stream batches up to this size to bound DOM node count. */
const COALESCE_LIMIT = 4096;

export class Run {
  readonly kind: RunKind;
  readonly id: number;
  output = $state<OutputPart[]>([]);
  /** What a scene rendered: the last run's until this one renders its own. */
  media = $state<Rendered[]>([]);
  #rendered = false;
  /** Hash of the file it ran, so a scene can render again when it changes. */
  hash = "";
  running = $state(false);
  exit = $state<RunExit | null>(null);
  /** Why it couldn't run (no program, couldn't start). */
  error = $state<string | null>(null);

  constructor(kind: RunKind, id: number) {
    this.kind = kind;
    this.id = id;
  }

  add(o: RunOutput) {
    this.#show(o, true);
  }

  /** Output already joined into batches: appended, never folded into the
   *  batch before it, so drawing more output doesn't copy what is drawn. */
  addBatch(outputs: RunOutput[]) {
    for (const o of outputs) this.#show(o, false);
  }

  #show(o: RunOutput, merge: boolean) {
    if (o.type === "media") {
      if (!this.#rendered) this.media = [];
      this.#rendered = true;
      this.media.push(o);
      return;
    }
    const kind = o.type;
    const text = o.type === "command" ? o.line : o.type === "truncated" ? "" : o.text;
    const last = this.output.at(-1);
    // Coalesce consecutive chunks of the same stream when merging directly or
    // when the combined batch stays small (< 4 KB) so streaming runs don't
    // accumulate thousands of DOM nodes.
    if ((kind === "stdout" || kind === "stderr") && last?.kind === kind && (merge || last.text.length + text.length <= COALESCE_LIMIT)) {
      last.text += text;
    } else {
      this.output.push({ kind, text });
    }
  }

  /** It ended: the last run's media go unless this one replaced them. */
  end() {
    this.running = false;
    if (!this.#rendered) this.media = [];
  }
}

export class Runs {
  #backend: Backend;
  #runs = $state<Record<string, Run>>({});
  #starts = new Map<string, number>();
  #nextId = ID_BASE + 1;
  #prepared = false;
  /** Lean files shown in English: they share the runs' ids and lifetimes. */
  readonly english: English;
  /** The panel's height in px, the same for every file. */
  height = $state(PANEL_DEFAULT);

  constructor(backend: Backend) {
    this.#backend = backend;
    this.english = new English(backend, () => this.#nextId++);
  }

  get(path: string): Run | null {
    return this.#runs[path] ?? null;
  }

  /** Run `path`, replacing what its panel showed; `hash`
   *  is the saved file's. The caller saves it first. Resolves once the panel
   *  shows, while the run goes on; never throws. */
  async start(path: string, hash = "", compile = false) {
    let kind: RunKind | null = compile ? "compile" : runKind(path);
    if (!kind) return;
    const gen = (this.#starts.get(path) ?? 0) + 1;
    this.#starts.set(path, gen);
    // Which programs are manim scene files is Run file's to say.
    if (kind === "program" && (await this.#backend.sceneFile(path).catch(() => false))) kind = "scene";
    // A newer start or close superseded this one while `sceneFile` was in flight.
    if (this.#starts.get(path) !== gen) return;
    this.stop(path);
    const run = new Run(kind, this.#nextId++);
    run.hash = hash;
    const before = this.#runs[path];
    if (kind === "scene" && before?.kind === "scene") run.media = before.media;
    this.#runs[path] = run;
    void this.#run(path, run);
  }

  /** A file opened: for Typst, the backend finds the fonts its preview will
   *  need now (once); for Lean, the toolchain Run file starts. */
  prepare(path: string) {
    const ext = extensionOf(path).toLowerCase();
    if (ext === ".lean") void this.#backend.prepareRun(path).catch(() => {});
    if (this.#prepared || ext !== ".typ") return;
    this.#prepared = true;
    void this.#backend.prepareTypeset().catch(() => {});
  }

  async #run(path: string, run: Run) {
    run.running = true;
    // A fast program can print thousands of pieces in one frame. Draw them
    // together (adjacent pieces of a stream joined) rather than re-laying out
    // the whole output for each. Batches stay separate once drawn: appending
    // them never copies the output already on screen.
    const pending: RunOutput[] = [];
    let timer: ReturnType<typeof setTimeout> | null = null;
    const flush = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      const batched: RunOutput[] = [];
      for (const o of pending.splice(0)) {
        const last = batched.at(-1);
        if ((o.type === "stdout" || o.type === "stderr") && last?.type === o.type) {
          last.text += o.text;
        } else {
          batched.push({ ...o });
        }
      }
      run.addBatch(batched);
    };
    const add = (o: RunOutput) => {
      pending.push(o);
      if (!timer) timer = setTimeout(flush, 32);
    };
    try {
      run.exit = await this.#backend.runFile(path, run.id, add, run.kind === "compile");
    } catch (e) {
      run.error = errorMessage(e);
    } finally {
      flush();
      run.end();
    }
  }

  /** Whether `path`'s scene, done rendering, rendered a version other than
   *  `hash` (it changed on disk); it then counts as rendering `hash`, so only
   *  one caller re-runs it. A change during a render waits for it to end. */
  stale(path: string, hash: string): boolean {
    const run = this.#runs[path];
    if (run?.kind !== "scene" || run.running || !run.hash || !hash || run.hash === hash) return false;
    run.hash = hash;
    return true;
  }

  stop(path: string) {
    const run = this.#runs[path];
    if (run?.running) void this.#backend.stopRun(run.id).catch(() => {});
  }

  close(path: string) {
    this.#starts.delete(path);
    this.stop(path);
    delete this.#runs[path];
  }

  release(open: Set<string>) {
    this.english.release(open);
    for (const path of Object.keys(this.#runs)) if (!open.has(path)) this.close(path);
  }

  stopAll() {
    this.english.release(new Set());
    this.#starts.clear();
    for (const path of Object.keys(this.#runs)) this.close(path);
  }

  renamed(from: string, to: string) {
    this.english.renamed(from, to);
    for (const path of [...this.#starts.keys()]) {
      const moved = movedPath(path, from, to);
      if (moved === null) continue;
      const gen = this.#starts.get(path)!;
      this.#starts.delete(path);
      this.#starts.set(moved, gen);
    }
    for (const path of Object.keys(this.#runs)) {
      const moved = movedPath(path, from, to);
      if (moved === null) continue;
      const run = this.#runs[path];
      delete this.#runs[path];
      this.#runs[moved] = run;
    }
  }

  resize(height: number) {
    this.height = Math.round(Math.max(PANEL_MIN, height));
  }
}
