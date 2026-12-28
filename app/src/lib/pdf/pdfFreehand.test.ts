import { afterEach, describe, expect, test, vi } from "vitest";
import { startFreehand } from "./pdfFreehand";

describe("startFreehand incremental rendering", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  test("repaints only the dirty segment bbox and resets cleanly when the stroke shrinks", () => {
    const clipRects: [number, number, number, number][] = [];
    const maskFills: string[] = [];
    const pathInputs: string[] = [];

    class FakePath2D {
      constructor(d?: string) {
        if (typeof d === "string") pathInputs.push(d);
      }
      addPath() {}
    }
    vi.stubGlobal("Path2D", FakePath2D);

    const raf: { cb: FrameRequestCallback | null } = { cb: null };
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      raf.cb = cb;
      return 1;
    });
    vi.stubGlobal("cancelAnimationFrame", () => {
      raf.cb = null;
    });

    const makeCtx = (label: "main" | "mask" | "scratch") => ({
      canvas: { width: 1000, height: 1000, remove: vi.fn() },
      fillStyle: "",
      globalAlpha: 1,
      globalCompositeOperation: "source-over",
      save: vi.fn(),
      restore: vi.fn(),
      setTransform: vi.fn(),
      beginPath: vi.fn(),
      rect: vi.fn((x: number, y: number, w: number, h: number) => {
        if (label === "main") clipRects.push([x, y, w, h]);
      }),
      clip: vi.fn(),
      clearRect: vi.fn(),
      drawImage: vi.fn(),
      fill: vi.fn(() => {
        if (label === "mask") maskFills.push(pathInputs.at(-1) ?? "");
      }),
      fillRect: vi.fn(),
    });

    const mainCtx = makeCtx("main");
    const maskCtx = makeCtx("mask");
    const scratchCtx = makeCtx("scratch");
    let created = 0;
    const origCreateElement = document.createElement.bind(document);
    vi.spyOn(document, "createElement").mockImplementation((tag: string) => {
      const el = origCreateElement(tag);
      if (tag === "canvas") {
        const idx = created++;
        const ctx = idx === 0 ? mainCtx : idx === 1 ? maskCtx : scratchCtx;
        Object.defineProperty(el, "getContext", { value: () => ctx });
        Object.defineProperty(el, "width", {
          get: () => ctx.canvas.width,
          set: (v: number) => { ctx.canvas.width = v; },
        });
        Object.defineProperty(el, "height", {
          get: () => ctx.canvas.height,
          set: (v: number) => { ctx.canvas.height = v; },
        });
      }
      return el;
    });

    const page = origCreateElement("div");
    const wrapper = origCreateElement("div");
    wrapper.className = "canvasWrapper";
    const sheet = origCreateElement("canvas");
    sheet.width = 1000;
    sheet.height = 1000;
    wrapper.append(sheet);

    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.classList.add("highlight", "free");
    const defs = document.createElementNS("http://www.w3.org/2000/svg", "defs");
    const pathEl = document.createElementNS("http://www.w3.org/2000/svg", "path");
    defs.append(pathEl);
    svg.append(defs);
    wrapper.append(svg);

    const layer = origCreateElement("div");
    layer.className = "textLayer free";
    page.append(wrapper, layer);

    vi.spyOn(page, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 1000, 1000));
    vi.spyOn(layer, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 1000, 1000));
    vi.stubGlobal("devicePixelRatio", 1);

    let stop: (() => void) | null = null;
    startFreehand(page, () => false, (s) => (stop = s));

    // Step through a diagonal stroke across the entire 1000x1000 page.
    let kept = "";
    for (let i = 0; i < 40; i++) {
      const x = (i * 0.02 + 0.05).toFixed(3);
      const y = (i * 0.02 + 0.05).toFixed(3);
      const x2 = (i * 0.02 + 0.07).toFixed(3);
      const y2 = (i * 0.02 + 0.07).toFixed(3);
      const seg = `M${x} ${y} L${x2} ${y2} Z `;
      if (i > 0) kept += seg;
      pathEl.setAttribute("d", kept + seg);
      raf.cb?.(i * 16);
    }

    // Late frames stay tight around the moving tip instead of growing to ~850x850.
    const lastRect = clipRects.at(-1)!;
    expect(lastRect[2]).toBeLessThan(80);
    expect(lastRect[3]).toBeLessThan(80);
    // Committed segments are stamped once onto the offscreen mask, never cloned via Path2D(kept).
    expect(maskFills.length).toBeGreaterThan(30);
    expect(maskFills.every((p) => p.length < 60)).toBe(true);

    // Shrinking the path resets both canvases cleanly.
    const clearsBeforeReset = maskCtx.clearRect.mock.calls.length;
    pathEl.setAttribute("d", "M0.1 0.1 L0.12 0.12 Z ");
    raf.cb?.(1000);
    expect(maskCtx.clearRect.mock.calls.length).toBe(clearsBeforeReset + 1);

    (stop as (() => void) | null)?.();
    expect(maskCtx.canvas.width).toBe(0);
    expect(scratchCtx.canvas.width).toBe(0);
  });
});
