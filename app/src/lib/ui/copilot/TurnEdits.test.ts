import { flushSync, mount, unmount } from "svelte";
import { expect, test, vi } from "vitest";
import type { Orchid } from "../../app.svelte";
import type { Copilot } from "../../state/copilot.svelte";
import TurnEdits from "./TurnEdits.svelte";

test("large turn reviews only fetch the selected file and release it on collapse", async () => {
  const target = document.createElement("div");
  const paths = Array.from({ length: 320 }, (_, i) => `folder/${i}.md`);
  const turnDiff = vi.fn(async (_id: number, path: string) => [{ path, before: "old", after: "new" }]);
  const view = mount(TurnEdits, { target, props: {
    app: { icons: { get: vi.fn(), color: vi.fn() }, vault: { kind: () => "note", name: (path: string) => path } } as unknown as Orchid,
    copilot: { turnDiff } as unknown as Copilot,
    userId: 42, count: paths.length, paths,
  } });
  try {
    flushSync();
    const toggle = target.querySelector<HTMLButtonElement>(".show")!;
    flushSync(() => toggle.click());
    expect(turnDiff).not.toHaveBeenCalled();
    const buttons = target.querySelectorAll<HTMLButtonElement>(".file");
    expect(buttons).toHaveLength(paths.length);
    flushSync(() => buttons[308].click());
    await vi.waitFor(() => expect(target.querySelector(".change")?.textContent).toContain("new"));
    expect(turnDiff.mock.calls).toEqual([[42, paths[308]]]);
    flushSync(() => toggle.click());
    expect(target.querySelector(".change")).toBeNull();
    flushSync(() => toggle.click());
    expect(turnDiff).toHaveBeenCalledTimes(1);
  } finally {
    await unmount(view);
  }
}, 30000);
