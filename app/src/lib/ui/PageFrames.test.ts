import { flushSync, mount, unmount } from "svelte";
import { expect, it, vi } from "vitest";
import { openApp } from "../test-utils";
import PageFrames from "./PageFrames.svelte";

it("draws a page again behind the one shown, once however often it's asked meanwhile", async () => {
  const { app } = await openApp({ "Web/page.html": "<p>Hi" });
  const onerror = vi.fn();
  const frames = mount(PageFrames, { target: document.body, props: { app, path: "Web/page.html", title: "Page", version: 1, keepsPlace: true, onerror } });
  flushSync();
  const names = () => [...document.querySelectorAll("iframe")].map((f) => f.classList[0]);
  const load = (i: number) => {
    document.querySelectorAll("iframe")[i].dispatchEvent(new Event("load"));
    flushSync();
  };
  const say = (data: unknown) => window.dispatchEvent(new MessageEvent("message", { data, source: document.querySelector<HTMLIFrameElement>("iframe.page")!.contentWindow }));
  try {
    expect(names()).toEqual(["page"]);
    load(0);
    say({ orchidError: "x is not defined" });
    expect(onerror).toHaveBeenCalledWith("x is not defined");
    expect(app.pageErrors.errors("Web/page.html")).toEqual(["x is not defined"]);
    say({ orchidPlace: [0, 300] });

    app.changedFiles = { paths: ["Elsewhere/style.css"], seq: app.changedFiles.seq + 1 };
    flushSync();
    expect(names()).toEqual(["page"]);
    app.changedFiles = { paths: ["Web/style.css"], seq: app.changedFiles.seq + 1 };
    flushSync();
    expect(names()).toEqual(["page", "next"]);
    expect(document.querySelector<HTMLIFrameElement>("iframe.next")!.name).toBe("orchid-place:0,300");
    expect(app.pageErrors.errors("Web/page.html")).toEqual([]);
    frames.draw();
    frames.draw();
    flushSync();
    expect(names()).toEqual(["page", "next"]);
    load(1);
    expect(names()).toEqual(["page", "next"]);
    load(1);
    expect(names()).toEqual(["page"]);
  } finally {
    await unmount(frames);
  }
});
