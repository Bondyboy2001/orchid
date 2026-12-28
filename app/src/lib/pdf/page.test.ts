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
