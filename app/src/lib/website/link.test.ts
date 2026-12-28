import { flushSync, mount, unmount } from "svelte";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Backend, LiveWebState } from "../ipc/backend";
import { fakeLiveWeb, openApp } from "../test-utils";
import { addressOrSearch, connectAhead, linkFileText, linkFileUrl, webUrl } from "./link";
import WebsiteUrlDialog from "./WebsiteUrlDialog.svelte";
import WebsiteView from "./WebsiteView.svelte";

const VIDEO = "https://nas.example.ts.net:42476/watch/video/abc";

const cleanups: (() => void)[] = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()?.();
  document.body.innerHTML = "";
});

it("a local address typed without a scheme goes over http, any other over https", () => {
  for (const at of ["localhost:3000/a", "127.0.0.1", "192.168.1.5:8080", "[::1]:80/", "nas.local/x"]) expect(webUrl(at)).toMatch(/^http:/);
  for (const at of ["example.com", "localhost.example.com", "nas.example.ts.net:42476", "10.example.com"]) expect(webUrl(at)).toMatch(/^https:/);
});

it("what's typed in the address bar opens if it's an address, and is searched for if not", () => {
  for (const [typed, url] of [
    ["example.com/a?b=c", "https://example.com/a?b=c"],
    [" doc.rust-lang.org ", "https://doc.rust-lang.org/"],
    ["https://nas/", "https://nas/"],
    ["https://example.com/a b", "https://example.com/a%20b"],
    ["localhost:3000", "http://localhost:3000/"],
    ["192.168.1.5", "http://192.168.1.5/"],
    ["nas:8080", "https://nas:8080/"],
  ]) expect(addressOrSearch(typed)).toBe(url);
  expect(addressOrSearch("http://")).toBeNull();
  for (const typed of ["rust", "rust ownership", "example.com review", "3.14", "C++ & C#", "what's 50% of 8?", "me@example.com", "javascript:alert(1)", "héllo"]) {
    const url = new URL(addressOrSearch(typed)!);
    expect(url.origin + url.pathname).toBe("https://www.google.com/search");
    expect(url.searchParams.get("q")).toBe(typed);
  }
});

it("connects to Google while a search is typed, not an address, and not again at every key", () => {
  vi.useFakeTimers({ toFake: ["performance"] });
  cleanups.push(() => vi.useRealTimers());
  const connect = vi.fn();
  const web = fakeLiveWeb({ connect });
  vi.advanceTimersByTime(60_000);
  for (const typed of ["", " ", "example.com", "http://"]) connectAhead(web, typed);
  expect(connect).not.toHaveBeenCalled();
  for (const typed of ["rust", "rust o", "rust own"]) connectAhead(web, typed);
  expect(connect.mock.calls).toEqual([["https://www.google.com/search?q="]]);
  vi.advanceTimersByTime(30_000);
  connectAhead(web, "rust ownership");
  expect(connect).toHaveBeenCalledTimes(2);
});

function show(component: typeof WebsiteView | typeof WebsiteUrlDialog, props: object): HTMLElement {
  const target = document.createElement("div");
  document.body.appendChild(target);
  const comp = mount(component as typeof WebsiteView, { target, props: props as never });
  cleanups.push(() => unmount(comp));
  flushSync();
  return target;
}

describe("website link files", () => {
  it("keep an address and give it back", () => {
    for (const url of [VIDEO, "https://example.com/a?b=c=d&e=f#g", "http://localhost:3000/"]) {
      expect(linkFileUrl(linkFileText(url))).toBe(url);
    }
  });

  it("read shortcuts other apps wrote, and only web addresses", () => {
    expect(linkFileUrl("\ufeff[InternetShortcut]\r\nIDList=\r\nURL=https://example.com/\r\nIconIndex=0\r\n")).toBe("https://example.com/");
    expect(linkFileUrl("[InternetShortcut]\nurl = http://example.com/x")).toBe("http://example.com/x");
    expect(linkFileUrl("[InternetShortcut]\nBASEURL=https://example.com/")).toBeNull();
    expect(linkFileUrl("[InternetShortcut]\nURL=file:///etc/passwd")).toBeNull();
    expect(linkFileUrl("[InternetShortcut]\nURL=")).toBeNull();
    expect(linkFileUrl("")).toBeNull();
  });

  it("take an address as it's typed", () => {
    expect(webUrl(" example.com/demo ")).toBe("https://example.com/demo");
    expect(webUrl("not a link")).toBeNull();
    expect(webUrl("")).toBeNull();
  });

  it("are made in the folder asked for, numbered if the name is taken, and named in the tree", async () => {
    const { app, backend } = await openApp({ "Study/Notes.md": "" });
    expect(await app.newWebLink("Study", VIDEO)).toBe("Study/nas.example.ts.net.url");
    expect(app.ui.nameNew).toBe("Study/nas.example.ts.net.url");
    expect(linkFileUrl((await backend.readNote("Study/nas.example.ts.net.url")).text)).toBe(VIDEO);
    expect(await app.newWebLink("Study", VIDEO)).toBe("Study/nas.example.ts.net 1.url");
    // A name the file tree wouldn't take (an IPv6 address) isn't suggested.
    expect(await app.newWebLink("", "http://[::1]:3000/")).toBe("Website.url");
    await expect(app.newWebLink("", "not a link")).rejects.toThrow("Invalid URL");
  });

  it("New website saves where it was asked for, and keeps what isn't an address to fix", async () => {
    const { app } = await openApp({ "Study/Notes.md": "" });
    const make = vi.spyOn(app, "newWebLink");
    app.chooseWebLink("Study");
    const input = show(WebsiteUrlDialog, { app, saveIn: "Study" }).querySelector("input")!;
    const enter = (text: string) => {
      input.value = text;
      input.dispatchEvent(new Event("input", { bubbles: true }));
      flushSync();
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    };
    enter("not a link");
    expect(make).not.toHaveBeenCalled();
    expect(app.ui.overlay).toEqual({ kind: "new-web-link", folder: "Study" });
    enter(VIDEO);
    expect(make).toHaveBeenCalledWith("Study", VIDEO);
    expect(app.ui.overlay).toBeNull();
  });

  it("open at their address, and browsing on leaves the file and its name alone", async () => {
    const path = "Study/Lecture 1.url";
    const { app, backend } = await openApp({ [path]: linkFileText(VIDEO) });
    const b: Backend = backend;
    let listener: ((s: LiveWebState) => void) | null = null;
    const open = vi.fn(async () => "live-1");
    const navigate = vi.fn(async () => {});
    b.liveWeb = fakeLiveWeb({
      open,
      navigate,
      onState: async (fn) => {
        listener = fn;
        return () => {};
      },
    });
    const target = show(WebsiteView, { app, path, focused: true, active: true });
    await vi.waitFor(() => expect(open).toHaveBeenCalledWith(VIDEO, expect.any(Object), true, { path, zoom: app.zoom }));
    await Promise.resolve();
    listener!({ id: "live-1", url: "https://example.com/next", title: "Next", canBack: true, canForward: false, loading: false, error: null });
    flushSync();
    expect(target.querySelector<HTMLInputElement>(".url-bar")!.value).toBe("https://example.com/next");
    expect(linkFileUrl((await backend.readNote(path)).text)).toBe(VIDEO);
    expect(app.webTabTitle(path)).toBe("Lecture 1");
    target.querySelector<HTMLButtonElement>('[aria-label="Home"]')!.click();
    expect(navigate).toHaveBeenCalledWith("live-1", VIDEO);
  });

  it("say so when there's no address in the file", async () => {
    const { app } = await openApp({ "Empty.url": "" });
    const target = show(WebsiteView, { app, path: "Empty.url", focused: true, active: true });
    await vi.waitFor(() => expect(target.querySelector(".stage")!.textContent).toContain("has no web address"));
  });
});
