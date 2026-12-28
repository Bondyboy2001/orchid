import { history, undo } from "@codemirror/commands";
import { markdown } from "@codemirror/lang-markdown";
import { EditorView } from "@codemirror/view";
import { expect, test, vi } from "vitest";
import { asterPaste, type SaveFigures } from "./asterPaste";
import { stubLayout } from "./testing";

const key = "3a1128cc05e9179b4eef04f1947a05b6/9da05762f4cf9c4c/fig1.png";
const url = "http://localhost:7070/api/figures/" + key;
const image = "![Cover](" + url + ")";

function paste(text: string, save: SaveFigures) {
  stubLayout();
  const notify = vi.fn();
  const view = new EditorView({ parent: document.body, extensions: [markdown(), history(), asterPaste(() => "Books/A (1).md", save, notify)] });
  const event = new Event("paste", { bubbles: true, cancelable: true });
  Object.defineProperty(event, "clipboardData", { value: { getData: () => text } });
  view.contentDOM.dispatchEvent(event);
  expect(event.defaultPrevented).toBe(true);
  return { view, notify };
}

test("localises repeated figures once, preserving prose, code and unrelated links in a single undo", async () => {
  const save = vi.fn(async () => ({ [key]: ".attachments/Books/A (1) 2.png" }));
  const rest = "\n\n`" + image + "`\n\n[Source](" + url + ")\n\n![](https://example.org/a.png)";
  const { view, notify } = paste(image + "\n\nBody\n\n" + image + rest, save);
  const local = "![Cover](../.attachments/Books/A%20%281%29%202.png)";
  await vi.waitFor(() => expect(view.state.doc.toString()).toBe(local + "\n\nBody\n\n" + local + rest));
  expect(save).toHaveBeenCalledWith(".attachments/Books/A (1).png", [key]);
  expect(notify).not.toHaveBeenCalled();
  undo(view);
  expect(view.state.doc.toString()).toBe("");
  view.destroy();
});

test("pastes all 160 images even when one is unavailable", async () => {
  const images = Array.from({ length: 160 }, (_, i) => image.replace("fig1.", "fig" + (i+1) + "."));
  const { view, notify } = paste(images.join("\n\n"), async (_, keys) => Object.fromEntries(keys.slice(1).map((k,i) => [k, ".attachments/" + i + ".png"])));
  await vi.waitFor(() => expect(notify).toHaveBeenCalledOnce());
  expect(view.state.doc.toString().split("\n\n")[0]).toBe(image);
  expect(view.state.doc.toString().match(/\.attachments\//g)).toHaveLength(159);
  view.destroy();
});

test("typing while the vault writes keeps the paste at its original position", async () => {
  const { view } = paste(image, async () => ({ [key]: ".attachments/Cover.png" }));
  view.dispatch(view.state.replaceSelection("after"));
  await vi.waitFor(() => expect(view.state.doc.toString()).toBe("![Cover](../.attachments/Cover.png)after"));
  view.destroy();
});
