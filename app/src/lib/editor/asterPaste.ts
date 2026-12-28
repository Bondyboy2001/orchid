import { markdownLanguage } from "@codemirror/lang-markdown";
import type { SelectionRange } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { noteImagePath } from "../attachments";
import { fenceAt } from "./codeBlocks";

export type SaveFigures = (path: string, keys: string[]) => Promise<Record<string, string>>;

const figure = /^http:\/\/(?:localhost|127\.0\.0\.1):7070\/api\/figures\/([a-f0-9]{32}\/[a-f0-9]{16}\/fig\d+\.png)$/;

export function asterPaste(path: () => string, save: SaveFigures, notify: (message: string) => void) {
  const pending = new Set<{ range: SelectionRange }>();
  const track = EditorView.updateListener.of(({ changes }) => {
    if (!changes.empty) for (const item of pending) item.range = item.range.map(changes, -1);
  });
  const paste = EditorView.domEventHandlers({
    paste(event, view) {
      const { state } = view;
      const text = event.clipboardData?.getData("text/plain");
      if (!text?.includes(":7070/api/figures/") || state.readOnly || state.selection.ranges.length !== 1 || fenceAt(state, state.selection.main.from)) return false;
      const images: { from: number; to: number; key: string }[] = [];
      markdownLanguage.parser.parse(text).iterate({
        enter(node) {
          if (node.name !== "Image") return;
          const url = node.node.getChild("URL");
          if (!url) return;
          const key = figure.exec(text.slice(url.from, url.to))?.[1];
          if (key) images.push({ from: url.from, to: url.to, key });
        },
      });
      if (!images.length) return false;
      event.preventDefault();
      const note = path();
      const keys = [...new Set(images.map((image) => image.key))];
      const item = { range: state.selection.main };
      pending.add(item);
      void save(noteImagePath(note, "png"), keys).catch((): Record<string, string> => ({})).then((saved) => {
        pending.delete(item);
        if (!view.dom.isConnected || view.state.readOnly || path() !== note) return;
        const prefix = "../".repeat(note.split("/").length - 1);
        let insert = "", start = 0;
        for (const { from, to, key } of images) {
          const local = saved[key];
          if (!local) continue;
          insert += text.slice(start, from) + prefix + local.split("/").map(encodeURIComponent).join("/").replaceAll("(", "%28").replaceAll(")", "%29");
          start = to;
        }
        if (keys.some((key) => !saved[key])) notify("Some Aster images couldn’t be saved. Their original links were kept.");
        insert += text.slice(start);
        const { from, to } = item.range;
        if (view.state.sliceDoc(from, to) !== state.sliceDoc(state.selection.main.from, state.selection.main.to)) {
          notify("The selection changed while saving images. Paste again to insert them.");
          return;
        }
        if (view.state.selection.main.eq(item.range) && view.state.selection.ranges.length === 1) {
          view.dispatch(view.state.replaceSelection(insert), { userEvent: "input.paste", scrollIntoView: true });
        } else {
          view.dispatch({ changes: { from, to, insert }, userEvent: "input.paste" });
        }
      });
      return true;
    },
  });
  return [track, paste];
}
