import { markdown } from "@codemirror/lang-markdown";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { GFM } from "@lezer/markdown";
import { beforeAll, expect, test, vi } from "vitest";
import { trackEditor } from "../editor/active";
import { obsidian } from "../editor/syntax";
import { parsed, stubLayout } from "../editor/testing";
import inputs from "../fixtures/format.md?raw";
import { canonicalLanguage } from "../notebook/notebook";
import { openApp } from "../test-utils";

beforeAll(stubLayout);

const blocks = [...inputs.matchAll(/^```(.+)\n([\s\S]*?)\n```$/gm)].flatMap(([, labels, code]) =>
  labels.split(" ").map((label) => ({ label, code })),
);

function note(index: number) {
  const sections = blocks.map(({ label, code }, i) => {
    const fence = ["```", "~~~", "````", "~~~~"][(i + index) % 4];
    return `${fence}${label}\ncase-${index}-${i}\n${code}\n${fence}`;
  });
  return ["---\ntags: [mixed]\n---", `Keep café 🌿 ${index}.`, ...sections, "~~~unknown\nuntouched\n~~~"].join("\n\n") + "\n";
}

test.each(["accepted", "declined"])("Format vault matches Format file with %s folder batches", async (mode) => {
  expect(new Set(blocks.map((b) => b.label)).size).toBe(40);
  const files = Object.fromEntries(Array.from({ length: 4 }, (_, i) => [`Mixed/Rows ${i}.${i % 2 ? "md" : "notebook"}`, note(i)]));
  const file = await openApp({ ...files });
  const vault = await openApp({ ...files });
  const render = (language: string, code: string) =>
    language === "unknown" ? null : code.replace(/^case-/, `formatted-${language}-`);
  for (const { backend } of [file, vault]) {
    vi.spyOn(backend, "formatCode").mockImplementation(async (_, language, code) => render(language, code));
  }
  const batch = vi.fn(async (_path: string, language: string, codes: string[]) =>
    mode === "declined" ? null : codes.map((code) => ({ Ok: render(language, code) })),
  );
  Object.assign(vault.backend, { formatFolderBatch: batch });
  await vault.app.runCommand("lint-vault");
  await vault.app.docs.flush();
  const batched = new Set(batch.mock.calls.map(([, language]) => language));
  expect(batched.has("typescript")).toBe(true);
  expect(batched.has("cpp")).toBe(true);

  const extensions = markdown({ extensions: [GFM, obsidian] });
  for (const [index, [path, doc]] of Object.entries(files).entries()) {
    file.app.open(path);
    const view = new EditorView({ state: parsed(EditorState.create({ doc, extensions })) });
    const untrack = trackEditor(view, () => path);
    try {
      await file.app.runCommand("lint-note");
      const result = view.state.doc.toString();
      const markers = blocks.map(({ label }, i) => `formatted-${canonicalLanguage(label)}-${index}-${i}`);
      expect(result.match(/^formatted-.+$/gm), path).toEqual(markers);
      expect(result).toContain("~~~unknown\nuntouched\n~~~");
      expect((await vault.backend.readNote(path)).text, path).toBe(result);
    } finally {
      untrack();
      view.destroy();
    }
  }
  expect(await vault.app.lintVault()).toBe(0);
});
