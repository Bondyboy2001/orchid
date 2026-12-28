// The chips drawn in place of a note's frontmatter (PropertiesBar.svelte).
import { isolateHistory } from "@codemirror/commands";
import { EditorView, WidgetType } from "@codemirror/view";
import { mount, unmount } from "svelte";
import { fontPx, heightOf, measure, unmeasure } from "./heights";
import type { Change } from "./properties";
import PropertiesBar from "./PropertiesBar.svelte";
import type { PreviewHooks } from "./widgets";

type Bar = ReturnType<typeof PropertiesBar>;
const bars = new WeakMap<HTMLElement, Bar>();

/** The views whose chips open with the Add box, once they're drawn. */
const addNext = new WeakSet<EditorView>();

export class PropertiesWidget extends WidgetType {
  /** `header`: the note's text up to where its body starts. */
  constructor(
    readonly header: string,
    readonly readOnly: boolean,
    readonly hooks: PreviewHooks | null,
  ) {
    super();
  }
  eq(other: PropertiesWidget) {
    return other.header === this.header && other.readOnly === this.readOnly;
  }
  describe() {
    return `properties ${JSON.stringify(this.header)}`;
  }
  /** One row, when it hasn't been drawn before. */
  get estimatedHeight() {
    return heightOf(this.#key, () => fontPx() * 2.4);
  }
  get #key() {
    return `properties ${this.readOnly} ${this.header}`;
  }
  toDOM(view: EditorView) {
    const dom = document.createElement("div");
    dom.className = "cm-properties";
    dom.contentEditable = "false";
    const bar = mount(PropertiesBar, {
      target: dom,
      props: {
        header: this.header,
        readOnly: this.readOnly,
        adding: addNext.delete(view),
        actions: {
          // An undo step of its own.
          change: (edit: Change) => view.dispatch({ changes: edit, userEvent: "property", annotations: isolateHistory.of("full") }),
          follow: (link, newTab) => this.hooks?.follow?.(link, newTab),
          leave: () => view.focus(),
        },
      },
    }) as Bar;
    bars.set(dom, bar);
    measure(dom, this.#key);
    return dom;
  }
  /** The same chips, so that a box being typed in keeps its focus. */
  updateDOM(dom: HTMLElement) {
    const bar = bars.get(dom);
    if (!bar) return false;
    bar.show(this.header, this.readOnly);
    measure(dom, this.#key);
    return true;
  }
  ignoreEvent() {
    return true;
  }
  destroy(dom: HTMLElement) {
    unmeasure(dom);
    const bar = bars.get(dom);
    bars.delete(dom);
    if (bar) void unmount(bar);
  }
}

/** Open the Add box over the note in `view`, giving it frontmatter if it has none. */
export function addProperty(view: EditorView, hasFrontmatter: boolean) {
  view.dispatch({ effects: EditorView.scrollIntoView(0, { y: "start" }) });
  const dom = view.dom.querySelector<HTMLElement>(".cm-properties");
  const bar = dom && bars.get(dom);
  if (bar) return bar.add();
  addNext.add(view);
  if (!hasFrontmatter) view.dispatch({ changes: { from: 0, insert: "---\n---\n" }, userEvent: "property" });
}
