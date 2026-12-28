// Which files Run file (⌘R) handles: these extensions run as programs. The
// program for each is chosen in crates/orchid-run/src/run.rs (`runners`); a
// Rust test keeps the lists in step. HTML, SVG, Typst and LaTeX aren't run:
// their pages are always beside the editor.
import { extensionOf } from "../paths";

const PROGRAM_EXTENSIONS = "py js mjs cjs ts mts rb pl sh bash zsh fish lua php r jl go swift java lean rs c cpp cc cxx sql m hs ml cs scala stan zig kt";

const PROGRAMS = new Set(PROGRAM_EXTENSIONS.split(" ").map((e) => `.${e}`));

/** "scene": a manim file, rendered and played in place of the file. The
 *  backend tells it from other programs (`Backend.sceneFile`). */
export type RunKind = "program" | "scene" | "compile";

const COMPILE_EXTENSIONS = "ts mts js mjs cjs rs c cpp cc cxx go zig kt swift hs ml lean java scala cs";
const COMPILABLE = new Set(COMPILE_EXTENSIONS.split(" ").map((ext) => `.${ext}`));

export function canCompile(path: string): boolean {
  return COMPILABLE.has(extensionOf(path).toLowerCase()) && !/\.d\.m?ts$/i.test(path);
}

export function runKind(path: string): RunKind | null {
  return PROGRAMS.has(extensionOf(path).toLowerCase()) ? "program" : null;
}

/** How long a run took, as shown beside its output. */
export const runTime = (ms: number) => (ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s`);

/** What's kept of a run's output, as said where the rest was cut. */
export const OUTPUT_LIMIT = "5,000 lines or 2 MB";
