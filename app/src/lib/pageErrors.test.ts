import { describe, expect, test } from "vitest";
import { addPageError, PageErrors, pageChanged, pageErrorList } from "./pageErrors";
import PAGE_PLACE from "./pagePlace.js?raw";
import { pageErrorsTool } from "./agent/pageErrorsTool";

describe("page errors", () => {
  test("repeats are dropped, long ones cut, only the last 20 kept", () => {
    let list: string[] = [];
    list = addPageError(addPageError(list, "a"), "a");
    expect(list).toEqual(["a"]);
    expect(addPageError([], "x".repeat(900))[0]).toHaveLength(500);
    for (let i = 0; i < 30; i++) list = addPageError(list, `e${i}`);
    expect(list).toHaveLength(20);
    expect(list.at(-1)).toBe("e29");
    expect(list[0]).toBe("e10");
  });

  test("kept per page until it is drawn again", () => {
    const store = new PageErrors();
    store.report("a.html", "boom");
    store.report("a.html", "boom");
    store.report("b.html", "other");
    expect(store.errors("a.html")).toEqual(["boom"]);
    store.clear("a.html");
    expect(store.errors("a.html")).toEqual([]);
    expect(store.errors("b.html")).toEqual(["other"]);
    expect(pageErrorList(["a\nb", "c"])).toBe("- a b\n- c");
  });

  test("a page draws again for itself and its folder, not for other changes", () => {
    expect(pageChanged(["cars/car.html"], "cars/car.html")).toBe(true);
    expect(pageChanged(["cars/model.glb"], "cars/car.html")).toBe(true);
    expect(pageChanged(["cars/img/a.png"], "cars/car.html")).toBe(true);
    expect(pageChanged(["books/prob.pdf"], "cars/car.html")).toBe(false);
    expect(pageChanged(["carsx/a.css"], "cars/car.html")).toBe(false);
    expect(pageChanged(["notes.md"], "cool.html")).toBe(true);
    expect(pageChanged(["books/prob.pdf"], "cool.html")).toBe(false);
  });
});

describe("pagePlace.js error capture", () => {
  function run() {
    const posted: string[] = [];
    const listeners: Record<string, (e: unknown) => void> = {};
    const logged: unknown[][] = [];
    const fakeConsole = { error: (...a: unknown[]) => void logged.push(a) };
    const fakeWindow = { name: "" };
    new Function("window", "parent", "console", "addEventListener", "requestAnimationFrame", "cancelAnimationFrame", PAGE_PLACE)(
      fakeWindow,
      { postMessage: (m: { orchidError?: string }) => m.orchidError && posted.push(m.orchidError) },
      fakeConsole,
      (type: string, fn: (e: unknown) => void) => (listeners[type] = fn),
      () => 0,
      () => {},
    );
    return { posted, listeners, console: fakeConsole, logged };
  }

  test("window errors, rejections and console.error reach the preview, once each", () => {
    const { posted, listeners, console } = run();
    listeners.error({ message: "x is not defined", lineno: 7 });
    listeners.unhandledrejection({ reason: new Error("no model") });
    console.error("THREE.WebGLProgram: Shader Error", { a: 1 });
    console.error("THREE.WebGLProgram: Shader Error", { a: 1 });
    expect(posted).toEqual([
      "x is not defined (line 7)",
      "Unhandled promise rejection: no model",
      'console.error: THREE.WebGLProgram: Shader Error {"a":1}',
    ]);
  });

  test("the page's own console.error still runs; the page remembers 20 messages, so an old one can be sent again", () => {
    const { posted, console, logged } = run();
    console.error("hi");
    expect(logged).toEqual([["hi"]]);
    for (let i = 0; i < 25; i++) console.error(`e${i}`);
    console.error("e24");
    expect(posted.length).toBe(26);
    console.error("e0");
    expect(posted.length).toBe(27);
  });
});

describe("page_errors tool", () => {
  const deps = (errors: string[], opens = true) => ({
    vaultPath: (p: string) => {
      if (p.startsWith("/elsewhere")) throw new Error("outside");
      return p;
    },
    shown: async () => opens,
    errors: () => errors,
  });

  test("lists what the page reported, or that it reported nothing", async () => {
    expect(await pageErrorsTool(deps(["boom"]), { path: "a.html" }, 0)).toEqual({ text: "The page reported:\n- boom", isError: false });
    expect(await pageErrorsTool(deps([]), { path: "a.html" }, 0)).toEqual({ text: "The page has reported no errors.", isError: false });
  });

  test("refuses what it can't check", async () => {
    expect(await pageErrorsTool(deps([]), {}, 0)).toMatchObject({ isError: true });
    expect(await pageErrorsTool(deps([]), { path: "/elsewhere/a.html" }, 0)).toMatchObject({ isError: true });
    expect(await pageErrorsTool(deps([]), { path: "a.md" }, 0)).toMatchObject({ isError: true, text: "“a.md” isn't an HTML page" });
    expect(await pageErrorsTool(deps([], false), { path: "a.html" }, 0)).toMatchObject({ isError: true });
  });
});
