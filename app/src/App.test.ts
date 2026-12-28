import { mount, unmount } from "svelte";
import { expect, test, vi } from "vitest";
import App from "./App.svelte";
import { Orchid } from "./lib/app.svelte";
import { MockBackend } from "./lib/ipc/mock";
import type { Pane } from "./lib/state/workspace.svelte";

const mounts = vi.hoisted(() => [] as string[][]);
vi.mock("./lib/ui/Pane.svelte", () => ({
  default: (_anchor: unknown, { pane }: { pane: Pane }) => {
    mounts.push(pane.tabs.map((tab) => tab.path));
  },
}));
vi.mock("./lib/editor/loader", async (importOriginal) => ({
  ...await importOriginal<typeof import("./lib/editor/loader")>(),
  loadEditor: async () => ({}),
}));

test("cold launch mounts the restored pane once without an empty pane first", async () => {
  vi.stubGlobal("ResizeObserver", class {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
  const backend = new MockBackend({ "Home.md": "Home" });
  const first = new Orchid(backend);
  await first.openVault("/mock/V");
  first.open("Home.md");
  first.saveWorkspace();
  await backend.relaunch();

  const view = mount(App, { target: document.body, props: { backend } });
  try {
    await vi.waitFor(() => expect(mounts).toContainEqual(["Home.md"]));
    expect(mounts).toEqual([["Home.md"]]);
  } finally {
    await unmount(view);
    vi.unstubAllGlobals();
    localStorage.clear();
  }
});
