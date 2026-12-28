// A name's documentation, in a card by it while ⌥ is held over it: what its
// language server says (`Docs`), in a source file or a note's code blocks.
// Nothing runs until ⌥ is held; the card's drawing (docsCard.ts) loads in
// parallel with the first lookup.
import { syntaxTree } from "@codemirror/language";
import { type EditorState, type Extension, Prec, StateEffect, StateField, type Text } from "@codemirror/state";
import { Decoration, type DecorationSet, EditorView, keymap, showTooltip, type Tooltip, ViewPlugin, type ViewUpdate } from "@codemirror/view";
import { BoundedMap } from "../boundedMap";
import { lazy } from "../lazy";

/** The docs, as Markdown, of the name at `pos`: null if it has none,
 *  undefined while its server can't say (it's starting, or indexing). */
export type Docs = (view: EditorView, pos: number, signal?: AbortSignal) => Promise<string | null | undefined>;

/** Brief delay while sliding across uncached names with ⌥ held so rapid
 *  pointer sweeps don't flood the server. Pressing ⌥ or hovering a cached
 *  name responds immediately. */
const MOVE_MS = 35;
/** How long the card stays once the pointer is off it and its name: long
 *  enough to cross between them. */
const LEAVE_MS = 200;
/** A server that can't say yet is asked again sooner at first, then steadily. */
const AGAIN_FAST_MS = 120;
const AGAIN_FAST_TRIES = 10;
const AGAIN_MS = 300;
const TRIES = 70;
/** How long an empty (`null`) lookup stays cached for an unchanged doc. */
const NULL_TTL_MS = 5_000;
const DOC_CACHE_MAX = 64;

const card = lazy(() => import("./docsCard"));

interface Name {
  from: number;
  to: number;
}

const sameName = (a: Name | null, b: Name | null) => a?.from === b?.from && a?.to === b?.to;

interface DocsState {
  tooltip: Tooltip | null;
  target: Name | null;
  decos: DecorationSet;
}

const targetMark = Decoration.mark({ class: "cm-code-docs-target" });
const show = StateEffect.define<Tooltip | null>();
const mark = StateEffect.define<Name | null>();
const EMPTY: DocsState = { tooltip: null, target: null, decos: Decoration.none };

const shown = StateField.define<DocsState>({
  create: () => EMPTY,
  update(value, tr) {
    if (tr.docChanged) return EMPTY;
    let tooltip = value.tooltip;
    let target = value.target;
    let changed = false;
    for (const e of tr.effects) {
      if (e.is(show)) {
        tooltip = e.value;
        changed = true;
      } else if (e.is(mark)) {
        if (!sameName(target, e.value)) {
          target = e.value;
          changed = true;
        }
      }
    }
    if (!changed) return value;
    const decos = target ? Decoration.set([targetMark.range(target.from, target.to)]) : Decoration.none;
    return { tooltip, target, decos };
  },
  provide: (f) => [
    showTooltip.from(f, (v) => v.tooltip),
    EditorView.decorations.from(f, (v) => v.decos),
  ],
});

interface CachedEntry {
  text: string | null;
  at: number;
}

const docCache = new WeakMap<Text, BoundedMap<string, CachedEntry>>();
const nameKey = (n: Name) => `${n.from}:${n.to}`;

function cachedText(doc: Text, name: Name): string | null | undefined {
  const entry = docCache.get(doc)?.get(nameKey(name));
  if (!entry) return undefined;
  if (entry.text === null && Date.now() - entry.at > NULL_TTL_MS) return undefined;
  return entry.text;
}

function putCache(doc: Text, name: Name, text: string | null) {
  let map = docCache.get(doc);
  if (!map) docCache.set(doc, (map = new BoundedMap(DOC_CACHE_MAX)));
  map.set(nameKey(name), { text, at: Date.now() });
}

/** The keyword at `pos`, as the code's own parser has it (not a word of a
 *  string or comment); null if it isn't one. */
export function codeKeywordAt(state: EditorState, pos: number): string | null {
  const { name, from, to } = syntaxTree(state).resolveInner(pos, 1);
  const word = to - from <= 20 ? state.sliceDoc(from, to) : "";
  // Rust's parser names a keyword's node after it.
  return word && (name === word || name === "Boolean") ? word : null;
}

/** The name drawn at a point of the window; null beside or below the text,
 *  or outside `active`. */
function nameAt(view: EditorView, x: number, y: number, active?: (view: EditorView, pos: number) => boolean): Name | null {
  const pos = view.posAtCoords({ x, y });
  if (pos === null || (active && !active(view, pos))) return null;
  const word = view.state.wordAt(pos);
  if (!word || /^\d/.test(view.state.sliceDoc(word.from, word.from + 1))) return null;
  const start = view.coordsAtPos(word.from, 1);
  const end = view.coordsAtPos(word.to, -1);
  if (!start || !end || y < start.top || y > end.bottom) return null;
  // On one line, the point is within it; a name wrapped over two is taken as it is.
  if (start.top === end.top && (x < start.left || x > end.right)) return null;
  return { from: word.from, to: word.to };
}

/** Whether only ⌥ is held (⌥⌘, ⌥⇧ and ⌃⌥ are shortcuts). */
const onlyAlt = (e: MouseEvent | KeyboardEvent) => e.altKey && !e.metaKey && !e.ctrlKey && !e.shiftKey;

export function codeDocs(
  docs: Docs,
  openLink: (url: string) => void,
  active?: (view: EditorView, pos: number) => boolean,
): Extension {
  const pointing = ViewPlugin.fromClass(
    class {
      /** Where the pointer is over the text. */
      point: { x: number; y: number } | null = null;
      held = false;
      /** The name pointed at with ⌥ held: waited on, asked about, or shown. */
      name: Name | null = null;
      /** The card shown, and its name: the last one's while another is asked about. */
      card: { name: Name; dom: HTMLElement } | null = null;
      waiting: ReturnType<typeof setTimeout> | undefined;
      leaving: ReturnType<typeof setTimeout> | undefined;
      inflight: AbortController | null = null;
      readonly win: Window;

      constructor(readonly view: EditorView) {
        this.win = view.dom.ownerDocument.defaultView!;
        this.win.addEventListener("keydown", this.keydown, true);
        this.win.addEventListener("keyup", this.keyup, true);
        this.win.addEventListener("mousedown", this.mousedown, true);
        this.win.addEventListener("blur", this.blur);
        view.scrollDOM.addEventListener("scroll", this.scroll, { passive: true });
      }

      update(u: ViewUpdate) {
        if (u.docChanged) this.forget();
      }

      destroy() {
        this.forget();
        this.held = false;
        this.win.removeEventListener("keydown", this.keydown, true);
        this.win.removeEventListener("keyup", this.keyup, true);
        this.win.removeEventListener("mousedown", this.mousedown, true);
        this.win.removeEventListener("blur", this.blur);
        this.view.scrollDOM.removeEventListener("scroll", this.scroll);
      }

      keydown = (e: KeyboardEvent) => {
        if (e.key === "Alt" && onlyAlt(e)) {
          if (e.repeat) return;
          this.held = true;
          this.look(true);
          return;
        }
        // ⌥ with any other key is typing or a shortcut.
        if (!this.held) return;
        this.held = false;
        this.close();
      };

      keyup = (e: KeyboardEvent) => {
        if (e.key !== "Alt") return;
        this.held = false;
        if (!this.onCard()) this.close();
      };

      mousedown = (e: MouseEvent) => {
        if (!this.card?.dom.contains(e.target as Node)) {
          this.held = false;
          this.close();
        }
      };

      blur = () => {
        this.held = false;
        this.close();
      };

      scroll = () => {
        if (this.name && !this.onCard()) this.close();
      };

      onCard() {
        return !!this.card?.dom.matches(":hover");
      }

      move(e: MouseEvent) {
        this.point = { x: e.clientX, y: e.clientY };
        this.held = onlyAlt(e) && !e.buttons;
        if (this.held) this.look(false);
        else this.leave();
      }

      out() {
        this.point = null;
        this.leave();
      }

      /** Off the name: its card goes, unless the pointer gets to it first. */
      leave() {
        clearTimeout(this.waiting);
        this.abortInflight();
        this.name = this.card && this.card.name;
        if (this.card) this.leaving ??= setTimeout(this.close, LEAVE_MS);
        else this.setMark(null);
      }

      stay() {
        clearTimeout(this.leaving);
        this.leaving = undefined;
      }

      abortInflight() {
        if (!this.inflight) return;
        this.inflight.abort();
        this.inflight = null;
      }

      setMark(name: Name | null) {
        const current = this.view.state.field(shown, false)?.target ?? null;
        if (!sameName(current, name)) this.view.dispatch({ effects: mark.of(name) });
      }

      look(immediate: boolean) {
        const name = this.point && nameAt(this.view, this.point.x, this.point.y, active);
        if (!name) return this.leave();
        this.stay();
        if (sameName(name, this.name)) return;
        clearTimeout(this.waiting);
        this.abortInflight();
        this.name = name;
        const cached = cachedText(this.view.state.doc, name);
        if (cached !== undefined) {
          this.showResolved(name, cached);
          return;
        }
        // Highlight immediately on Option-hover so the gesture feels instant.
        this.setMark(name);
        if (immediate) void this.ask(name, 0);
        else this.waiting = setTimeout(() => void this.ask(name, 0), MOVE_MS);
      }

      showResolved(name: Name, text: string | null) {
        if (!text) {
          this.close(false);
          this.name = name;
          return;
        }
        if (card.value) {
          const dom = card.value.docsCardNow(text, openLink);
          if (dom) this.open(name, dom);
          else {
            this.close(false);
            this.name = name;
          }
          return;
        }
        const doc = this.view.state.doc;
        void card.load().then((m) => {
          if (this.name !== name || this.view.state.doc !== doc) return;
          const dom = m.docsCardNow(text, openLink);
          if (dom) this.open(name, dom);
          else {
            this.close(false);
            this.name = name;
          }
        }, () => {});
      }

      async ask(name: Name, tries: number) {
        const doc = this.view.state.doc;
        this.abortInflight();
        const controller = new AbortController();
        this.inflight = controller;
        // Load card renderer in parallel with the server lookup.
        const cardPromise = card.value ? null : card.load().catch(() => null);
        const text = await docs(this.view, name.from, controller.signal).catch(() => null);
        if (this.inflight === controller) this.inflight = null;
        // Another name since, aborted, edited, or none.
        if (controller.signal.aborted || this.name !== name || this.view.state.doc !== doc) return;
        if (text !== undefined) {
          putCache(doc, name, text);
          this.showResolved(name, text);
          return;
        }
        // The last name's card doesn't stand for this one while still loading.
        if (tries < TRIES) {
          this.forget();
          this.name = name;
          const st = this.view.state.field(shown, false);
          const effects = [
            ...(st?.tooltip ? [show.of(null)] : []),
            ...(!sameName(st?.target ?? null, name) ? [mark.of(name)] : []),
          ];
          if (effects.length) this.view.dispatch({ effects });
          const delay = tries < AGAIN_FAST_TRIES ? AGAIN_FAST_MS : AGAIN_MS;
          this.waiting = setTimeout(() => void this.ask(name, tries + 1), delay);
        } else {
          this.close(true);
          this.name = name;
        }
        void cardPromise;
      }

      open(name: Name, dom: HTMLElement) {
        dom.addEventListener("mouseenter", () => {
          this.stay();
          // Another name crossed on the way here isn't wanted.
          clearTimeout(this.waiting);
          this.abortInflight();
          this.name = name;
          this.setMark(name);
        });
        dom.addEventListener("mouseleave", () => this.leave());
        this.card = { name, dom };
        this.view.dispatch({
          effects: [
            mark.of(name),
            show.of({ pos: name.from, end: name.to, above: true, create: () => ({ dom }) }),
          ],
        });
      }

      forget() {
        clearTimeout(this.waiting);
        this.stay();
        this.abortInflight();
        this.name = this.card = null;
      }

      close = (keepHeld = false) => {
        this.forget();
        if (!keepHeld) this.held = false;
        const st = this.view.state.field(shown, false);
        if (st?.tooltip || st?.target) {
          this.view.dispatch({ effects: [show.of(null), mark.of(null)] });
        }
      };
    },
    {
      eventHandlers: {
        mousemove(e) {
          this.move(e);
        },
        mouseleave() {
          this.out();
        },
      },
    },
  );
  return [
    shown,
    pointing,
    Prec.highest(keymap.of([{
      key: "Escape",
      run: (view) => {
        const st = view.state.field(shown);
        if (!st?.tooltip && !st?.target) return false;
        view.plugin(pointing)?.close();
        return true;
      },
    }])),
  ];
}
