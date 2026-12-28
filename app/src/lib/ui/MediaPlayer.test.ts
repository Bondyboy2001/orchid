import { flushSync, mount, unmount } from "svelte";
import { afterEach, describe, expect, test, vi } from "vitest";

// The player watches visibility with one shared IntersectionObserver, made as
// the module loads: stand one in first, which the test drives by hand.
let report: (entries: { target: Element; isIntersecting: boolean }[]) => void = () => {};
vi.stubGlobal(
  "IntersectionObserver",
  class {
    constructor(callback: typeof report) {
      report = callback;
    }
    observe() {}
    unobserve() {}
  },
);
// Full screen as WebKit has it: the element asked fills the screen.
let fullElement: Element | null = null;
Object.defineProperty(document, "fullscreenEnabled", { configurable: true, value: true });
Object.defineProperty(document, "fullscreenElement", { configurable: true, get: () => fullElement });
HTMLElement.prototype.requestFullscreen = async function (this: HTMLElement) {
  fullElement = this;
  this.dispatchEvent(new Event("fullscreenchange", { bubbles: true }));
};
const { default: MediaPlayer } = await import("./MediaPlayer.svelte");

// jsdom has no media playback: play and pause just flip `paused`.
Object.defineProperty(HTMLMediaElement.prototype, "paused", { configurable: true, writable: true, value: true });
HTMLMediaElement.prototype.play = function (this: HTMLMediaElement) {
  Object.defineProperty(this, "paused", { configurable: true, value: false });
  return Promise.resolve();
};
HTMLMediaElement.prototype.pause = function (this: HTMLMediaElement) {
  Object.defineProperty(this, "paused", { configurable: true, value: true });
};

let player: ReturnType<typeof mount> | null = null;
afterEach(() => {
  fullElement = null;
  if (player) void unmount(player);
  player = null;
  document.body.replaceChildren();
});

function open() {
  player = mount(MediaPlayer, { target: document.body, props: { src: "a.mp4", alt: "Scene" } });
  flushSync();
  const video = document.querySelector("video")!;
  const seen = (isIntersecting: boolean) => report([{ target: video, isIntersecting }]);
  return { video, seen };
}

describe("a scene's player", () => {
  test("pauses while it can't be seen and plays on when it can", () => {
    const { video, seen } = open();
    seen(true);
    expect(video.paused).toBe(false);
    seen(false);
    expect(video.paused).toBe(true);
    seen(true);
    expect(video.paused).toBe(false);
  });

  test("paused by hand, it stays paused when it comes back into view", () => {
    const { video, seen } = open();
    seen(true);
    video.click();
    expect(video.paused).toBe(true);
    seen(false);
    seen(true);
    expect(video.paused).toBe(true);
    video.click();
    expect(video.paused).toBe(false);
  });

  test("until its first frame it is a frame with a spinner, not an empty video", () => {
    const { video } = open();
    const box = document.querySelector(".player")!;
    expect(box.classList.contains("loading")).toBe(true);
    expect(box.querySelector(".spinner")).not.toBeNull();
    video.dispatchEvent(new Event("loadeddata"));
    flushSync();
    expect(box.classList.contains("loading")).toBe(false);
    expect(box.querySelector(".spinner")).toBeNull();
  });

  test("a video that can't load is a plain frame: no spinner, no controls", () => {
    const { video } = open();
    const box = document.querySelector(".player")!;
    video.dispatchEvent(new Event("error"));
    flushSync();
    expect(box.classList.contains("loading")).toBe(true);
    expect(box.querySelector(".spinner")).toBeNull();
  });

  test("a play that is refused is let go", async () => {
    const refused = vi.fn();
    window.addEventListener("unhandledrejection", refused);
    const play = HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play = () => Promise.reject(new DOMException("no", "NotSupportedError"));
    try {
      const { video, seen } = open();
      seen(true);
      video.click();
      await new Promise((r) => setTimeout(r));
      expect(refused).not.toHaveBeenCalled();
    } finally {
      HTMLMediaElement.prototype.play = play;
      window.removeEventListener("unhandledrejection", refused);
    }
  });

  test("its position reads as time, not seconds", () => {
    const { video } = open();
    Object.defineProperty(video, "duration", { configurable: true, value: 70 });
    video.dispatchEvent(new Event("durationchange"));
    Object.defineProperty(video, "currentTime", { configurable: true, writable: true, value: 3.4 });
    video.dispatchEvent(new Event("timeupdate"));
    flushSync();
    expect(document.querySelector('input[type="range"]')?.getAttribute("aria-valuetext")).toBe("0:03 of 1:10");
  });

  test("only a video with sound has a mute button", () => {
    const { video } = open();
    video.dispatchEvent(new Event("loadeddata"));
    flushSync();
    expect(document.querySelector('[aria-label="Unmute"]')).toBeNull();
    Object.defineProperty(video, "audioTracks", { configurable: true, value: { length: 1 } });
    video.dispatchEvent(new Event("loadedmetadata"));
    flushSync();
    const mute = document.querySelector<HTMLButtonElement>('[aria-label="Unmute"]')!;
    expect(video.muted).toBe(true);
    mute.click();
    flushSync();
    expect(video.muted).toBe(false);
    expect(document.querySelector('[aria-label="Mute"]')).not.toBeNull();
  });

  test("in full screen it takes the keys: Space plays or pauses, the arrows skip, and the note behind hears none", async () => {
    const { video, seen } = open();
    seen(true);
    Object.defineProperty(video, "duration", { configurable: true, value: 20 });
    video.dispatchEvent(new Event("durationchange"));
    video.dispatchEvent(new Event("loadeddata"));
    flushSync();
    const box = document.querySelector<HTMLElement>(".player")!;
    const behind = vi.fn();
    document.body.addEventListener("keydown", behind);
    document.querySelector<HTMLButtonElement>('[aria-label="Full screen"]')!.click();
    await new Promise((r) => setTimeout(r));
    flushSync();
    expect(document.activeElement).toBe(box);
    const key = (key: string) => box.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
    expect(key(" ")).toBe(false);
    expect(video.paused).toBe(true);
    key(" ");
    expect(video.paused).toBe(false);
    key("ArrowRight");
    expect(video.currentTime).toBe(5);
    key("ArrowLeft");
    expect(video.currentTime).toBe(0);
    expect(behind).not.toHaveBeenCalled();
    document.body.removeEventListener("keydown", behind);
  });
});
