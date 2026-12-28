import { BoundedMap } from "../boundedMap";
import { mountIn, unmountIn } from "../editor/mounted";
import { lazy } from "../lazy";
import type { Shown } from "./types";

const scenesView = lazy(() => import("../ui/Scenes.svelte").then((m) => m.default));

/** Each block's scenes, or null if it failed, by its note and source: a
 *  note's preview asks again on every rebuild. */
const done = new BoundedMap<string, Shown[] | null>(100);
/** Blocks rendering now, so a redraw waits on the same render. */
const pending = new Map<string, Promise<void>>();

/** The source each element was last asked to show. */
const wanted = new WeakMap<Element, string>();

const keyOf = (note: string, code: string) => `${note}\0${code}`;

/** Whether `code`'s scenes are known not to render (false until tried). */
export function sceneFails(note: string, code: string): boolean {
  return done.get(keyOf(note, code)) === null;
}

/** Whether `code`'s scenes are rendered (a drawing shows them at once). */
export function sceneRendered(note: string, code: string): boolean {
  return !!done.get(keyOf(note, code));
}

/** Scenes a run is making now: a drawing waits for the run's videos rather
 *  than rendering them too. `end` gives them, or null to render after all. */
const running = new Map<string, { job: Promise<Shown[] | null>; end: (scenes: Shown[] | null) => void }>();

/** The scenes of `note` running now (their code): any others stopped. */
export function scenesRunning(note: string, codes: string[]) {
  const keys = new Set(codes.map((code) => keyOf(note, code)));
  for (const [key, run] of running) {
    if (key.startsWith(`${note}\0`) && !keys.has(key)) {
      running.delete(key);
      run.end(null);
    }
  }
  for (const key of keys) {
    if (running.has(key) || done.get(key)) continue;
    let end!: (scenes: Shown[] | null) => void;
    const job = new Promise<Shown[] | null>((resolve) => (end = resolve));
    running.set(key, { job, end });
  }
}

const sameScenes = (a: Shown[], b: Shown[]) => a.length === b.length && a.every((s, i) => s.src === b[i].src);

/** The scenes a run of `code` made, kept as its rendering unless it has one:
 *  a block that failed before draws now, without rendering again. Whether
 *  they are what it draws now (taken here, or already by another view). */
export function adoptScenes(note: string, code: string, scenes: Shown[]): boolean {
  const key = keyOf(note, code);
  const run = running.get(key);
  running.delete(key);
  run?.end(scenes.length ? scenes : null);
  if (!scenes.length) return false;
  const now = done.get(key);
  if (now) return sameScenes(now, scenes);
  if (pending.has(key) && !run) return false;
  done.set(key, scenes);
  return true;
}

/** Unmount the scenes `target` shows (its widget is gone): a render still
 *  going shows nothing in it. */
export function releaseScenes(target: HTMLElement) {
  wanted.delete(target);
  unmountIn(target);
}

function show(scenes: Shown[], target: HTMLElement, key: string) {
  unmountIn(target);
  target.replaceChildren();
  if (scenesView.value) return mountIn(target, scenesView.value, { scenes });
  void scenesView.load().then(() => {
    if (wanted.get(target) === key) show(scenes, target, key);
  });
}

/** Shows the scenes `code` (a ```manim block of `note`) renders in
 *  `target`: at once if rendered before, else a spinner while `render`
 *  makes them, then calls `drawn`. A block that fails calls `failed` (to
 *  show its code). */
export function renderScenes(note: string, code: string, render: () => Promise<Shown[]>, target: HTMLElement, failed: () => void, drawn?: () => void): void {
  const key = keyOf(note, code);
  wanted.set(target, key);
  const scenes = done.get(key);
  if (scenes) return show(scenes, target, key);
  if (scenes === null) return failed();
  const spinner = document.createElement("div");
  spinner.className = "spinner";
  target.replaceChildren(spinner);
  target.classList.add("cm-scene-rendering");
  let job = pending.get(key);
  if (!job) {
    const run = running.get(key);
    const make = run ? () => run.job.then((scenes) => scenes ?? render()) : render;
    job = make().then(
      (scenes) => void done.set(key, scenes),
      () => void done.set(key, null),
    );
    job.finally(() => pending.delete(key));
    pending.set(key, job);
  }
  void Promise.all([job, scenesView.load()]).then(() => {
    // Redrawn meanwhile, for other code, or its widget is gone.
    if (wanted.get(target) !== key) return;
    target.classList.remove("cm-scene-rendering");
    const scenes = done.get(key);
    if (scenes) {
      show(scenes, target, key);
      drawn?.();
    } else failed();
  });
}
