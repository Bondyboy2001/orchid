import { expect, test, vi } from "vitest";
import { adoptScenes, releaseScenes, renderScenes, sceneFails, sceneRendered, scenesRunning } from "./render";

test("a block renders once, shows its videos, and every later drawing shows them at once", async () => {
  const render = vi.fn(async () => [{ src: "asset://a.mp4", mime: "video/mp4" }, { src: "asset://b.png", mime: "image/png" }]);
  const [first, second] = [document.createElement("div"), document.createElement("div")];
  renderScenes("a.md", "class A(Scene): pass", render, first, () => {});
  renderScenes("a.md", "class A(Scene): pass", render, second, () => {});
  expect(first.querySelector(".spinner")).not.toBeNull();
  await vi.waitFor(() => expect(first.querySelector("video")).not.toBeNull());
  const video = first.querySelector("video")!;
  expect([video.getAttribute("src"), video.muted, video.loop, video.autoplay]).toEqual(["asset://a.mp4", true, true, true]);
  expect(first.querySelector("img")?.getAttribute("src")).toBe("asset://b.png");
  expect(first.classList.contains("cm-scene-rendering")).toBe(false);
  await vi.waitFor(() => expect(second.querySelector("video")).not.toBeNull());
  const third = document.createElement("div");
  renderScenes("a.md", "class A(Scene): pass", render, third, () => {});
  expect(third.querySelector("video")).not.toBeNull();
  expect(render).toHaveBeenCalledTimes(1);
  // The same code in another note's folder renders again.
  renderScenes("b/a.md", "class A(Scene): pass", render, document.createElement("div"), () => {});
  expect(render).toHaveBeenCalledTimes(2);
});

test("a block that fails calls failed, and is known to fail from then on", async () => {
  const failed = vi.fn();
  renderScenes("a.md", "nope", () => Promise.reject(new Error("NameError")), document.createElement("div"), failed);
  expect(sceneFails("a.md", "nope")).toBe(false);
  await vi.waitFor(() => expect(failed).toHaveBeenCalledTimes(1));
  expect(sceneFails("a.md", "nope")).toBe(true);
  const again = vi.fn();
  renderScenes("a.md", "nope", () => Promise.reject(new Error("unused")), document.createElement("div"), again);
  expect(again).toHaveBeenCalledTimes(1);
});

test("a drawing redrawn for other code before its render ends keeps the other code's scenes", async () => {
  let finish!: (s: { src: string; mime: string }[]) => void;
  const slow = () => new Promise<{ src: string; mime: string }[]>((r) => (finish = r));
  const target = document.createElement("div");
  renderScenes("a.md", "slow", slow, target, () => {});
  renderScenes("a.md", "fast", async () => [{ src: "asset://fast.mp4", mime: "video/mp4" }], target, () => {});
  await vi.waitFor(() => expect(target.querySelector("video")?.getAttribute("src")).toBe("asset://fast.mp4"));
  finish([{ src: "asset://slow.mp4", mime: "video/mp4" }]);
  await new Promise((r) => setTimeout(r));
  expect(target.querySelector("video")?.getAttribute("src")).toBe("asset://fast.mp4");
});

test("a drawing whose widget went before its render ended shows nothing", async () => {
  let finish!: (s: { src: string; mime: string }[]) => void;
  const target = document.createElement("div");
  const [failed, drawn] = [vi.fn(), vi.fn()];
  renderScenes("a.md", "gone", () => new Promise((r) => (finish = r)), target, failed, drawn);
  releaseScenes(target);
  finish([{ src: "asset://gone.mp4", mime: "video/mp4" }]);
  await new Promise((r) => setTimeout(r));
  expect(target.querySelector("video")).toBeNull();
  expect([failed.mock.calls.length, drawn.mock.calls.length]).toEqual([0, 0]);
  expect(sceneRendered("a.md", "gone")).toBe(true);
});

test("a render that ends calls drawn; one shown at once doesn't", async () => {
  const drawn = vi.fn();
  renderScenes("a.md", "later", async () => [{ src: "asset://later.mp4", mime: "video/mp4" }], document.createElement("div"), () => {}, drawn);
  await vi.waitFor(() => expect(drawn).toHaveBeenCalledTimes(1));
  renderScenes("a.md", "later", async () => [], document.createElement("div"), () => {}, drawn);
  expect(drawn).toHaveBeenCalledTimes(1);
});

test("a run's videos replace a failed render, but not a rendered one", async () => {
  renderScenes("a.md", "flaky", () => Promise.reject(new Error("missing image")), document.createElement("div"), () => {});
  await vi.waitFor(() => expect(sceneFails("a.md", "flaky")).toBe(true));
  expect(adoptScenes("a.md", "flaky", [])).toBe(false);
  expect(adoptScenes("a.md", "flaky", [{ src: "asset://run.mp4", mime: "video/mp4" }])).toBe(true);
  expect(sceneFails("a.md", "flaky")).toBe(false);
  const render = vi.fn(async () => []);
  const target = document.createElement("div");
  renderScenes("a.md", "flaky", render, target, () => {});
  expect(render).not.toHaveBeenCalled();
  expect(target.querySelector("video")?.getAttribute("src")).toBe("asset://run.mp4");
  expect(adoptScenes("a.md", "flaky", [{ src: "asset://again.mp4", mime: "video/mp4" }])).toBe(false);
});

test("a drawing of a scene still running shows the run's videos, without rendering it too", async () => {
  const render = vi.fn(async () => [{ src: "asset://render.mp4", mime: "video/mp4" }]);
  scenesRunning("run.md", ["class R(Scene): pass"]);
  const target = document.createElement("div");
  const drawn = vi.fn();
  renderScenes("run.md", "class R(Scene): pass", render, target, () => {}, drawn);
  expect(target.querySelector(".spinner")).not.toBeNull();
  expect(adoptScenes("run.md", "class R(Scene): pass", [{ src: "asset://run.mp4", mime: "video/mp4" }])).toBe(true);
  await vi.waitFor(() => expect(drawn).toHaveBeenCalledTimes(1));
  expect(target.querySelector("video")?.getAttribute("src")).toBe("asset://run.mp4");
  expect(render).not.toHaveBeenCalled();
  // Another view adopting the same run redraws too; another run's videos don't replace them.
  expect(adoptScenes("run.md", "class R(Scene): pass", [{ src: "asset://run.mp4", mime: "video/mp4" }])).toBe(true);
  expect(adoptScenes("run.md", "class R(Scene): pass", [{ src: "asset://later.mp4", mime: "video/mp4" }])).toBe(false);
});

test("a drawing waiting on a run that stops renders the scene itself", async () => {
  const render = vi.fn(async () => [{ src: "asset://own.mp4", mime: "video/mp4" }]);
  scenesRunning("stop.md", ["class S(Scene): pass"]);
  const target = document.createElement("div");
  renderScenes("stop.md", "class S(Scene): pass", render, target, () => {});
  scenesRunning("stop.md", []);
  await vi.waitFor(() => expect(target.querySelector("video")?.getAttribute("src")).toBe("asset://own.mp4"));
  expect(render).toHaveBeenCalledTimes(1);
});
