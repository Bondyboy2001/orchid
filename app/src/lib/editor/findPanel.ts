// Find and replace (⌘F), in one compact row along the bottom of the editor:
// the Find field holds its Match case / Whole word / Regex toggles, a live
// count sits beside it, and the Replace row folds away under a chevron.
// It stands in for CodeMirror's own search panel; search state, highlighting
// and the find commands are still @codemirror/search's.
import {
  closeSearchPanel, findNext, findPrevious, getSearchQuery, openSearchPanel, replaceAll, replaceNext, search, SearchQuery,
  searchPanelOpen, selectMatches, setSearchQuery,
} from "@codemirror/search";
import { type ChangeSet, EditorSelection, type EditorState, type Extension, StateEffect, type Text } from "@codemirror/state";
import { EditorView, type Panel, runScopeHandlers, ViewPlugin, type ViewUpdate } from "@codemirror/view";
import { arrowDown, arrowUp, chevron, lineIcon } from "../icons/lineIcon";

/** Past this many matches the count stops and reads "999+". */
const COUNT_LIMIT = 999;

/** Shows the Replace row and puts the cursor in it. */
const revealReplace = StateEffect.define<null>();

/** Whether the Replace row is unfolded, kept from one opening to the next. */
let replaceShown = false;

/** Open find and replace in `view` with the cursor in the Replace field. */
export function openReplace(view: EditorView) {
  openSearchPanel(view);
  view.dispatch({ effects: revealReplace.of(null) });
}

/** The matches last counted in each text, so moving from match to match
 *  (↵, clicks) doesn't search the whole note again. */
const counted = new WeakMap<Text, { query: SearchQuery; from: number[]; to: number[]; more: boolean }>();

/** Count again after an edit without searching the whole note: a plain-text
 *  search goes on from the end of each match with nothing pending, so the
 *  matches that end before the first change stay, and once the search past
 *  the last change lands on a match counted before, the rest are the old
 *  ones, moved. The result is the same as counting from scratch. */
function carryCount(state: EditorState, before: Text, changes: ChangeSet) {
  const old = counted.get(before);
  // A regexp can match anywhere; whole-word and custom tests look past a match's ends.
  if (!old || old.more || old.query.regexp || old.query.wholeWord || old.query.test || counted.has(state.doc)) return;
  if (!old.query.eq(getSearchQuery(state))) return;
  let first = -1;
  let end = 0;
  changes.iterChangedRanges((fromA, _toA, _fromB, toB) => {
    if (first < 0) first = fromA;
    end = toB;
  });
  if (first < 0) return;
  const shift = state.doc.length - before.length;
  let keep = 0;
  while (keep < old.to.length && old.to[keep] <= first) keep++;
  const found = { query: old.query, from: old.from.slice(0, keep), to: old.to.slice(0, keep), more: false };
  const cursor = old.query.getCursor(state, keep ? old.to[keep - 1] : 0);
  for (let next = cursor.next(); !next.done; next = cursor.next()) {
    const match = next.value;
    if (match.from >= end) {
      const at = sortedIndex(old.from, match.from - shift);
      if (old.from[at] === match.from - shift && old.to[at] === match.to - shift) {
        for (let i = at; i < old.from.length; i++) {
          found.from.push(old.from[i] + shift);
          found.to.push(old.to[i] + shift);
        }
        break;
      }
    }
    found.from.push(match.from);
    found.to.push(match.to);
    if (found.from.length > COUNT_LIMIT) break;
  }
  if (found.from.length > COUNT_LIMIT) {
    found.from.length = found.to.length = COUNT_LIMIT;
    found.more = true;
  }
  counted.set(state.doc, found);
}

/** The index of the first of the ascending `values` that is at least `value`. */
function sortedIndex(values: number[], value: number): number {
  let lo = 0;
  let hi = values.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (values[mid] < value) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** `query`'s matches in `state` (up to COUNT_LIMIT), counted once per text. */
function matchesIn(state: EditorState, query: SearchQuery) {
  let found = counted.get(state.doc);
  if (!found || !found.query.eq(query)) {
    found = { query, from: [], to: [], more: false };
    const cursor = query.getCursor(state);
    for (let next = cursor.next(); !next.done; next = cursor.next()) {
      const match = next.value;
      if (match.from === match.to) continue;
      if (found.from.length === COUNT_LIMIT) {
        found.more = true;
        break;
      }
      found.from.push(match.from);
      found.to.push(match.to);
    }
    counted.set(state.doc, found);
  }
  return found;
}

/** Where the main selection sits among `query`'s matches. */
export function countMatches(state: EditorState, query: SearchQuery): { current: number; total: number; more: boolean } {
  if (!query.valid) return { current: 0, total: 0, more: false };
  const found = matchesIn(state, query);
  // Matches don't overlap, so they are in order of `from`.
  const { from, to } = state.selection.main;
  const at = sortedIndex(found.from, from);
  const current = found.from[at] === from && found.to[at] === to ? at + 1 : 0;
  return { current, total: found.from.length, more: found.more };
}

/** The first match at or after `from`, wrapping round to the top. */
function matchFrom(state: EditorState, query: SearchQuery, from: number): { from: number; to: number } | null {
  for (const start of [from, 0]) {
    const cursor = query.getCursor(state, start);
    for (let next = cursor.next(); !next.done; next = cursor.next()) {
      if (next.value.from < next.value.to) return next.value;
    }
  }
  return null;
}

const icons = {
  up: arrowUp,
  down: arrowDown,
  selectAll: () => lineIcon("M4.5 4v4", "M4.5 10v4", "M4.5 16v4", "M8.5 6h12", "M8.5 12h12", "M8.5 18h12"),
  close: () => lineIcon("M18 6 6 18", "m6 6 12 12"),
};

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, attrs: Record<string, string> = {}, ...children: (Node | string)[]) {
  const node = document.createElement(tag);
  node.className = className;
  for (const [name, value] of Object.entries(attrs)) node.setAttribute(name, value);
  node.append(...children);
  return node;
}

/** A field for search text: no autocorrect or capitals. */
function textField(name: string, label: string) {
  const input = el("input", "", { type: "text", name, placeholder: label, "aria-label": label, autocomplete: "off", autocorrect: "off", autocapitalize: "off" });
  input.spellcheck = false;
  return input;
}

function iconButton(className: string, label: string, icon: SVGSVGElement, run: () => void) {
  const button = el("button", `cm-find-icon ${className}`.trim(), { type: "button", "aria-label": label }, icon);
  button.addEventListener("click", run);
  return button;
}

class FindPanel implements Panel {
  dom: HTMLElement;
  top = false;
  private query: SearchQuery;
  private find: HTMLInputElement;
  private replace: HTMLInputElement;
  private toggles: { caseSensitive: HTMLButtonElement; wholeWord: HTMLButtonElement; regexp: HTMLButtonElement };
  private count: HTMLElement;
  private findField: HTMLElement;
  private expander: HTMLButtonElement | null;
  private actions: HTMLButtonElement[];

  constructor(private view: EditorView) {
    const readOnly = view.state.readOnly;
    this.query = getSearchQuery(view.state);
    this.find = textField("search", "Find");
    this.find.setAttribute("main-field", "true");
    this.replace = textField("replace", "Replace");
    for (const field of [this.find, this.replace]) field.addEventListener("input", () => this.commit(field === this.find));

    const toggle = (label: string, ...content: (Node | string)[]) => {
      const button = el("button", "cm-find-toggle", { type: "button", "aria-label": label, "aria-pressed": "false" }, ...content);
      // The cursor stays in the field while a toggle is clicked.
      button.addEventListener("mousedown", (e) => e.preventDefault());
      button.addEventListener("click", () => {
        button.setAttribute("aria-pressed", String(button.getAttribute("aria-pressed") !== "true"));
        this.commit(true);
      });
      return button;
    };
    this.toggles = {
      caseSensitive: toggle("Match case", "Aa"),
      wholeWord: toggle("Whole word", el("span", "cm-find-word", {}, "ab")),
      regexp: toggle("Regex", ".*"),
    };
    this.toggles.regexp.classList.add("cm-find-mono");
    this.findField = el("div", "cm-find-field", {}, this.find, this.toggles.caseSensitive, this.toggles.wholeWord, this.toggles.regexp);

    this.count = el("span", "cm-find-count", { role: "status" });
    const previous = iconButton("", "Previous", icons.up(), () => findPrevious(view));
    const next = iconButton("", "Next", icons.down(), () => findNext(view));
    const selectAll = iconButton("", "Select all", icons.selectAll(), () => selectMatches(view));
    const close = iconButton("", "Close", icons.close(), () => closeSearchPanel(view));
    close.querySelector("svg")?.setAttribute("data-icon", "x"); // red on hover (app.css)
    const textButton = (label: string, run: () => void) => {
      const button = el("button", "cm-find-text", { type: "button" }, label);
      button.addEventListener("click", run);
      return button;
    };
    const replaceOne = textButton("Replace", () => replaceNext(view));
    const replaceEvery = textButton("Replace all", () => replaceAll(view));
    this.actions = [previous, next, selectAll, replaceOne, replaceEvery];

    this.expander = readOnly ? null : iconButton("cm-find-expander", "Show replace", chevron(), () => this.showReplace(!replaceShown));
    this.dom = el(
      "div",
      "cm-find",
      { role: "search" },
      this.expander ?? el("span", ""),
      this.findField,
      el("div", "cm-find-actions", {}, this.count, el("div", "cm-find-steps", {}, previous, next), selectAll, close),
      ...(readOnly ? [] : [el("span", "cm-find-replace"), el("div", "cm-find-field cm-find-replace", {}, this.replace), el("div", "cm-find-actions cm-find-replace", {}, replaceOne, replaceEvery)]),
    );
    this.dom.addEventListener("keydown", (e) => this.keydown(e));
    this.showReplace(replaceShown && !readOnly);
    this.setQuery(this.query);
    this.refresh(view.state);
  }

  mount() {
    this.find.select();
  }

  update(update: ViewUpdate) {
    for (const tr of update.transactions) {
      for (const effect of tr.effects) {
        if (effect.is(setSearchQuery) && !effect.value.eq(this.query)) this.setQuery(effect.value);
        if (effect.is(revealReplace) && this.expander) {
          this.showReplace(true);
          this.replace.focus();
          this.replace.select();
        }
      }
    }
    const queryChanged = getSearchQuery(update.state) !== getSearchQuery(update.startState);
    if (update.docChanged) carryCount(update.state, update.startState.doc, update.changes);
    if (queryChanged || update.docChanged || update.selectionSet) this.refresh(update.state);
  }

  private showReplace(shown: boolean) {
    if (!this.expander) return;
    replaceShown = shown;
    this.dom.classList.toggle("cm-find-replacing", shown);
    this.expander.setAttribute("aria-expanded", String(shown));
  }

  private setQuery(query: SearchQuery) {
    this.query = query;
    this.find.value = query.search;
    this.replace.value = query.replace;
    for (const key of ["caseSensitive", "wholeWord", "regexp"] as const) this.toggles[key].setAttribute("aria-pressed", String(query[key]));
    this.findField.classList.toggle("cm-find-regex", query.regexp);
  }

  /** Take the fields' query; if the search changed, select its first match
   *  from the cursor on, so the count and the view follow the typing. */
  private commit(jump: boolean) {
    const pressed = (b: HTMLButtonElement) => b.getAttribute("aria-pressed") === "true";
    const query = new SearchQuery({
      search: this.find.value,
      replace: this.replace.value,
      caseSensitive: pressed(this.toggles.caseSensitive),
      wholeWord: pressed(this.toggles.wholeWord),
      regexp: pressed(this.toggles.regexp),
    });
    if (query.eq(this.query)) return;
    this.query = query;
    this.findField.classList.toggle("cm-find-regex", query.regexp);
    const { state } = this.view;
    const match = jump && query.valid ? matchFrom(state, query, state.selection.main.from) : null;
    this.view.dispatch({
      effects: [setSearchQuery.of(query), ...(match ? [EditorView.scrollIntoView(match.from, { y: "nearest" })] : [])],
      selection: match ? EditorSelection.single(match.from, match.to) : undefined,
      userEvent: "select.search",
    });
  }

  private refresh(state: EditorState) {
    const query = getSearchQuery(state);
    const { current, total, more } = countMatches(state, query);
    const none = query.search !== "" && total === 0;
    const shown = more ? `${COUNT_LIMIT}+` : String(total);
    this.count.textContent = query.search === "" ? "" : none ? "No matches" : current ? `${current} of ${shown}` : `${shown} ${total === 1 ? "match" : "matches"}`;
    this.dom.classList.toggle("cm-find-none", none);
    for (const button of this.actions) button.disabled = total === 0;
  }

  private keydown(e: KeyboardEvent) {
    if (runScopeHandlers(this.view, e, "search-panel")) {
      e.preventDefault();
      return;
    }
    if (e.key !== "Enter" || e.isComposing) return;
    if (e.target === this.find) {
      e.preventDefault();
      if (e.altKey) selectMatches(this.view);
      else (e.shiftKey ? findPrevious : findNext)(this.view);
    } else if (e.target === this.replace) {
      e.preventDefault();
      replaceNext(this.view);
    }
  }
}

/** While find is open, each match's place down the note, marked along the
 *  editor's right edge (over the scrollbar) as an IDE marks them; the one
 *  selected stronger. */
const matchMarks = ViewPlugin.fromClass(
  class {
    dom: HTMLElement;
    #shown = false;
    #dirty = true;
    #doc: EditorState["doc"] | null = null;
    #query: SearchQuery | null = null;
    #track = -1;
    #whole = -1;
    #top = -1;
    #byY = new Map<number, HTMLElement>();
    #matchY: number[] = [];
    #found: ReturnType<typeof matchesIn> | null = null;
    #currentEl: HTMLElement | null = null;
    constructor(readonly view: EditorView) {
      this.dom = el("div", "cm-find-marks", { "aria-hidden": "true" });
      this.dom.hidden = true;
      view.dom.appendChild(this.dom);
      if (searchPanelOpen(view.state)) this.schedule();
    }
    update(u: ViewUpdate) {
      const open = searchPanelOpen(u.state);
      const wasOpen = searchPanelOpen(u.startState);
      if (!open && !wasOpen) return;
      const layoutDirty =
        u.docChanged || u.geometryChanged || u.heightChanged ||
        getSearchQuery(u.state) !== getSearchQuery(u.startState) || open !== wasOpen;
      if (layoutDirty) this.#dirty = true;
      if (layoutDirty || u.selectionSet) this.schedule();
    }
    schedule() {
      this.view.requestMeasure({
        key: this,
        read: (view) => {
          const query = getSearchQuery(view.state);
          if (!searchPanelOpen(view.state) || !query.valid || !query.search) return null;
          const scroller = view.scrollDOM;
          const track = scroller.clientHeight;
          const whole = Math.max(view.contentHeight, 1);
          const top = scroller.offsetTop;
          const { from, to } = view.state.selection.main;
          const sameLayout =
            !this.#dirty &&
            this.#shown &&
            this.#doc === view.state.doc &&
            this.#query === query &&
            this.#track === track &&
            this.#whole === whole &&
            this.#top === top &&
            this.#found !== null;
          if (sameLayout) {
            const found = this.#found!;
            let currentY: number | null = null;
            for (let i = 0; i < found.from.length; i++) {
              if (found.from[i] === from && found.to[i] === to) {
                currentY = this.#matchY[i];
                break;
              }
            }
            return { incremental: true as const, currentY };
          }
          const found = matchesIn(view.state, query);
          const marks = new Map<number, boolean>();
          const matchY: number[] = new Array(found.from.length);
          found.from.forEach((start, i) => {
            const y = Math.round((view.lineBlockAt(start).top / whole) * track);
            matchY[i] = y;
            const current = start === from && found.to[i] === to;
            marks.set(y, (marks.get(y) ?? false) || current);
          });
          return { incremental: false as const, doc: view.state.doc, query, track, whole, top, found, matchY, marks };
        },
        write: (m) => {
          if (!m) {
            if (!this.#shown) return;
            this.#shown = false;
            this.#dirty = true;
            this.#doc = null;
            this.#query = null;
            this.#found = null;
            this.#byY.clear();
            this.#matchY = [];
            this.#currentEl = null;
            this.dom.hidden = true;
            this.dom.replaceChildren();
            return;
          }
          if (m.incremental) {
            const nextEl = m.currentY !== null ? (this.#byY.get(m.currentY) ?? null) : null;
            if (nextEl !== this.#currentEl) {
              this.#currentEl?.classList.remove("cm-find-mark-current");
              nextEl?.classList.add("cm-find-mark-current");
              this.#currentEl = nextEl;
            }
            return;
          }
          this.#shown = true;
          this.#dirty = false;
          this.#doc = m.doc;
          this.#query = m.query;
          this.#track = m.track;
          this.#whole = m.whole;
          this.#top = m.top;
          this.#found = m.found;
          this.#matchY = m.matchY;
          this.#byY.clear();
          this.#currentEl = null;
          this.dom.hidden = false;
          Object.assign(this.dom.style, { top: `${m.top}px`, height: `${m.track}px` });
          const nodes: HTMLElement[] = [];
          for (const [y, current] of m.marks) {
            const node = el("div", current ? "cm-find-mark cm-find-mark-current" : "cm-find-mark", { style: `top: ${y}px` });
            this.#byY.set(y, node);
            if (current) this.#currentEl = node;
            nodes.push(node);
          }
          this.dom.replaceChildren(...nodes);
        },
      });
    }
    destroy() {
      this.dom.remove();
    }
  },
);

const findTheme = EditorView.theme({
  ".cm-find-marks": { position: "absolute", right: "0", width: "8px", pointerEvents: "none", zIndex: "3" },
  ".cm-find-mark": {
    position: "absolute", right: "1px", width: "6px", height: "2px", marginTop: "-1px", borderRadius: "1px",
    backgroundColor: "color-mix(in srgb, var(--accent) 55%, transparent)",
  },
  ".cm-find-mark-current": { height: "4px", marginTop: "-2px", backgroundColor: "var(--accent)" },
  // Over the card's corners (Pane.svelte), so it has them too; under the
  // copilot's button, as the other find bars are.
  ".cm-panels.cm-panels-bottom": { borderTop: "none", zIndex: "10", borderRadius: "0 0 var(--radius-card) var(--radius-card)", overflow: "clip" },
  ".cm-find": {
    display: "grid",
    gridTemplateColumns: "calc(22px * var(--ui-scale)) minmax(0, 24rem) auto",
    justifyContent: "start",
    alignItems: "center",
    gap: "8px 12px",
    padding: "8px calc(14px + var(--orb-room, 0px)) 8px 10px",
    backgroundColor: "var(--bg-alt)",
    color: "var(--fg)",
    fontFamily: "var(--font-ui)",
    fontSize: "calc(var(--type-md) * var(--ui-scale))",
  },
  ".cm-find .cm-find-replace": { display: "none" },
  ".cm-find.cm-find-replacing .cm-find-replace": { display: "flex" },
  ".cm-find-icon": {
    display: "inline-grid", placeItems: "center", flex: "none", width: "calc(26px * var(--ui-scale))", height: "calc(26px * var(--ui-scale))", padding: "0",
    border: "0", borderRadius: "var(--radius-md)", background: "transparent", color: "var(--fg-muted)", cursor: "pointer",
  },
  ".cm-find-icon svg": { width: "var(--icon-size)", height: "var(--icon-size)", fill: "none", stroke: "currentColor", strokeWidth: "1.75", strokeLinecap: "round", strokeLinejoin: "round" },
  ".cm-find-icon:hover": { color: "var(--fg)" },
  ".cm-find-icon:disabled": { color: "var(--fg-faint)", background: "transparent", cursor: "default" },
  ".cm-find-expander": { width: "calc(22px * var(--ui-scale))", height: "calc(22px * var(--ui-scale))" },
  ".cm-find-expander svg": { width: "var(--icon-size)", height: "var(--icon-size)", transition: "transform 0.15s" },
  ".cm-find-expander[aria-expanded=true] svg": { transform: "rotate(90deg)" },
  ".cm-find-field": {
    display: "flex", alignItems: "center", gap: "4px", minWidth: "0", height: "calc(var(--field) * var(--ui-scale))", padding: "0 4px 0 0", boxSizing: "border-box",
    backgroundColor: "var(--soft)", borderRadius: "var(--radius-md)",
  },
  ".cm-find-field:focus-within": { backgroundColor: "var(--bg)", boxShadow: "0 0 0 2px var(--accent)" },
  ".cm-find-field input": {
    flex: "1", minWidth: "0", height: "100%", padding: "0 8px", font: "inherit", color: "var(--fg)",
    background: "transparent", border: "0", outline: "none",
  },
  ".cm-find-field input::placeholder": { color: "var(--fg-muted)" },
  ".cm-find-regex input[name=search]": { fontFamily: "var(--font-mono)", fontVariantLigatures: "none", fontSize: "calc(var(--type-sm) * var(--ui-scale))" },
  ".cm-find-none input[name=search]": { color: "var(--danger)" },
  ".cm-find-toggle": {
    display: "inline-grid", placeItems: "center", flex: "none", width: "calc(22px * var(--ui-scale))", height: "calc(20px * var(--ui-scale))", padding: "0",
    border: "0", borderRadius: "var(--radius-sm)", background: "transparent", color: "var(--fg-muted)",
    font: "600 calc(var(--type-xs) * var(--ui-scale))/1 var(--font-ui)", cursor: "pointer",
  },
  ".cm-find-toggle:hover": { color: "var(--fg)" },
  ".cm-find-toggle[aria-pressed=true]": { color: "var(--accent)" },
  ".cm-find-toggle.cm-find-mono": { font: "600 calc(var(--type-sm) * var(--ui-scale))/1 var(--font-mono)", letterSpacing: "-0.5px" },
  ".cm-find-word": { boxShadow: "inset 0 -1.5px 0 currentColor", paddingBottom: "1px", lineHeight: "1" },
  ".cm-find-actions": { display: "flex", alignItems: "center", gap: "10px" },
  ".cm-find-count": {
    minWidth: "46px", padding: "0 2px", textAlign: "right", fontSize: "calc(var(--type-sm) * var(--ui-scale))", color: "var(--fg-muted)",
    fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap",
  },
  ".cm-find-none .cm-find-count": { color: "var(--danger)" },
  // Previous / Next, the main thing to press: a bare pair.
  ".cm-find-steps": { display: "flex", gap: "1px" },
  ".cm-find-steps .cm-find-icon": { color: "var(--fg)" },
  ".cm-find-steps .cm-find-icon:hover": { color: "var(--accent)" },
  ".cm-find-steps .cm-find-icon:disabled": { color: "var(--fg-faint)", background: "transparent" },
  ".cm-find-text": {
    height: "calc(26px * var(--ui-scale))", padding: "0 8px", font: "inherit", fontSize: "calc(var(--type-sm) * var(--ui-scale))", color: "var(--fg-muted)",
    background: "transparent", border: "0", borderRadius: "var(--radius-md)", cursor: "pointer", whiteSpace: "nowrap",
  },
  ".cm-find-text:hover": { color: "var(--fg)" },
  ".cm-find-text:disabled": { color: "var(--fg-faint)", background: "transparent", cursor: "default" },
  ".cm-find button:focus-visible": { outline: "2px solid var(--accent)", outlineOffset: "1px" },
});

export const findBar: Extension = [search({ top: false, createPanel: (view) => new FindPanel(view) }), matchMarks, findTheme];
