import { beforeEach, describe, expect, test } from "vitest";
import { Orchid } from "./app.svelte";
import { MockBackend } from "./ipc/mock";
import { OPEN_TASKS_QUERY } from "./openTasks";
import { memoryStorage } from "./test-utils";

const FILES = {
  "A.md": "The rose and the Rose.\n\n- [ ] water the rose\n- [x] buy it\n",
  "B.md": "A rose.\n\n- [ ] \n",
  "C.md": "No flowers.\n",
};

describe("replacing across the vault", () => {
  let backend: MockBackend;
  let app: Orchid;
  const text = async (path: string) => (await backend.readNote(path)).text;
  beforeEach(async () => {
    backend = new MockBackend(FILES);
    app = new Orchid(backend, { storage: memoryStorage() });
    await app.openVault("/v");
    app.search.replacing = true;
    app.search.replacement = "$1 tulip";
    await app.search.run("rose");
  });

  test("asks with the numbers, replaces literally, and undoes it", async () => {
    const done = app.replaceMatches();
    await expect.poll(() => app.ui.confirm?.title).toBe("Replace 4 matches in 2 notes?");
    app.answerConfirm(true);
    await done;
    expect(await text("A.md")).toBe("The $1 tulip and the $1 tulip.\n\n- [ ] water the $1 tulip\n- [x] buy it\n");
    expect(app.ui.notice).toMatchObject({ text: "Replaced 4 matches in 2 notes", action: { label: "Undo" } });
    // Changed since: left as it is now.
    await backend.writeNote("B.md", "Mine now.\n", (await backend.readNote("B.md")).hash);
    app.ui.notice!.action!.run();
    await expect.poll(() => app.ui.notice?.text).toBe("Put back 1 note; 1 changed since");
    expect([await text("A.md"), await text("B.md")]).toEqual([FILES["A.md"], "Mine now.\n"]);
  });

  test("nothing changes if the answer is no", async () => {
    const done = app.replaceMatches();
    await expect.poll(() => app.ui.confirm).not.toBeNull();
    app.answerConfirm(false);
    await done;
    expect(await text("A.md")).toBe(FILES["A.md"]);
  });

  test("one note only, with what was typed in it; a locked one never", async () => {
    app.open("A.md");
    const doc = app.docs.get("A.md");
    await doc.load();
    app.docs.edit("A.md", (t) => `${t}Another rose.\n`);
    await app.replaceMatches("A.md");
    expect(await text("A.md")).toContain("Another $1 tulip.");
    expect(doc.text()).toBe(await text("A.md"));
    expect(await text("B.md")).toBe(FILES["B.md"]);
    app.toggleLock("B.md");
    await app.replaceMatches("B.md");
    const all = app.replaceMatches();
    await all;
    expect(await text("B.md")).toBe(FILES["B.md"]);
    expect(app.ui.notice?.text).toBe("Every match is in a locked note");
  });
});

test("the open tasks counted are the ones listed", async () => {
  const backend = new MockBackend(FILES);
  const app = new Orchid(backend, { storage: memoryStorage() });
  await app.openVault("/v");
  expect(await backend.openTasks()).toBe(1);
  app.showOpenTasks();
  await expect.poll(() => app.search.hits.map((h) => h.path)).toEqual(["A.md"]);
  expect(app.search.query).toBe(OPEN_TASKS_QUERY);
});
