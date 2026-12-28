import { createRawSnippet, flushSync, mount, unmount } from "svelte";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type Backend, BackendError, type LiveWebAsk, type LiveWebSaved, type LiveWebState } from "../ipc/backend";
import { answerConfirm, fakeLiveWeb, openApp } from "../test-utils";
import { holesIn, onLayersChange } from "../primitives/layers";
import { placeMenu } from "../primitives/menu";
import CopilotWindow from "../ui/copilot/CopilotWindow.svelte";
import WebsiteUrlDialog from "./WebsiteUrlDialog.svelte";
import WebsiteView from "./WebsiteView.svelte";

const started = (files: Record<string, string>) => openApp(files);

const cleanups: (() => void)[] = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()?.();
  document.body.innerHTML = "";
});

describe("web viewer", () => {
  it("opens http(s) links in virtual Web Viewer tabs and non-http externally", async () => {
    const { app, backend } = await started({ "a.md": "" });
    await app.follow({ kind: "url", target: "https://nas.example.ts.net:42476/watch/video/abc" }, "a.md");
    const active = app.workspace.activePath!;
    expect(active.startsWith("\0web/")).toBe(true);
    expect(app.webTab(active)?.url).toBe("https://nas.example.ts.net:42476/watch/video/abc");
    expect(backend.opened).toEqual([]);

    await app.follow({ kind: "url", target: "mailto:hi@example.com" }, "a.md");
    expect(backend.opened).toEqual(["mailto:hi@example.com"]);
  });

  it("WebsiteUrlDialog opens in Web Viewer on Enter and clips on Shift+Enter", async () => {
    const { app } = await started({ "a.md": "" });
    const spyOpen = vi.spyOn(app, "openWeb").mockReturnValue("\0web/1");
    const spyClip = vi.spyOn(app, "clipUrl").mockResolvedValue();

    const mountDialog = () => {
      app.ui.overlay = { kind: "open-web-viewer" };
      const target = document.createElement("div");
      document.body.appendChild(target);
      const comp = mount(WebsiteUrlDialog, { target, props: { app } });
      cleanups.push(() => unmount(comp));
      const input = target.querySelector("input")!;
      input.value = "https://nas.example.ts.net:42476/watch/video/abc";
      input.dispatchEvent(new Event("input", { bubbles: true }));
      flushSync();
      return input;
    };

    mountDialog().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    expect(spyOpen).toHaveBeenLastCalledWith("https://nas.example.ts.net:42476/watch/video/abc");

    mountDialog().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", shiftKey: true, bubbles: true, cancelable: true }));
    expect(spyClip).toHaveBeenLastCalledWith("Clippings", "https://nas.example.ts.net:42476/watch/video/abc");
  });

  it("placeMenu tracks open context menus and geometric overlap", async () => {
    const over = { left: 100, top: 40, right: 1200, bottom: 800 };
    const changed = vi.fn();
    cleanups.push(onLayersChange(changed));

    expect(holesIn(over)).toEqual([]);
    const el = document.createElement("div");
    el.getBoundingClientRect = () => ({ left: 10, top: 20, right: 180, bottom: 200, width: 170, height: 180, x: 10, y: 20, toJSON: () => ({}) });
    document.body.appendChild(el);
    const detach = placeMenu(10, 20)(el);
    await Promise.resolve();
    expect(changed).toHaveBeenCalledTimes(1);

    expect(holesIn({ left: 260, top: 40, right: 1200, bottom: 800 })).toEqual([]);
    expect(holesIn(over)).toEqual([{ left: 10, top: 20, right: 180, bottom: 200, radius: 0, shows: 0 }]);

    detach?.();
    await Promise.resolve();
    expect(changed).toHaveBeenCalledTimes(2);
    expect(holesIn(over)).toEqual([]);
  });

  it("WebsiteView mounts native child webview, updates tab title, syncs zoom, and clips", async () => {
    const { app, backend } = await started({ "a.md": "" });
    const path = app.openWeb("https://example.com/watch/video/1");

    let stateListener: ((s: { id: string; url: string; title: string | null; canBack: boolean; canForward: boolean; loading: boolean | null; error: string | null }) => void) | null = null;
    const liveOpen = vi.fn(async () => "live-web-1");
    const liveBounds = vi.fn();
    const liveVisible = vi.fn();
    const liveZoom = vi.fn();
    const liveGo = vi.fn();
    const liveClip = vi.fn(async () => ({
      title: "Clipped",
      markdown: "# Clipped\n\n[https://example.com/watch/video/1](https://example.com/watch/video/1)\n\nHello world from web viewer.",
      url: "https://example.com/watch/video/1",
    }));
    const clipSave = vi.fn(async () => "Clippings/Clipped.md");
    const liveClose = vi.fn();

    const b: Backend = backend;
    b.websiteClipSave = clipSave;
    b.liveWeb = fakeLiveWeb({
      open: liveOpen,
      bounds: liveBounds,
      visible: liveVisible,
      zoom: liveZoom,
      go: liveGo,
      clip: liveClip,
      close: liveClose,
      onState: async (fn) => {
        stateListener = fn;
        return () => {
          stateListener = null;
        };
      },
    });

    const target = document.createElement("div");
    document.body.appendChild(target);
    const comp = mount(WebsiteView, {
      target,
      props: { app, path, focused: true, active: true },
    });

    await vi.waitFor(() => expect(liveOpen).toHaveBeenCalledTimes(1));
    expect(liveOpen).toHaveBeenCalledWith(
      "https://example.com/watch/video/1",
      expect.any(Object),
      true,
      { path, zoom: app.zoom },
    );

    await vi.waitFor(() => expect(stateListener).not.toBeNull());
    stateListener!({
      id: "live-web-1",
      url: "https://example.com/watch/video/1",
      title: "How to Science - Rose",
      canBack: true,
      canForward: false,
      loading: false,
      error: null,
    });
    flushSync();

    const urlInput = target.querySelector<HTMLInputElement>("input.url-bar")!;
    expect(urlInput.value).toBe("https://example.com/watch/video/1");
    expect(app.webTabTitle(path)).toBe("How to Science - Rose");

    // Zoom sync forwards zoom changes to the child webview.
    app.zoom = 1.25;
    flushSync();
    expect(liveZoom).toHaveBeenLastCalledWith("live-web-1", 1.25);

    const backBtn = target.querySelector<HTMLButtonElement>('button[aria-label="Go back"]')!;
    expect(backBtn.disabled).toBe(false);
    backBtn.click();
    expect(liveGo).toHaveBeenCalledWith("live-web-1", -1);

    // Non-overlapping sidebar menu must NOT hide the live webview.
    const stageEl = target.querySelector<HTMLDivElement>(".stage")!;
    stageEl.getBoundingClientRect = () => ({ left: 260, top: 40, right: 1200, bottom: 800, width: 940, height: 760, x: 260, y: 40, toJSON: () => ({}) });
    const sidebarMenu = document.createElement("div");
    sidebarMenu.getBoundingClientRect = () => ({ left: 10, top: 50, right: 200, bottom: 250, width: 190, height: 200, x: 10, y: 50, toJSON: () => ({}) });
    document.body.appendChild(sidebarMenu);
    const detachSidebarMenu = placeMenu(10, 50)(sidebarMenu);
    flushSync();
    detachSidebarMenu?.();
    flushSync();

    // One over the site shows through it, never hiding it or standing a picture
    // in for it (a flash), and has the clicks and keys until it shuts.
    liveVisible.mockClear();
    const menuOver = document.createElement("div");
    menuOver.getBoundingClientRect = () => ({ left: 200, top: 50, right: 400, bottom: 250, width: 200, height: 200, x: 200, y: 50, toJSON: () => ({}) });
    document.body.appendChild(menuOver);
    const detachMenuOver = placeMenu(200, 50)(menuOver);
    await vi.waitFor(() => expect(liveBounds).toHaveBeenLastCalledWith("live-web-1", expect.any(Object), [expect.objectContaining({ width: 201 * 1.25, height: 201 * 1.25 })], true, 1));
    detachMenuOver?.();
    await vi.waitFor(() => expect(liveBounds).toHaveBeenLastCalledWith("live-web-1", expect.any(Object), [], false, 1));
    expect(liveVisible).not.toHaveBeenCalledWith("live-web-1", false);

    // Beside the floating copilot it's untouched. Under it, however far, it
    // keeps its size and shows, with a hole where the copilot is.
    let copilotLeft = 1203;
    const copilotRect = () => ({ left: copilotLeft, top: 40, right: 2052, bottom: 800, width: 2052 - copilotLeft, height: 760, x: copilotLeft, y: 40, toJSON: () => ({}) });
    const rects = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(copilotRect);
    const copilotHost = document.createElement("div");
    document.body.appendChild(copilotHost);
    app.copilotPlace.setMode("float");
    liveVisible.mockClear();
    const copilot = mount(CopilotWindow, {
      target: copilotHost,
      props: { win: app.copilotPlace.window, shown: true, left: 0, children: createRawSnippet(() => ({ render: () => "<p></p>" })) },
    });
    flushSync();
    await new Promise((done) => setTimeout(done, 20));
    flushSync();
    expect(liveVisible).not.toHaveBeenCalledWith("live-web-1", false);
    copilotLeft = 900;
    app.copilotPlace.window.resize(1152, 740);
    const whole = { x: 325, y: 50, width: 1175, height: 950 };
    const hole = (left: number) => ({ x: (left - 0.5) * 1.25 - 325, y: 39.5 * 1.25 - 50, width: (2052 - left + 1) * 1.25, height: 761 * 1.25, radius: 0, shows: 0 });
    await vi.waitFor(() => expect(liveBounds).toHaveBeenLastCalledWith("live-web-1", whole, [hole(900)], false, 1));
    copilotLeft = 300;
    app.copilotPlace.window.resize(1752, 760);
    await vi.waitFor(() => expect(liveBounds).toHaveBeenLastCalledWith("live-web-1", whole, [hole(300)], false, 1));
    copilotLeft = 1203;
    app.copilotPlace.window.resize(849, 740);
    await vi.waitFor(() => expect(liveBounds).toHaveBeenLastCalledWith("live-web-1", whole, [], false, 1));

    expect(liveVisible).not.toHaveBeenCalledWith("live-web-1", false);
    unmount(copilot);
    app.copilotPlace.hide();
    rects.mockRestore();
    flushSync();

    // Built-in Orchid Clipper saves the page into Clippings/ and opens it.
    target.querySelector<HTMLButtonElement>('button[aria-label="Clip page to note"]')!.click();
    await vi.waitFor(() => expect(liveClip).toHaveBeenCalledWith("live-web-1"));
    await vi.waitFor(() => expect(clipSave).toHaveBeenCalledWith(
      "Clippings",
      "Clipped",
      expect.stringContaining("Hello world from web viewer."),
    ));
    await vi.waitFor(() => expect(app.workspace.activePath).toBe("Clippings/Clipped.md"));

    unmount(comp);
    expect(liveClose).toHaveBeenCalledWith("live-web-1");
  });

  it("keeps the title and loading state of a site that finishes before its webview id is back", async () => {
    const { app, backend } = await started({ "a.md": "" });
    const path = app.openWeb("https://example.com");
    const b: Backend = backend;
    let listener: ((s: LiveWebState) => void) | null = null;
    b.liveWeb = fakeLiveWeb({
      onState: async (fn) => {
        listener = fn;
        return () => {};
      },
      open: async () => {
        const state = { url: "https://example.com/", canBack: false, canForward: false, error: null };
        listener!({ ...state, id: "live-web-other", title: "Another tab", loading: null });
        listener!({ ...state, id: "live-web-7", title: "Example Domain", loading: null });
        listener!({ ...state, id: "live-web-7", title: null, loading: false });
        return "live-web-7";
      },
    });
    const target = document.createElement("div");
    document.body.appendChild(target);
    const comp = mount(WebsiteView, { target, props: { app, path, focused: true, active: true } });
    cleanups.push(() => unmount(comp));
    await vi.waitFor(() => expect(app.webTabTitle(path)).toBe("Example Domain"));
    flushSync();
    expect(target.querySelector(".stage")!.textContent).not.toContain("Loading");
  });

  /** A site open in a tab, and what its webview says. */
  async function site(parts: Parameters<typeof fakeLiveWeb>[0] = {}) {
    const { app, backend } = await started({ "a.md": "" });
    const path = app.openWeb("https://example.com/");
    let say!: (s: LiveWebState) => void;
    let ask!: (a: LiveWebAsk) => void;
    let saved!: (s: LiveWebSaved) => void;
    const visible = vi.fn();
    const answer = vi.fn();
    const open = vi.fn(async () => "live-web-1");
    (backend as Backend).liveWeb = fakeLiveWeb({
      open,
      visible,
      answer,
      onState: async (fn) => ((say = fn), () => {}),
      onAsk: async (fn) => ((ask = fn), () => {}),
      onSaved: async (fn) => ((saved = fn), () => {}),
      ...parts,
    });
    const target = document.createElement("div");
    document.body.appendChild(target);
    const comp = mount(WebsiteView, { target, props: { app, path, focused: true, active: true } });
    cleanups.push(() => unmount(comp));
    await vi.waitFor(() => expect(visible).toHaveBeenLastCalledWith("live-web-1", true));
    const state = (s: Partial<LiveWebState>) => {
      say({ id: "live-web-1", url: "https://example.com/", title: null, canBack: false, canForward: false, loading: null, error: null, ...s });
      flushSync();
    };
    const button = (label: string) => target.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;
    const stage = () => target.querySelector(".stage")!.textContent;
    const address = () => target.querySelector<HTMLInputElement>(".url-bar")!.value;
    return { app, visible, answer, state, ask: (a: LiveWebAsk) => ask(a), saved: (s: LiveWebSaved) => saved(s), button, stage, address };
  }

  it("says why a page couldn't be clipped, and lets it be tried again", async () => {
    const clip = vi.fn(async () => {
      throw new BackendError({ kind: "io", message: "The page hasn't loaded" });
    });
    const { app, state, button } = await site({ clip });
    state({ loading: true });
    const notify = vi.spyOn(app, "notify");
    button("Clip page to note").click();
    await vi.waitFor(() => expect(notify).toHaveBeenLastCalledWith("Couldn't clip page: The page hasn't loaded"));
    await vi.waitFor(() => expect(button("Clip page to note").disabled).toBe(false));
  });

  it("says why a page couldn't be loaded; Reload tries it again and Back returns to the one before", async () => {
    const navigate = vi.fn(async () => {});
    const go = vi.fn();
    const { visible, state, button, stage, address } = await site({ navigate, go });
    state({ loading: true });
    state({ loading: false });
    const failure = { url: "https://nope.invalid/", loading: false, error: "A server with the specified hostname could not be found." };
    state(failure);
    expect(stage()).toContain("could not be found");
    expect(address()).toBe("https://nope.invalid/");
    await vi.waitFor(() => expect(visible).toHaveBeenLastCalledWith("live-web-1", false));

    button("Reload").click();
    flushSync();
    expect(navigate).toHaveBeenCalledWith("live-web-1", "https://nope.invalid/");
    expect(stage()).toContain("Loading");
    state(failure);
    expect(stage()).toContain("could not be found");

    button("Go back").click();
    flushSync();
    expect(go).not.toHaveBeenCalled();
    expect(address()).toBe("https://example.com/");
    await vi.waitFor(() => expect(visible).toHaveBeenLastCalledWith("live-web-1", true));

    state(failure);
    state({ url: "https://nope.invalid/", loading: true });
    await vi.waitFor(() => expect(visible).toHaveBeenLastCalledWith("live-web-1", true));
    expect(stage()).not.toContain("could not be found");
  });

  it("asks what a page asks, and refuses one that keeps asking", async () => {
    const { app, answer, ask } = await site();
    const question = { id: "live-web-1", url: "https://example.com/", text: "Delete it?", choice: true };
    ask({ ...question, id: "live-web-2", question: 9 });
    expect(app.ui.confirm).toBeNull();
    ask({ ...question, question: 1 });
    expect(await answerConfirm(app, true)).toContain("Delete it?");
    await vi.waitFor(() => expect(answer).toHaveBeenLastCalledWith(1, true));
    for (const n of [2, 3]) {
      ask({ ...question, question: n });
      await answerConfirm(app, true);
      await vi.waitFor(() => expect(answer).toHaveBeenLastCalledWith(n, true));
    }
    ask({ ...question, question: 4 });
    await vi.waitFor(() => expect(answer).toHaveBeenLastCalledWith(4, false));
    expect(app.ui.confirm).toBeNull();
    expect(answer).toHaveBeenCalledTimes(4);
  });

  it("searches Google for words typed in the address bar", async () => {
    const navigate = vi.fn(async () => {});
    await site({ navigate });
    const bar = document.querySelector<HTMLInputElement>(".url-bar")!;
    bar.focus();
    bar.value = "rust ownership";
    bar.dispatchEvent(new Event("input", { bubbles: true }));
    bar.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    expect(navigate).toHaveBeenCalledWith("live-web-1", "https://www.google.com/search?q=rust%20ownership");
  });

  it("says when a page's download is in Downloads", async () => {
    const { app, saved } = await site();
    const notify = vi.spyOn(app, "notify");
    saved({ id: "live-web-2", name: "b.zip", ok: true });
    expect(notify).not.toHaveBeenCalled();
    saved({ id: "live-web-1", name: "a.zip", ok: true });
    expect(notify).toHaveBeenLastCalledWith("Saved a.zip to Downloads");
    saved({ id: "live-web-1", name: "a.zip", ok: false });
    expect(notify).toHaveBeenLastCalledWith("Couldn't download a.zip");
  });

  it("asks for a ready webview while a site's address is being typed", async () => {
    const { app, backend } = await started({ "a.md": "" });
    const warm = vi.fn();
    (backend as Backend).liveWeb = fakeLiveWeb({ warm });
    const show = (component: typeof WebsiteView | typeof WebsiteUrlDialog, props: object) => {
      const target = document.createElement("div");
      document.body.appendChild(target);
      const comp = mount(component as typeof WebsiteView, { target, props: props as never });
      cleanups.push(() => unmount(comp));
      flushSync();
    };
    show(WebsiteUrlDialog, { app });
    expect(warm).toHaveBeenCalledTimes(1);
    show(WebsiteView, { app, path: app.openWeb(), focused: true, active: true });
    expect(warm).toHaveBeenCalledTimes(2);
    show(WebsiteView, { app, path: app.openWeb("https://example.com"), focused: true, active: true });
    expect(warm).toHaveBeenCalledTimes(2);
  });

  it("coalesces rapid updateWebTab writes and flushes on flushWorkspace", async () => {
    const { app } = await started({ "a.md": "" });
    const storage = app.storage;
    const setSpy = vi.spyOn(storage, "setItem");
    const tab = app.openWeb("https://example.com");
    setSpy.mockClear();

    for (let i = 0; i < 50; i++) {
      app.updateWebTab(tab, { title: `Title ${i}`, url: `https://example.com/${i}` });
    }
    expect(setSpy).not.toHaveBeenCalled();

    app.flushWorkspace();
    expect(setSpy).toHaveBeenCalledTimes(1);
    const saved = JSON.parse(setSpy.mock.calls[0][1]) as Record<string, { url: string; title: string }>;
    expect(saved[tab]).toEqual({ url: "https://example.com/49", title: "Title 49" });
  });
});
