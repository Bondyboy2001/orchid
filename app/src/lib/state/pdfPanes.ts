// The PDFs on screen in Orchid's panes: so menu commands (⌘F, ⌘G) reach the
// one in the active tab, highlights not yet saved are written before Orchid
// quits or a file is deleted, the copilot knows the page, selection and
// text, and two panes showing one PDF keep each other's highlights.
import { SvelteMap } from "svelte/reactivity";
import { under } from "../paths";
import type { Backend } from "../ipc";
import type { PdfHandle } from "../pdf/host";
import { PathStacks } from "./pathStacks.svelte";

// Reactive, so what reads a PDF's selection or page follows it once it shows.
// A PDF in two panes has two handles; the one last tracked or raised answers.
const handles = new PathStacks<PdfHandle>();

/** Track the PDF showing `path`; returns the function that stops. One in a
 *  pane that isn't the active one (`active` false) goes under another. */
export function trackPdf(path: string, handle: PdfHandle, active = true): () => void {
  return handles.push(path, handle, active);
}

/** The pane showing `handle` became the active one: commands reach it. */
export function raisePdf(path: string, handle: PdfHandle) {
  handles.raise(path, handle);
}

export const pdfFor = (path: string) => handles.top(path);

/** A sidebar's edge is being dragged: the PDFs in the panes are held for `ms`
 *  after each move (see `PdfHandle.hold`). */
export function holdPdfs(ms: number) {
  for (const [, h] of handles.entries()) h.hold(ms);
}

/** PDFs whose last save failed, and why: their tabs show it, and quitting
 *  asks before their highlights go. Cleared by the next save that works. */
export const pdfSaveErrors = new SvelteMap<string, string>();

/** Save every open PDF's pending highlights; returns the PDFs still not
 *  saved (their last try failed). */
export async function flushPdfs(): Promise<string[]> {
  await Promise.all(handles.entries().map(([, h]) => h.flush()));
  return [...pdfSaveErrors.keys()].filter((p) => handles.of(p).length > 0);
}

/** `path` (a file or folder) is about to be deleted: drop the pending
 *  highlights of the PDFs in it, so none is written after it's gone.
 *  Returns the function that undoes it, should the delete fail. */
export async function discardPdfs(path: string): Promise<() => void> {
  const dropped = handles.entries().flatMap(([p, h]) => (under(p, path) ? [h] : []));
  await Promise.all(dropped.map((h) => h.discard()));
  return () => {
    for (const h of dropped) h.keep();
  };
}

// Each PDF's writes, chained, so two views of one never write at once, and
// how many there have been (each write's generation).
const writes = new Map<string, Promise<unknown>>();
const pendingFlushes = new Map<string, Set<Promise<void>>>();
const generations = new Map<string, number>();

/** How many times Orchid has written the PDF at `path` this session: what's
 *  read of it stays good while this stays the same (and no outside change
 *  comes). */
export const pdfGeneration = (path: string) => generations.get(path) ?? 0;

/** Track a closing tab's full flush promise so immediate reopens wait for all queued saves. */
export function trackPdfFlush(path: string, done: Promise<void>) {
  let set = pendingFlushes.get(path);
  if (!set) {
    set = new Set();
    pendingFlushes.set(path, set);
  }
  const settled = done.then(
    () => {},
    () => {},
  );
  set.add(settled);
  void settled.finally(() => {
    set!.delete(settled);
    if (set!.size === 0 && pendingFlushes.get(path) === set) pendingFlushes.delete(path);
  });
}

/** Wait for any write or closing flush for `path` already under way before reopening it. */
export async function waitPdfWrite(path: string): Promise<void> {
  while (true) {
    const write = writes.get(path);
    const flushes = pendingFlushes.get(path);
    if (!write && (!flushes || flushes.size === 0)) return;
    await Promise.all([write, ...(flushes ?? [])]);
  }
}

/** Something other than its views changed the PDF at `path` (a sync brought
 *  another machine's highlights): the views of it show it as it is now, so
 *  their next save starts from that. */
export function reloadPdf(backend: Backend, path: string): Promise<void> {
  if (!handles.of(path).length) return Promise.resolve();
  const settled = (writes.get(path) ?? Promise.resolve()).then(async () => {
    const bytes = await wholePdf(backend, path);
    const generation = pdfGeneration(path) + 1;
    generations.set(path, generation);
    for (const h of handles.of(path)) h.fileChanged(bytes.slice(), generation);
  }).catch(() => {}); // gone again: its own event follows
  writes.set(path, settled);
  return settled.then(() => {
    if (writes.get(path) === settled) writes.delete(path);
  });
}

async function wholePdf(backend: Backend, path: string): Promise<Uint8Array> {
  if (backend.pdfOpenRange) return (await backend.pdfOpenRange(path, Number.MAX_SAFE_INTEGER)).initialData;
  return new Uint8Array(await (await fetch(backend.assetUrl(path))).arrayBuffer());
}

/** Write the PDF at `path` for the view `from` (`write` does it, giving the
 *  bytes written, or null if it wrote nothing after all), after any write to
 *  it already under way; once written, its other views reload it. Resolves
 *  with the write's generation (null: nothing written). */
export function writePdf(path: string, from: PdfHandle, write: () => Promise<Uint8Array | null>): Promise<number | null> {
  const done = (writes.get(path) ?? Promise.resolve()).then(async () => {
    const bytes = await write();
    if (!bytes) return null;
    const generation = (generations.get(path) ?? 0) + 1;
    generations.set(path, generation);
    // A copy each: pdf.js hands the bytes it opens to its worker.
    for (const h of handles.of(path)) if (h !== from) h.fileChanged(bytes.slice(), generation);
    return generation;
  });
  const settled = done.then(
    () => {},
    () => {},
  );
  writes.set(path, settled);
  void settled.then(() => {
    if (writes.get(path) === settled) writes.delete(path);
  });
  return done;
}

