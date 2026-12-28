import { afterEach, beforeAll, expect, test, vi } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView, runScopeHandlers } from "@codemirror/view";
import { MockBackend } from "../ipc/mock";
import { Notebooks } from "../state/notebooks.svelte";
import { codeBlocks } from "./codeBlocks";
import { editorExtensions, loadNotebookBundle } from "./setup";
import { parsed, stubLayout } from "./testing";

stubLayout();
const views: EditorView[] = [];
afterEach(() => views.splice(0).forEach((v) => v.destroy()));
beforeAll(() => loadNotebookBundle().then(() => {}));

const mac = /Mac/.test(navigator.platform);

async function notebook(doc: string) {
  const backend = new MockBackend({ "a.notebook": doc });
  await backend.openVault("/mock/V");
  const books = new Notebooks(backend);
  await books.load();
  const extensions = editorExtensions({ backend, notes: () => [], path: () => "a.notebook", onFollow: () => {}, cells: books });
  const view = new EditorView({ state: parsed(EditorState.create({ doc, extensions })), parent: document.body });
  views.push(view);
  return view;
}

const press = (view: EditorView, key: string, mod = false) =>
  runScopeHandlers(view, new KeyboardEvent("keydown", { key, metaKey: mod && mac, ctrlKey: mod && !mac }), "editor");

function paste(view: EditorView, text: string) {
  const e = new Event("paste", { bubbles: true, cancelable: true });
  Object.assign(e, { clipboardData: { getData: () => text } });
  view.contentDOM.dispatchEvent(e);
}

const codes = (view: EditorView) => codeBlocks(parsed(view.state)).map((b) => b.code);

test("a cell whose code holds a ``` line is pasted whole", async () => {
  const code = 'text = """\n```\nnot a fence\n```\n"""';
  const view = await notebook("````python\n" + code + "\n````\n");
  view.dispatch({ selection: { anchor: view.state.doc.toString().indexOf("text") } });
  expect(press(view, "Escape")).toBe(true); // the cell selected
  const write = vi.fn(async () => {});
  vi.stubGlobal("navigator", { ...navigator, platform: navigator.platform, clipboard: { writeText: write } });
  press(view, "c", true);
  vi.unstubAllGlobals();
  expect(write).toHaveBeenCalledWith(code);
  paste(view, code);
  expect(codes(view)).toEqual([code, code]);
  // Text from elsewhere too.
  paste(view, "a = 1\n```\nb = 2");
  expect(codes(view)).toEqual([code, code, "a = 1\n```\nb = 2"]);
});
