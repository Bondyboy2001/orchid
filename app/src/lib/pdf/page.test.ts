import { afterEach, describe, expect, test, vi } from "vitest";
import type { NativeHost } from "./native";
import { nativePages, placePage } from "./page";

const size = { width: 600, height: 800 };

const backend = (host: NativeHost) => host;

describe("native preview pages", () => {
  afterEach(() => vi.unstubAllGlobals());

  test("fall back to pdf.js where nothing draws natively or a page is gone", async () => {
    expect(await nativePages(backend({}), ["a"])).toBeNull();
    const sizes = vi.fn(async () => [size, null]);
    const b = backend({ typesetPageSizes: sizes, typesetPageImage: async () => null, typesetPageText: async () => null });
    expect(await nativePages(b, ["a", "b"])).toBeNull();
    expect(await nativePages(b, [])).toBeNull();
  });

  test("draw the page's image with its text over it, stretched to each run's box", async () => {
    vi.stubGlobal("createImageBitmap", async () => Object.assign(document.createElement("canvas"), { close() {} }));
    const image = vi.fn(async () => new Uint8Array([1]));
    const b = backend({
      typesetPageSizes: async () => [size],
      typesetPageImage: image,
      typesetPageText: async () => [{ text: "Hello world", x: 72, y: 100, width: 120, height: 12 }],
    });
    const pages = (await nativePages(b, ["k1"]))!;
    expect(await pages.size(1)).toEqual(size);
    const el = placePage(await pages.size(1), 300);
    await pages.paint(1, el);
    expect(image).toHaveBeenCalledWith("k1", expect.any(Number));
    expect(el.querySelector("canvas")).not.toBeNull();
    const span = el.querySelector<HTMLElement>(".textLayer span")!;
    expect(span.textContent).toBe("Hello world");
    const scale = Number(el.dataset.scale);
    expect(parseFloat(span.style.left)).toBeCloseTo(72 * scale);
    expect(parseFloat(span.style.top)).toBeCloseTo(100 * scale);
  });

  test("each word goes where it's printed, and the line still copies whole", async () => {
    vi.stubGlobal("createImageBitmap", async () => Object.assign(document.createElement("canvas"), { close() {} }));
    // Every letter 50 wide at 100 px.
    const measured = vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({ drawImage() {}, measureText: (t: string) => ({ width: t.length * 50 }) } as never);
    vi.resetModules();
    const fresh = await import("./page");
    const run = { text: "ab cdef", x: 10, y: 20, width: 90, height: 10 };
    const b = backend({
      typesetPageSizes: async () => [size],
      typesetPageImage: async () => new Uint8Array([1]),
      typesetPageText: async () => [
        { ...run, words: [10, 40, 48, 100] },
        { ...run, words: [48, 100, 10, 40] }, // right to left: stretched as one
      ],
    });
    const el = fresh.placePage(size, 600);
    await (await fresh.nativePages(b, ["k1"]))!.paint(1, el);
    measured.mockRestore();
    const [placed, stretched] = el.querySelectorAll<HTMLElement>(".textLayer > span");
    const parts = [...placed.querySelectorAll<HTMLElement>("span")];
    expect(placed.textContent).toBe("ab cdef");
    // 30, 8 and 52 wide: each letter's own 5, and the rest shared out.
    expect(parts.map((p) => [p.textContent, parseFloat(p.style.letterSpacing)])).toEqual([["ab", 1], [" ", 0.3], ["cdef", 0.8]]);
    expect(stretched.children).toHaveLength(0);
    expect(stretched.style.transform).toContain("scaleX");
  });

  test("deferText draws the canvas immediately and attaches text only when connected", async () => {
    vi.stubGlobal("createImageBitmap", async () => Object.assign(document.createElement("canvas"), { close() {} }));
    const text = vi.fn(async () => [{ text: "Deferred", x: 10, y: 20, width: 40, height: 12 }]);
    const b = backend({
      typesetPageSizes: async () => [size],
      typesetPageImage: async () => new Uint8Array([1]),
      typesetPageText: text,
    });
    const pages = (await nativePages(b, ["k1"]))!;
    const el = placePage(await pages.size(1), 300);
    await pages.paint(1, el, { deferText: true });
    expect(el.querySelector("canvas")).not.toBeNull();
    expect(el.querySelector(".textLayer")).toBeNull();
    expect(text).not.toHaveBeenCalled();

    // Disconnected elements skip text fetching completely.
    await pages.attachText!(1, el);
    expect(text).not.toHaveBeenCalled();

    // Once connected, attachText populates the text layer once.
    document.body.append(el);
    await pages.attachText!(1, el);
    expect(text).toHaveBeenCalledTimes(1);
    expect(el.querySelector(".textLayer span")?.textContent).toBe("Deferred");
    el.remove();
  });

  test("a page that can't be drawn fails, so it's drawn again later", async () => {
    const b = backend({ typesetPageSizes: async () => [size], typesetPageImage: async () => null, typesetPageText: async () => null });
    const pages = (await nativePages(b, ["k1"]))!;
    await expect(pages.paint(1, placePage(size, 300))).rejects.toThrow();
  });
});
