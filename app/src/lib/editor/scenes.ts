// A note's ```manim block, drawn as a ```mermaid one is while the cursor is
// away from it: the videos its scenes render (in the background, cached by
// its source), each playing muted on a loop. A block that fails shows as its
// code, marked Error; ▶ runs it as a cell, with manim's output under it.
import { StateEffect } from "@codemirror/state";
import { type EditorView, WidgetType } from "@codemirror/view";
import { releaseScenes, renderScenes } from "../manim/render";
import { fontPx, heightOf, measure, metrics, unmeasure } from "./heights";
import { actions, diagramFailed, editSourceButton, openBlockSource, type PreviewHooks, tellLater } from "./widgets";

/** A scene finished rendering and shows its videos (its run's output can go). */
export const sceneDrawn = StateEffect.define<null>();

export class SceneWidget extends WidgetType {
  constructor(
    readonly code: string,
    readonly note: string,
    readonly hooks: PreviewHooks,
  ) {
    super();
  }
  eq(other: SceneWidget) {
    return other.code === this.code && other.note === this.note;
  }
  describe() {
    return `scene ${this.code}`;
  }
  get #key() {
    return `scene\n${this.note}\n${this.code}`;
  }
  /** Its height before it's drawn (heights.ts): a 16:9 video the text's width. */
  get estimatedHeight() {
    return heightOf(this.#key, () => (metrics.text * 9) / 16 + fontPx());
  }
  toDOM(view: EditorView) {
    const el = document.createElement("div");
    el.className = "cm-diagram cm-scene";
    // As wide as what it shows, so its button sits on the video's corner.
    const box = document.createElement("div");
    box.className = "cm-scene-box";
    const drawn = document.createElement("div");
    drawn.className = "cm-scene-drawn";
    renderScenes(this.note, this.code, () => this.hooks.renderScene!(this.code), drawn, () => tellLater(view, el, diagramFailed.of(null)), () => tellLater(view, el, sceneDrawn.of(null)));
    el.append(box);
    box.append(
      drawn,
      actions(editSourceButton("Edit the scene's code", () => openBlockSource(view, el, true))),
    );
    measure(el, this.#key);
    return el;
  }
  destroy(dom: HTMLElement) {
    const drawn = dom.querySelector<HTMLElement>(".cm-scene-drawn");
    if (drawn) releaseScenes(drawn);
    unmeasure(dom);
  }
}
