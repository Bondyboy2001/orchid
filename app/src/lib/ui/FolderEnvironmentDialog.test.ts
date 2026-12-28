import { mount, tick, unmount } from "svelte";
import { expect, test, vi } from "vitest";
import type { Orchid } from "../app.svelte";
import FolderEnvironmentDialog from "./FolderEnvironmentDialog.svelte";

test("a chapter edits the course environment and keeps language drafts separate", async () => {
  const folder = "Courses/Stats";
  const backend = {
    folderEnvSettings: vi.fn(async (_folder: string, lang: string) =>
      lang === "r"
        ? { version: "", packages: "ggplot2", detected: ["ggplot2"], configured: true }
        : { version: "3.13", packages: "", detected: [], configured: false }),
    setupFolderEnv: vi.fn(),
  };
  const app = {
    backend,
    workspace: { activePath: folder + "/Week 1/Graphs.notebook" },
    docs: { openText: () => "---\nlanguage: R\n---\n" },
    closeOverlay: vi.fn(),
    notify: vi.fn(),
  } as unknown as Orchid;
  const target = document.createElement("div");
  const view = mount(FolderEnvironmentDialog, { target, props: { app, folder } });
  try {
    await tick();
    await tick();
    const language = (name: string) =>
      [...target.querySelectorAll<HTMLButtonElement>('[role="radio"]')].find((button) => button.textContent?.trim() === name)!;
    expect(language("R").getAttribute("aria-checked")).toBe("true");
    expect(target.textContent).toContain("this course");
    expect(target.textContent).toContain("1 dependency");
    expect(target.querySelector("textarea")).toBeNull();

    const customize = target.querySelector<HTMLButtonElement>(".customize-toggle")!;
    customize.click();
    await tick();

    const packages = target.querySelector("textarea")!;
    packages.value += "\ndplyr";
    packages.dispatchEvent(new Event("input", { bubbles: true }));
    await tick();
    for (const lang of ["Python", "R"]) {
      language(lang).click();
      await tick();
      await vi.waitFor(() => expect(target.querySelector("textarea")?.value).toBe(lang === "R" ? "ggplot2\ndplyr" : ""));
    }
    expect(backend.folderEnvSettings).toHaveBeenCalledTimes(2);
    expect(target.querySelector("button[type=submit]")!.textContent).toContain("Update");
    target.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await tick();
    expect(backend.setupFolderEnv).toHaveBeenCalledWith(folder, "r", "", "ggplot2\ndplyr");
  } finally {
    await unmount(view);
  }
});
