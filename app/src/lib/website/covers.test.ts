import { mount, unmount } from "svelte";
import { afterAll, beforeAll, beforeEach, expect, test, vi } from "vitest";
import App from "../../App.svelte";
import { Orchid } from "../app.svelte";
import type { Overlay } from "../appCommands";
import type { Backend, LiveWeb } from "../ipc";
import { MockBackend } from "../ipc/mock";
import { openDiagram } from "../diagram/viewer";
import { fakeLiveWeb } from "../test-utils";

// A live website is a native view, painted over the page: what shows over the
// panes shows through a hole in it (a dialog, dimming it), never hiding it.
// Each of these opens the real thing in the real window.

vi.mock("../editor/loader", async (importOriginal) => ({
  ...await importOriginal<typeof import("../editor/loader")>(),
  loadEditor: async () => ({}),
}));

let app: Orchid;
let view: ReturnType<typeof mount>;
const visible = vi.fn<(id: string, visible: boolean) => void>();
const bounds = vi.fn<LiveWeb["bounds"]>();
const focus = vi.fn();

beforeAll(async () => {
  vi.stubGlobal("ResizeObserver", class {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
  vi.stubGlobal("IntersectionObserver", ResizeObserver);
  document.elementFromPoint = () => null;
  Element.prototype.scrollIntoView = () => {};
  const opening = vi.spyOn(Orchid.prototype, "start");
  const backend = new MockBackend({ "a.md": "# A", "pic.png": "" });
  const first = new Orchid(backend);
  await first.openVault("/mock/V");
  await backend.relaunch();
  // Everything has a size, as nothing does without a layout.
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 800, 600));
  document.head.appendChild(document.createElement("style")).textContent = ".modal-backdrop { background-color: rgba(0, 0, 0, 0.5) } .split-mark { --fill: 10%; --edge: 50% }";
  (backend as Backend).liveWeb = fakeLiveWeb({ open: async () => "live", visible, bounds, focus });
  opening.mockClear();
  view = mount(App, { target: document.body, props: { backend } });
  await vi.waitFor(() => expect(opening).toHaveBeenCalled(), { interval: 2 });
  app = opening.mock.contexts[0] as Orchid;
  await vi.waitFor(() => expect(app.vault.info).not.toBeNull(), { interval: 2 });
  app.openWeb("https://example.com/");
  await vi.waitFor(() => expect(document.querySelector("[data-native-view]")).not.toBeNull(), { interval: 2 });
});

beforeEach(() => {
  visible.mockClear();
  bounds.mockClear();
  focus.mockClear();
});

afterAll(async () => {
  await unmount(view);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  visible.mockReset();
  localStorage.clear();
  document.body.innerHTML = "";
});

const overlays: Overlay[] = [
  { kind: "switcher", query: "" },
  { kind: "palette" },
  { kind: "theme" },
  { kind: "interface-font" },
  { kind: "file-font" },
  { kind: "code-font" },
  { kind: "font-sizes" },
  { kind: "new-source", folder: "" },
  { kind: "open-web-viewer" },
  { kind: "new-language", folder: "" }, { kind: "new-web-link", folder: "" },
  { kind: "folder-environment", folder: "" },
  { kind: "notebook-language", folder: "" },
  { kind: "settings" },
  { kind: "icons", path: "a.md" },
  { kind: "history", path: "a.md" },
  { kind: "trash" },
  { kind: "textbook-review" },
  { kind: "broken-links", links: [] },
];

const dialogs: [string, () => () => void][] = [
  ...overlays.map((overlay): [string, () => () => void] => [
    `the ${overlay.kind} overlay`,
    () => {
      app.ui.overlay = overlay;
      return () => (app.ui.overlay = null);
    },
  ]),
  ["a question", () => {
    void app.confirm({ title: "Sure?", okLabel: "Yes" });
    return () => app.answerConfirm(false);
  }],
  ["a picture shown large", () => {
    app.ui.viewImage = "pic.png";
    return () => (app.ui.viewImage = null);
  }],
  ["a link's preview", () => {
    app.ui.linkPreview = { link: { kind: "wiki", target: "a" }, from: "a.md", rect: new DOMRect(0, 0, 10, 10), immediate: true };
    return () => {
      app.ui.linkPreview = null;
      // Its card stays until it's shut.
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    };
  }],
  ["a diagram shown large", () => {
    openDiagram("flowchart LR; a-->b", () => {});
    return () => void document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  }],
  ["a vault that's gone", () => {
    app.vault.unavailable = true;
    return () => (app.vault.unavailable = false);
  }],
];

test("a live website hides while another tab is in front", async () => {
  const site = app.workspace.activePath!;
  app.open("pic.png");
  await vi.waitFor(() => expect(visible).toHaveBeenLastCalledWith("live", false), { timeout: 4000, interval: 2 });
  expect(document.querySelector("[data-native-view]")).toBeNull();
  app.open(site);
  await vi.waitFor(() => expect(visible).toHaveBeenLastCalledWith("live", true), { interval: 2 });
});

test.each(dialogs)("%s shows through a live website, which goes on showing", async (name, open) => {
  const dims = !/font-sizes|preview|diagram|vault/.test(name);
  const close = open();
  await vi.waitFor(() => expect(bounds).toHaveBeenLastCalledWith("live", expect.anything(), [expect.objectContaining({ width: 801 })], true, dims ? 0.5 : 1), { timeout: 4000, interval: 2 });
  expect(document.querySelector(".stage.dimmed") !== null).toBe(dims);
  close();
  await vi.waitFor(() => expect(bounds).toHaveBeenLastCalledWith("live", expect.anything(), [], false, 1), { interval: 2 });
  expect(visible).not.toHaveBeenCalledWith("live", false);
});

test("a website goes on showing under a dragged tab, tinted where that would split it", async () => {
  const pane = app.workspace.activePane;
  app.ui.tabDrop = { pane, index: 0 };
  await vi.waitFor(() => expect(document.querySelector(".drop-mark")).not.toBeNull(), { interval: 2 });
  app.ui.tabDrop = null;
  app.ui.splitDrop = { pane, side: "right" };
  await vi.waitFor(() => expect(bounds).toHaveBeenLastCalledWith("live", expect.anything(), [
    expect.objectContaining({ x: 0, width: 800, shows: 0.45 }),
    expect.objectContaining({ x: 2, width: 796, shows: 0.9 }),
  ], false, 1), { interval: 2 });
  // The keys and the clicks stay the site's.
  app.ui.splitDrop = null;
  await vi.waitFor(() => expect(bounds).toHaveBeenLastCalledWith("live", expect.anything(), [], false, 1), { interval: 2 });
  expect(visible).not.toHaveBeenCalledWith("live", false);
});

test("a website goes on showing, whole, under a file dragged from Finder", async () => {
  app.ui.fileDrag = { x: 0, y: 0 };
  await new Promise((done) => setTimeout(done, 60));
  expect(document.querySelector("[data-native-view]")).not.toBeNull();
  expect(visible).not.toHaveBeenCalled();
  app.ui.fileDrag = null;
});

test("a dragged file's name shows through a website, and follows the pointer", async () => {
  const row = [...document.querySelectorAll<HTMLElement>("nav button.row")].find((el) => el.textContent?.trim() === "a")!;
  const at = (type: string, x: number) => row.dispatchEvent(new PointerEvent(type, { bubbles: true, button: 0, pointerId: 1, clientX: x, clientY: 0 }));
  at("pointerdown", 0);
  at("pointermove", 100);
  await vi.waitFor(() => expect(bounds).toHaveBeenLastCalledWith("live", expect.anything(), [expect.objectContaining({ width: 801, shows: 0 })], false, 1), { interval: 2 });
  const label = document.querySelector<HTMLElement>(".drag-label")!;
  label.getBoundingClientRect = () => new DOMRect(200, 0, 50, 20);
  at("pointermove", 200);
  await vi.waitFor(() => expect(bounds).toHaveBeenLastCalledWith("live", expect.anything(), [expect.objectContaining({ x: 199.5, width: 51 })], false, 1), { interval: 2 });
  at("pointercancel", 200);
  await vi.waitFor(() => expect(bounds).toHaveBeenLastCalledWith("live", expect.anything(), [], false, 1), { interval: 2 });
  expect(visible).not.toHaveBeenCalledWith("live", false);
});

test("a website has the keyboard back once a dialog shuts, unless something typed in took it", async () => {
  const settled = () => vi.waitFor(() => expect(bounds).toHaveBeenLastCalledWith("live", expect.anything(), [], false, 1), { interval: 2 });
  (document.activeElement as HTMLElement | null)?.blur();
  app.ui.overlay = { kind: "palette" };
  await vi.waitFor(() => expect(document.querySelector(".modal")).not.toBeNull(), { interval: 2 });
  expect(focus).not.toHaveBeenCalled();
  app.ui.overlay = null;
  await vi.waitFor(() => expect(focus).toHaveBeenCalledWith("live"), { interval: 2 });

  await settled();
  focus.mockClear();
  app.ui.overlay = { kind: "palette" };
  await vi.waitFor(() => expect(document.querySelector(".modal")).not.toBeNull(), { interval: 2 });
  app.ui.overlay = null;
  const box = document.body.appendChild(document.createElement("textarea"));
  box.focus();
  await settled();
  await new Promise((done) => setTimeout(done, 60));
  expect(focus).not.toHaveBeenCalled();
  box.remove();
});
