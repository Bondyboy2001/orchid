import { describe, expect, test } from "vitest";
import { discardPdfs, flushPdfs, holdPdfs, pdfFor, pdfGeneration, raisePdf, reloadPdf, trackPdf, trackPdfFlush, waitPdfWrite, writePdf } from "./pdfPanes";
import type { Backend } from "../ipc";
import type { PdfHandle } from "../pdf/host";

/** A PDF view's handle; `log` records what is asked of it, as `name:what`. */
function view(name: string, log: string[]): PdfHandle {
  return {
    open: () => {},
    step: () => {},
    flush: async () => void log.push(`${name}:flush`),
    discard: async () => void log.push(`${name}:discard`),
    keep: () => void log.push(`${name}:keep`),
    fileChanged: (bytes) => void log.push(`${name}:reload ${bytes.join()}`),
    hold: (ms) => void log.push(`${name}:hold ${ms}`),
    page: () => 1,
    goTo: () => {},
    pageTexts: async () => [],
    selection: () => null,
    text: async () => name,
    annotationCount: async () => 0,
    clearAnnotations: async () => {},
  };
}

describe("PDFs on screen", () => {
  test("a view opening in a pane that isn't active goes under the one already there", () => {
    const log: string[] = [];
    const first = view("first", log);
    const stops = [trackPdf("Under.pdf", first, false)]; // the only one: answers anyway
    expect(pdfFor("Under.pdf")).toBe(first);
    stops.push(trackPdf("Under.pdf", view("second", log), false));
    expect(pdfFor("Under.pdf")).toBe(first);
    for (const stop of stops) stop();
  });

  test("the same PDF in two panes: both are flushed, and closing one leaves the other", async () => {
    const log: string[] = [];
    const left = view("left", log);
    const right = view("right", log);
    const stopLeft = trackPdf("Paper.pdf", left);
    const stopRight = trackPdf("Paper.pdf", right);
    expect(pdfFor("Paper.pdf")).toBe(right);
    raisePdf("Paper.pdf", left);
    expect(pdfFor("Paper.pdf")).toBe(left);
    await flushPdfs();
    expect(log.sort()).toEqual(["left:flush", "right:flush"]);
    stopLeft();
    expect(pdfFor("Paper.pdf")).toBe(right);
    stopRight();
    expect(pdfFor("Paper.pdf")).toBeNull();
  });

  test("a sidebar being dragged holds every PDF on screen, one under another too", () => {
    const log: string[] = [];
    const stops = [trackPdf("Paper.pdf", view("left", log)), trackPdf("Paper.pdf", view("right", log), false), trackPdf("Book.pdf", view("book", log))];
    holdPdfs(250);
    expect(log.sort()).toEqual(["book:hold 250", "left:hold 250", "right:hold 250"]);
    for (const stop of stops) stop();
  });

  test("deleting a folder drops the pending highlights of the PDFs in it only", async () => {
    const log: string[] = [];
    const stops = [trackPdf("Docs/A.pdf", view("a", log)), trackPdf("Docs/A.pdf", view("a2", log)), trackPdf("Docsx/B.pdf", view("b", log))];
    const keep = await discardPdfs("Docs");
    expect(log.sort()).toEqual(["a2:discard", "a:discard"]);
    keep(); // the delete failed
    expect(log.slice(2).sort()).toEqual(["a2:keep", "a:keep"]);
    for (const stop of stops) stop();
  });

  test("writes to one PDF never overlap; after one, its other views are sent the bytes and the generation", async () => {
    const log: string[] = [];
    const sent: number[] = [];
    const left = view("left", log);
    const right = { ...view("right", log), fileChanged: (bytes: Uint8Array, generation: number) => void (log.push(`right:reload ${bytes.join()}`), sent.push(generation)) };
    const stops = [trackPdf("Overlap.pdf", left), trackPdf("Overlap.pdf", right), trackPdf("Other.pdf", view("other", log))];
    let finish!: () => void;
    const first = writePdf("Overlap.pdf", left, () => {
      log.push("left:write");
      return new Promise<Uint8Array>((resolve) => (finish = () => resolve(new Uint8Array([1]))));
    });
    const second = writePdf("Overlap.pdf", right, async () => {
      log.push("right:write");
      return new Uint8Array([2]);
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(log).toEqual(["left:write"]); // the second waits for the first
    finish();
    const [one, two] = await Promise.all([first, second]);
    expect(two).toBe(one! + 1);
    expect(sent).toEqual([one]);
    expect(log).toEqual(["left:write", "right:reload 1", "right:write", "left:reload 2"]);
    for (const stop of stops) stop();
  });

  test("a failed write (or none) reloads nothing, and the next write still goes ahead", async () => {
    const log: string[] = [];
    const left = view("left", log);
    const stops = [trackPdf("Failing.pdf", left), trackPdf("Failing.pdf", view("right", log))];
    await expect(writePdf("Failing.pdf", left, async () => Promise.reject(new Error("disk full")))).rejects.toThrow("disk full");
    expect(log).toEqual([]);
    expect(await writePdf("Failing.pdf", left, async () => null)).toBeNull(); // nothing written after all
    expect(log).toEqual([]);
    await writePdf("Failing.pdf", left, async () => {
      log.push("left:write");
      return new Uint8Array([3]);
    });
    expect(log).toEqual(["left:write", "right:reload 3"]);
    for (const stop of stops) stop();
  });

  test("waitPdfWrite waits for an in-flight write and reflects its generation", async () => {
    const log: string[] = [];
    const closing = view("closing", log);
    let finish!: () => void;
    const before = pdfGeneration("Reopen.pdf");
    const writing = writePdf("Reopen.pdf", closing, () => {
      log.push("write:start");
      return new Promise<Uint8Array>((resolve) => {
        finish = () => {
          log.push("write:done");
          resolve(new Uint8Array([9]));
        };
      });
    });
    let waited = false;
    const wait = waitPdfWrite("Reopen.pdf").then(() => {
      waited = true;
      log.push("wait:done");
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(waited).toBe(false);
    finish();
    await Promise.all([writing, wait]);
    expect(pdfGeneration("Reopen.pdf")).toBe(before + 1);
    expect(log).toEqual(["write:start", "write:done", "wait:done"]);
  });

  test("waitPdfWrite also waits for a closing tab's full flush chain", async () => {
    const log: string[] = [];
    let finishFlush!: () => void;
    trackPdfFlush(
      "Flush.pdf",
      new Promise<void>((resolve) => {
        finishFlush = () => {
          log.push("flush:done");
          resolve();
        };
      }),
    );
    let waited = false;
    const wait = waitPdfWrite("Flush.pdf").then(() => {
      waited = true;
      log.push("wait:done");
    });
    await Promise.resolve();
    expect(waited).toBe(false);
    finishFlush();
    await wait;
    expect(log).toEqual(["flush:done", "wait:done"]);
  });

  test("a PDF changed by something else is shown anew in every view, after a write under way", async () => {
    const log: string[] = [];
    const [left, right] = [view("left", log), view("right", log)];
    const stops = [trackPdf("Synced.pdf", left), trackPdf("Synced.pdf", right)];
    const backend = { pdfOpenRange: async () => ({ length: 2, initialData: Uint8Array.of(8, 9) }) } as unknown as Backend;
    const before = pdfGeneration("Synced.pdf");
    const write = writePdf("Synced.pdf", left, async () => Uint8Array.of(1));
    await Promise.all([write, reloadPdf(backend, "Synced.pdf")]);
    expect([log[0], ...log.slice(1).sort()]).toEqual(["right:reload 1", "left:reload 8,9", "right:reload 8,9"]);
    expect(pdfGeneration("Synced.pdf")).toBe(before + 2);
    for (const stop of stops) stop();
    await reloadPdf(backend, "Synced.pdf"); // not on screen: nothing to do
    expect(pdfGeneration("Synced.pdf")).toBe(before + 2);
  });
});
