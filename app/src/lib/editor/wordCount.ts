// Word and character counts, as forms with limits count them: words are runs
// between spaces with a letter or digit in them (a lone "-" or "—" isn't
// one), characters are every character, spaces and line breaks included.
// The text counted is the text as written (what a paste carries).
// While text is selected, a chip at the bottom right of the editor says how
// much; the palette's Word count says it for the whole note.
import { type Extension } from "@codemirror/state";
import { EditorView, ViewPlugin, type ViewUpdate } from "@codemirror/view";

interface Counts {
  words: number;
  characters: number;
}

const HAS_WORD_AT = /[\p{L}\p{N}]/uy;
/** The rest of `\s` past the ASCII controls. */
const HI_WS = new Set([
  0xa0, 0x1680, 0x2000, 0x2001, 0x2002, 0x2003, 0x2004, 0x2005, 0x2006,
  0x2007, 0x2008, 0x2009, 0x200a, 0x2028, 0x2029, 0x202f, 0x205f, 0x3000,
  0xfeff,
]);
export function countText(text: string): Counts {
  let words = 0;
  let characters = 0;
  let runHasWord = false;
  for (let i = 0; i < text.length; ) {
    const at = i;
    const cp = text.codePointAt(i)!;
    i += cp > 0xffff ? 2 : 1;
    characters++;
    if (cp < 0x80) {
      if (cp === 0x20 || (cp >= 0x9 && cp <= 0xd)) {
        if (runHasWord) words++;
        runHasWord = false;
      } else if (!runHasWord) {
        const lower = cp | 0x20;
        runHasWord = (lower >= 0x61 && lower <= 0x7a) || (cp >= 0x30 && cp <= 0x39);
      }
    } else if (HI_WS.has(cp)) {
      if (runHasWord) words++;
      runHasWord = false;
    } else if (!runHasWord) {
      HAS_WORD_AT.lastIndex = at;
      runHasWord = HAS_WORD_AT.test(text);
    }
  }
  if (runHasWord) words++;
  return { words, characters };
}

const number = new Intl.NumberFormat("en-GB");
const plural = (n: number, one: string) => `${number.format(n)} ${one}${n === 1 ? "" : "s"}`;

/** "1,234 words · 7,890 characters". */
export const countLabel = ({ words, characters }: Counts) => `${plural(words, "word")} · ${plural(characters, "character")}`;

/** The selection's text, its ranges a line apart; "" with nothing selected. */
export function selectedText(view: EditorView): string {
  return view.state.selection.ranges
    .filter((r) => !r.empty)
    .map((r) => view.state.sliceDoc(r.from, r.to))
    .join("\n");
}

class SelectionCount {
  readonly dom = document.createElement("div");
  #shown = "";
  #raf = 0;

  constructor(view: EditorView) {
    this.dom.className = "cm-selection-count";
    this.dom.setAttribute("role", "status");
    this.dom.hidden = true;
    view.dom.appendChild(this.dom);
    this.draw(view);
  }

  update(u: ViewUpdate) {
    if (!u.selectionSet && !u.docChanged && !u.focusChanged) return;
    // Hide immediately when unfocused or selection collapses; coalesce active
    // drag-selection counting to once per animation frame.
    if (!u.view.hasFocus || u.state.selection.ranges.every((r) => r.empty)) {
      if (this.#raf) {
        cancelAnimationFrame(this.#raf);
        this.#raf = 0;
      }
      this.draw(u.view);
      return;
    }
    if (this.#raf) cancelAnimationFrame(this.#raf);
    this.#raf = requestAnimationFrame(() => {
      this.#raf = 0;
      this.draw(u.view);
    });
  }

  draw(view: EditorView) {
    // Only the editor being used shows its count (a split's other side keeps
    // its selection, but not the chip).
    const text = view.hasFocus ? selectedText(view) : "";
    const label = text.trim() ? countLabel(countText(text)) : "";
    if (label === this.#shown) return;
    this.#shown = label;
    this.dom.textContent = label;
    this.dom.hidden = !label;
  }

  destroy() {
    if (this.#raf) cancelAnimationFrame(this.#raf);
    this.dom.remove();
  }
}

const theme = EditorView.baseTheme({
  // The look of a toast, in the pane's bottom-right corner.
  ".cm-selection-count": {
    position: "absolute",
    right: "calc(16px + var(--orb-room, 0px))",
    bottom: "16px",
    zIndex: "6",
    pointerEvents: "none",
    fontFamily: "var(--font-ui)",
    fontSize: "calc(var(--type-md) * var(--ui-scale))",
    fontWeight: "500",
    lineHeight: "1.4",
    fontVariantNumeric: "tabular-nums",
    color: "var(--fg)",
    background: "var(--bg-raised)",
    border: "1px solid var(--border)",
    borderRadius: "var(--radius-lg)",
    boxShadow: "var(--shadow-menu)",
    padding: "8px 12px",
  },
  ".cm-selection-count[hidden]": { display: "none" },
});

export const selectionCount: Extension = [ViewPlugin.fromClass(SelectionCount), theme];
