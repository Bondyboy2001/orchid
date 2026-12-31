import { flushSync, mount, unmount } from "svelte";
import { afterEach, describe, expect, it, test, vi } from "vitest";
import type { Orchid } from "../app.svelte";
import type { Backend, SearchHit } from "../ipc";
import { SearchPanel as SearchState } from "../state/panels.svelte";
import SearchPanel from "./SearchPanel.svelte";

const HITS = [
  { path: "a.md", snippet: "one", line: 1, more: [] },
  { path: "b.md", snippet: "two", line: 5, more: [] },
  { path: "c.md", snippet: "three", line: 9, more: [] },
];

// A test that mounts the component first pays for the cold start (Svelte's
// runtime, jsdom's style lookups on focus): about 130 ms alone, but seconds
// under a busy full-suite run, past vitest's 5 s default. More time, same checks.
const MOUNTING = { timeout: 30_000 };

let view: ReturnType<typeof mount> | null = null;

function setup(exact = false) {
  const open = vi.fn();
  const app = {
    search: {
      query: "x",
      exact: exact ? { regex: true } : undefined,
      hits: HITS,
      running: false,
      error: null,
      scrollTop: 0,
      expanded: new Set<string>(),
      options: { matchCase: false, wholeWord: false, regex: false },
      run: vi.fn(),
    },
    vault: { label: (p: string) => p.replace(".md", ""), kind: () => "note" }, icons: { get: () => null, color: () => null },
    open,
  } as unknown as Orchid;
  view = mount(SearchPanel, { target: document.body, props: { app } });
  flushSync();
  const input = document.querySelector<HTMLInputElement>("input")!;
  const hits = [...document.querySelectorAll<HTMLButtonElement>("li > button")];
  const press = (key: string, init: KeyboardEventInit = {}) =>
    document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init }));
  return { open, input, hits, press, run: app.search.run, search: app.search };
}

afterEach(() => {
  if (view) unmount(view);
  view = null;
  document.body.innerHTML = "";
});

describe("SearchPanel keys", MOUNTING, () => {
  it("goes from the field into the results and between them", () => {
    const { input, hits, press } = setup();
    expect(document.activeElement).toBe(input);
    press("ArrowDown");
    expect(document.activeElement).toBe(hits[0]);
    press("ArrowDown");
    press("ArrowDown");
    expect(document.activeElement).toBe(hits[2]);
    press("ArrowDown");
    expect(document.activeElement).toBe(hits[2]);
    press("ArrowUp");
    expect(document.activeElement).toBe(hits[1]);
  });

  it("comes back to the field on ArrowUp from the first hit and on Escape", () => {
    const { input, press } = setup();
    press("ArrowDown");
    press("ArrowUp");
    expect(document.activeElement).toBe(input);
    press("ArrowDown");
    press("ArrowDown");
    press("Escape");
    expect(document.activeElement).toBe(input);
  });

  it("opens the hit on Enter as a click does", () => {
    const { open, hits, press } = setup();
    press("ArrowDown");
    press("ArrowDown");
    press("Enter");
    expect(open).toHaveBeenCalledWith("b.md", { newTab: false, line: 5 });
    press("Enter", { metaKey: true });
    expect(open).toHaveBeenLastCalledWith("b.md", { newTab: true, line: 5 });
    hits[2].click();
    expect(open).toHaveBeenLastCalledWith("c.md", { newTab: false, line: 9 });
  });
});

test("lists a file's first other matches, and the rest when asked", async () => {
  const search = new SearchState({} as Backend);
  const open = vi.fn();
  const app = { search, open, vault: { label: (path: string) => path, kind: () => "note" }, icons: { get: () => null, color: () => null } } as unknown as Orchid;
  search.hits = [{ path: "a.pdf", snippet: "page one", line: 0, more: [3, 5, 8, 9].map((line) => ({ snippet: `at ${line}`, line })) }];
  view = mount(SearchPanel, { target: document.body, props: { app } });
  flushSync();
  const rows = () => [...document.querySelectorAll<HTMLButtonElement>("li button")];
  const texts = () => rows().map((b) => b.textContent!.trim());
  expect(texts().slice(1)).toEqual(["at 3", "at 5", "2 more"]);
  rows()[3].click();
  await vi.waitFor(() => expect(texts().slice(1)).toEqual(["at 3", "at 5", "at 8", "at 9"]));
  expect(document.activeElement).toBe(rows()[3]);
  rows()[3].click();
  expect(open).toHaveBeenLastCalledWith("a.pdf", { newTab: false, page: 9 });
});

test("a match shows the heading or callout it is in, and its formulas drawn", async () => {
  const search = new SearchState({} as Backend);
  const app = { search, vault: { label: (path: string) => path, kind: () => "note" }, icons: { get: () => null, color: () => null } } as unknown as Orchid;
  search.hits = [{
    path: "a.md", snippet: "> [!definition] Maximum \u0002likelihood\u0003", line: 3, section: "Estimators",
    more: [{ snippet: "With $x_1$ the \u0002likelihood\u0003 is", line: 9, section: "Example" }, { snippet: "\u0002likelihood\u0003", line: 12 }],
  }];
  view = mount(SearchPanel, { target: document.body, props: { app } });
  flushSync();
  expect([...document.querySelectorAll("li .over")].map((el) => el.textContent)).toEqual(["Definition", "Example"]);
  expect(document.querySelector("li .matches")!.textContent).toBe("3");
  expect(document.querySelectorAll("li .tex")).toHaveLength(1);
  expect(document.querySelector("li")!.textContent).not.toContain("[!");
});

test("opening Replace makes the search exact and offers to replace, in all or one", async () => {
  const backend = { search: vi.fn(async () => 0) };
  const search = new SearchState(backend as unknown as Backend);
  const replaceMatches = vi.fn(async () => {});
  const app = { search, replaceMatches, vault: { label: (path: string) => path, kind: () => "note" }, icons: { get: () => null, color: () => null } } as unknown as Orchid;
  search.query = "rose";
  view = mount(SearchPanel, { target: document.body, props: { app } });
  flushSync();
  expect(document.querySelector('[aria-label="Replace with"]')).toBeNull();
  flushSync(() => document.querySelector<HTMLButtonElement>('[aria-label="Replace"]')!.click());
  const field = document.querySelector<HTMLInputElement>('[aria-label="Replace with"]')!;
  field.value = "tulip";
  flushSync(() => field.dispatchEvent(new InputEvent("input", { bubbles: true })));
  expect(search.replacement).toBe("tulip");
  expect(backend.search).toHaveBeenLastCalledWith("rose", 100, expect.any(Function), { matchCase: false, wholeWord: false, regex: false });
  flushSync(() => { search.hits = HITS; });
  document.querySelectorAll<HTMLButtonElement>(".replace-one")[1].click();
  expect(replaceMatches).toHaveBeenLastCalledWith("b.md");
  await new Promise((r) => setTimeout(r));
  flushSync();
  document.querySelector<HTMLButtonElement>(".all")!.click();
  expect(replaceMatches).toHaveBeenLastCalledWith(null);
});

describe("search latency", MOUNTING, () => {
  it("renders the first result and subsequent batches before the backend finishes", async () => {
    let send!: (hit: SearchHit) => void;
    let finish!: () => void;
    let frame!: () => void;
    const backend = {
      search: (_query: string, _limit: number, hit: typeof send) => new Promise<number>((resolve) => {
        send = hit;
        finish = () => resolve(2);
      }),
    } as unknown as Backend;
    const search = new SearchState(backend, { frame: (f) => (frame = f) });
    const app = { search, vault: { label: (path: string) => path, kind: () => "note" }, icons: { get: () => null, color: () => null } } as unknown as Orchid;
    view = mount(SearchPanel, { target: document.body, props: { app } });
    flushSync();
    const input = document.querySelector("input")!;
    input.value = "garden";
    flushSync(() => input.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText" })));
    expect(search.running).toBe(true);
    flushSync(() => send(HITS[0]));
    expect(document.querySelectorAll("li")).toHaveLength(1);
    flushSync(() => send(HITS[1]));
    expect(document.querySelectorAll("li")).toHaveLength(1);
    flushSync(frame);
    expect(document.querySelectorAll("li")).toHaveLength(2);
    expect(search.running).toBe(true);
    finish();
    await vi.waitFor(() => expect(search.running).toBe(false));
  });

  it("keeps the keyboard position across streamed pages and resets on a new search", async () => {
    const search = new SearchState({} as Backend);
    const app = { search, vault: { label: (path: string) => path, kind: () => "note" }, icons: { get: () => null, color: () => null } } as unknown as Orchid;
    const hits = Array.from({ length: 100 }, (_, line) => ({ path: line + ".md", line, snippet: "garden", more: [] }));
    search.hits = hits.slice(0, 60);
    view = mount(SearchPanel, { target: document.body, props: { app } });
    flushSync();
    const rows = document.getElementsByTagName("li");
    const initial = rows.length;
    expect(initial).toBeLessThan(60);
    const last = rows[initial - 1].querySelector("button")!;
    last.focus();
    flushSync(() => last.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })));
    await Promise.resolve();
    expect(document.activeElement).toBe(rows[initial].querySelector("button"));
    flushSync(() => { search.hits = hits; });
    expect(rows.length).toBeGreaterThan(initial);
    expect(rows[0].getAttribute("aria-setsize")).toBe("100");
    flushSync(() => { search.query = "other"; });
    expect(rows.length).toBe(initial);
  });

  it("starts an idle exact scan at once and gives composition longer", () => {
    const { input, run } = setup(true);
    vi.useFakeTimers();
    try {
      input.value = "rose";
      input.dispatchEvent(new InputEvent("input", { bubbles: true }));
      expect(run).toHaveBeenCalledExactlyOnceWith("rose");
      input.value = "rose花";
      input.dispatchEvent(new InputEvent("input", { bubbles: true, isComposing: true }));
      vi.advanceTimersByTime(16);
      expect(run).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(34);
      expect(run).toHaveBeenLastCalledWith("rose花");
    } finally {
      vi.useRealTimers();
    }
  });

  it("coalesces queries typed while a scan runs and cancels the pending one when pasting", () => {
    const { input, run, search } = setup(true);
    Object.assign(search, { running: true });
    vi.useFakeTimers();
    try {
      const scan = (value: string, inputType = "insertText") => {
        input.value = value;
        input.dispatchEvent(new InputEvent("input", { bubbles: true, inputType }));
      };
      scan("a");
      scan("ab");
      expect(run).not.toHaveBeenCalled();
      scan("pasted", "insertFromPaste");
      vi.advanceTimersByTime(100);
      expect(run).toHaveBeenCalledExactlyOnceWith("pasted");
    } finally {
      vi.useRealTimers();
    }
  });
});
