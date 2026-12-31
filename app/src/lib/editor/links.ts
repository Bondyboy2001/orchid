// Links in the editor: what link is at a position, `[[`, `[[Note#` and
// `#tag` autocomplete, `#tag`s marked, and following links and tags.
import type { Completion, CompletionContext, CompletionSource } from "@codemirror/autocomplete";
import { syntaxTree } from "@codemirror/language";
import { type EditorState, RangeSetBuilder } from "@codemirror/state";
import { Decoration, type DecorationSet, EditorView, keymap, ViewPlugin, type ViewUpdate } from "@codemirror/view";
import type { SyntaxNode } from "@lezer/common";
import { linkTarget } from "../attachments";
import { blockIdOf } from "../noteText";
import type { Backend, SwitchMatch } from "../ipc";
import { byName as nameOrder, displayName, fileName, hrefLink, inFolder, isNote, parentOf } from "../paths";
import { headingSubpath } from "../state/navigation";
import { outlineOf } from "../state/outline";
import { firstSorted } from "../firstSorted";
import { isTagName, TAG_CHAR } from "../tags";
import { isFollowClick } from "../platform";
import { type PreviewKey, previewKey } from "./previewKey";
import { pureWindowScroll, sameOuterViewport } from "./codeWindow";
import { hrefOf, type LinkTarget } from "./linkTarget";
import { NOT_PROSE, within } from "./notProse";

export type { LinkTarget };

/** The link or tag at `pos`, including a cursor touching either end of it. */
export function linkAt(state: EditorState, pos: number): LinkTarget | null {
  const link = linkFrom(state, syntaxTree(state).resolveInner(pos, 1)) ?? linkFrom(state, syntaxTree(state).resolveInner(pos, -1));
  if (link) return link;
  const line = state.doc.lineAt(pos);
  const tag = tagsIn(state, line.from, line.to).find((t) => t.from <= pos && pos <= t.to);
  return tag ? { kind: "tag", target: tag.name } : null;
}

function linkFrom(state: EditorState, start: SyntaxNode): LinkTarget | null {
  for (let n: SyntaxNode | null = start; n; n = n.parent) {
    if (n.name === "WikiLink" || n.name === "Embed") {
      const t = n.getChild("WikiLinkTarget");
      return t ? { kind: n.name === "Embed" ? "embed" : "wiki", target: state.sliceDoc(t.from, t.to) } : null;
    }
    if (n.name === "Link" || n.name === "Autolink" || n.name === "URL") {
      const href = hrefOf(n, (from, to) => state.sliceDoc(from, to));
      if (href !== null) return hrefLink(href);
      if (n.name !== "URL") return null;
    }
  }
  return null;
}

/**
 * Completes `[[` with note names (`![[` also offers attachments). Inserts the
 * bare name when it resolves to the chosen note, otherwise its path.
 * `linksVersion` changes when files come, go or are renamed.
 */
export function wikilinkCompletion(
  backend: Backend,
  notes: () => readonly string[],
  currentPath: () => string | null,
  linksVersion?: () => number,
  recent?: () => readonly string[],
): CompletionSource {
  const byName = notesByName(notes, linksVersion);
  let alphabetical: { version: number; paths: string[] } | undefined;
  function alphabeticalPaths() {
    const version = linksVersion?.();
    if (alphabetical && alphabetical.version === version) return alphabetical.paths;
    const paths = firstSorted(
      (function* () {
        for (const path of notes()) yield { path, label: displayName(path) };
      })(),
      EMPTY_LIMIT,
      (a, b) => nameOrder.compare(a.label, b.label),
    ).map((x) => x.path);
    if (version !== undefined) alphabetical = { version, paths };
    return paths;
  }
  return async (cx) => {
    const m = cx.matchBefore(/\[\[[^\]\n|#[]*$/);
    if (!m) return null;
    const embed = cx.state.sliceDoc(m.from - 1, m.from) === "!";
    const query = m.text.slice(2);
    const from = currentPath() ?? "";
    const type = embed ? "file" : "text";
    const to = linkEnd(cx);
    if (!query.trim()) {
      // Nothing typed: the files opened last first (not this one), then the
      // rest by name.
      const names = byName();
      const first: string[] = [];
      for (const p of recent?.() ?? []) {
        if (p === from) continue;
        if (!embed && (!isNote(p) || !names.get(displayName(p).toLowerCase())?.includes(p))) continue;
        first.push(p);
        if (first.length === EMPTY_LIMIT) break;
      }
      if (first.length >= EMPTY_LIMIT) {
        return { from: m.from + 2, to, options: noteOptions(first, names, from, type), filter: false };
      }
      const need = EMPTY_LIMIT - first.length;
      const shown = new Set(first);
      const restPaths = alphabeticalPaths().filter((path) => !shown.has(path)).slice(0, need);
      const options = [...noteOptions(first, names, from, type), ...noteOptions(restPaths, names, from, type)];
      return { from: m.from + 2, to, options, filter: false };
    }
    const hits = await backend.quickSwitch(query, EMPTY_LIMIT);
    // A note matched by its name and by an alias is offered once.
    let paths = [...new Set(hits.map((x) => x.path))];
    if (!embed) paths = paths.filter(isNote);
    const byFolder = new Set(hits.filter(inFolders).map((x) => x.path));
    const options = noteOptions(paths, byName(), from, type, byFolder);
    return { from: m.from + 2, to, options, filter: false };
  };
}

/** How many names `[[` lists. */
const EMPTY_LIMIT = 30;

/** Whether `hit` matched in its folders, not only its name or alias. */
function inFolders(hit: SwitchMatch): boolean {
  const name = fileName(hit.path);
  return hit.alias === null && hit.ranges.some(([from]) => from < hit.path.length - name.length);
}

/** An option per path, labelled by its name (with its folders when they are
 *  what matched, `byFolder`), applying the link text written in note `from`
 *  and its `]]`. */
function noteOptions(paths: readonly string[], byName: Map<string, string[]>, from: string, type: string, byFolder?: ReadonlySet<string>): Completion[] {
  return paths.map((path) => {
    const name = displayName(path);
    const text = linkTarget(path, from, byName.get(name.toLowerCase()) ?? [path]);
    const label = byFolder?.has(path) ? inFolder(parentOf(path), name) : name;
    return { label, apply: `${text}]]`, type };
  });
}

/** Where a link's completion ends: past the `]]` already after the cursor
 *  (closed as `[[` was typed), so it is replaced rather than doubled and the
 *  cursor ends after the link. */
function linkEnd(cx: CompletionContext): number {
  return cx.state.sliceDoc(cx.pos, cx.pos + 2) === "]]" ? cx.pos + 2 : cx.pos;
}

/** Notes by lowercased name; built again only when `linksVersion` changes
 *  (every time without it), not on every keystroke. */
function notesByName(notes: () => readonly string[], linksVersion?: () => number): () => Map<string, string[]> {
  let built: { version: number; byName: Map<string, string[]> } | null = null;
  return () => {
    const version = linksVersion?.();
    if (built && built.version === version) return built.byName;
    const byName = new Map<string, string[]>();
    for (const p of notes()) {
      const key = displayName(p).toLowerCase();
      const same = byName.get(key);
      if (same) same.push(p);
      else byName.set(key, [p]);
    }
    if (version !== undefined) built = { version, byName };
    return byName;
  };
}

/** Whether every word of `query` is in `text` as typed (its letters
 *  together, any case); a blank query matches everything. */
function hasWords(text: string, query: string): boolean {
  const hay = text.toLowerCase();
  return query.toLowerCase().split(/\s+/).every((w) => hay.includes(w));
}

/**
 * Completes `[[Note#` with that note's headings and `[[Note#^` with its
 * block ids; `[[#` is the note being edited. The note is found as following
 * the link finds it; an open note's text (unsaved edits too) comes from
 * `openText`, others are read once per link typed.
 */
export function headingCompletion(
  backend: Backend,
  currentPath: () => string | null,
  openText?: (path: string) => string | null,
  linksVersion?: () => number,
): CompletionSource {
  let read: {
    key: string;
    path: Promise<string | null>;
    saved?: Promise<string | null>;
    indexedHeadings?: Promise<{ label: string; subpath: string }[] | null>;
  } | null = null;
  let targets: LinkTargets | null = null;
  return async (cx) => {
    const m = cx.matchBefore(/\[\[[^\]\n|#[]*#[^\]\n|#[]*$/);
    if (!m) return null;
    const hash = m.text.indexOf("#");
    const name = m.text.slice(2, hash).trim();
    const query = m.text.slice(hash + 1);
    let text: string | null = null;
    if (!name) text = cx.state.doc.toString();
    else {
      const from = currentPath() ?? "";
      const key = `${m.from}\n${from}\n${name}\n${linksVersion?.()}`;
      if (read?.key !== key) read = { key, path: backend.resolveLink(from, name).then((r) => r?.path ?? null, () => null) };
      const found = read;
      const path = await found.path;
      if (!path || !isNote(path)) return null;
      text = openText?.(path) ?? null;
      // Fast path: for heading completions on closed notes, query the SQLite
      // heading index directly (~15 µs, zero disk I/O and no Lezer parse).
      if (text === null && !query.startsWith("^") && backend.headingsOf) {
        found.indexedHeadings ??= backend.headingsOf(path).then(
          (hs) => hs.map((h) => ({ label: h.text, subpath: headingSubpath(h.text, h.text) })),
          () => null,
        );
        const hs = await found.indexedHeadings;
        if (hs !== null) {
          const options = hs
            .filter((h) => hasWords(h.label, query))
            .map((h) => ({ label: h.label, apply: `${h.subpath}]]`, type: "text" }));
          return { from: m.to - query.length, to: linkEnd(cx), options, filter: false };
        }
      }
      if (text === null) {
        found.saved ??= backend.readNote(path).then((n) => n.text, () => null);
        text = await found.saved;
      }
      if (text === null) return null;
    }
    if (targets?.text !== text) targets = { text };
    const t = targets;
    let options: Completion[];
    if (query.startsWith("^")) {
      t.ids ??= blockIds(text);
      options = t.ids.filter((id) => hasWords(id, query.slice(1))).map((id) => ({ label: `^${id}`, apply: `^${id}]]`, type: "text" }));
    } else {
      t.headings ??= headingTargets(text);
      options = t.headings.filter((h) => hasWords(h.label, query)).map((h) => ({ label: h.label, apply: `${h.subpath}]]`, type: "text" }));
    }
    return { from: m.to - query.length, to: linkEnd(cx), options, filter: false };
  };
}

/** A note's headings (with the subpath linking to each) and block ids,
 *  worked out once per text, not on every key typed after `[[Note#`. */
interface LinkTargets {
  text: string;
  headings?: { label: string; subpath: string }[];
  ids?: string[];
}

const linesOf = (text: string) => text.replace(/\r\n?/g, "\n").split("\n");

function headingTargets(text: string): { label: string; subpath: string }[] {
  const lines = linesOf(text);
  return outlineOf(text).map((h) => ({ label: h.text, subpath: headingSubpath(lines[h.line] ?? "", h.text) }));
}

function blockIds(text: string): string[] {
  return [...new Set(linesOf(text).flatMap((l) => blockIdOf(l)?.id ?? []))];
}

/** Whether a `#` at `at` can start a tag: not in code, math, a link, … */
function tagAllowed(state: EditorState, at: number): boolean {
  return !within(syntaxTree(state), at + 1, -1, NOT_PROSE) && !leftOpen(state.sliceDoc(state.doc.lineAt(at).from, at));
}

/** A `#` after a space or at a line's start, and the name after it. */
const TAG = new RegExp(String.raw`(?<!\S)#(${TAG_CHAR}+)`, "gu");

/** Characters that can start, end, or alter `#tag` eligibility on a line. */
const TAG_SHAPE = /[#`$[\]\\~\n]/;

/** The `#tag`s between `from` and `to` (whole lines): the core's names, where
 *  `tagAllowed` lets one start. */
function tagsIn(state: EditorState, from: number, to: number): { from: number; to: number; name: string }[] {
  const slice = state.sliceDoc(from, to);
  if (!slice.includes("#")) return [];
  const found = [];
  for (const m of slice.matchAll(TAG)) {
    const name = m[1].replace(/\/+$/, "");
    const at = from + m.index;
    if (isTagName(name) && tagAllowed(state, at)) found.push({ from: at, to: at + 1 + name.length, name });
  }
  return found;
}

/** Whether `u` only edited prose lines free of `#` and delimiter characters,
 *  so existing viewport tag marks only need position mapping. */
function tagEditIsPlain(u: ViewUpdate): boolean {
  if (!u.docChanged || u.viewportChanged) return false;
  if (
    syntaxTree(u.state).length < u.view.viewport.to ||
    syntaxTree(u.startState).length < u.view.viewport.to - (u.state.doc.length - u.startState.doc.length)
  ) {
    return false;
  }
  let ok = true;
  u.changes.iterChanges((fromA, toA, fromB, _toB, inserted) => {
    if (!ok) return;
    const deleted = u.startState.sliceDoc(fromA, toA);
    const added = inserted.toString();
    if (TAG_SHAPE.test(deleted) || TAG_SHAPE.test(added)) {
      ok = false;
      return;
    }
    const lineBefore = u.startState.doc.lineAt(fromA);
    if (lineBefore.number === 1 || lineBefore.text.includes("#")) {
      ok = false;
      return;
    }
    const lineAfter = u.state.doc.lineAt(fromB);
    if (lineAfter.text.includes("#")) ok = false;
  });
  return ok;
}

/** A tag being typed, ending at the caret. */
const TAG_BEFORE = new RegExp(String.raw`(?<!\S)#${TAG_CHAR}+$`, "u");

const tagMark = Decoration.mark({ class: "cm-hashtag" });

/** Marks the `#tag`s on screen, for following like links (`followLinks`). */
export const tagMarks = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    lastViewport: { from: number; to: number };
    constructor(view: EditorView) {
      this.decorations = this.build(view);
      this.lastViewport = { from: view.viewport.from, to: view.viewport.to };
    }
    update(u: ViewUpdate) {
      const vp = u.view.viewport;
      const moved = pureWindowScroll(u);
      if (moved !== null && sameOuterViewport(u.state, this.lastViewport, vp, moved)) {
        this.lastViewport = { from: vp.from, to: vp.to };
        return;
      }
      if (tagEditIsPlain(u)) {
        this.decorations = this.decorations.map(u.changes);
        this.lastViewport = { from: vp.from, to: vp.to };
        return;
      }
      if (u.docChanged || u.viewportChanged || syntaxTree(u.startState) !== syntaxTree(u.state)) this.decorations = this.build(u.view);
      this.lastViewport = { from: vp.from, to: vp.to };
    }
    build(view: EditorView) {
      const b = new RangeSetBuilder<Decoration>();
      for (const { from, to } of view.visibleRanges) {
        const lines = { from: view.state.doc.lineAt(from).from, to: view.state.doc.lineAt(to).to };
        // Whole lines are read (a tag needs what's before its `#`); each range adds its own.
        for (const t of tagsIn(view.state, lines.from, lines.to)) if (t.from >= from && t.from < to) b.add(t.from, t.to, tagMark);
      }
      return b.finish();
    }
  },
  { decorations: (p) => p.decorations },
);

/** Whether `before` (a line up to a `#` or `/`) leaves a code span, math or a
 *  link open: the parser sees none of these until they are closed. */
export function leftOpen(before: string): boolean {
  let ticks = 0;
  let dollars = 0;
  let brackets = 0;
  for (let i = 0; i < before.length; i++) {
    const c = before[i];
    if (c === "\\") i++;
    else if (c === "`") ticks++;
    else if (c === "$") dollars++;
    else if (c === "[") brackets++;
    else if (c === "]") brackets = Math.max(0, brackets - 1);
  }
  return ticks % 2 === 1 || dollars % 2 === 1 || brackets > 0;
}

/**
 * Completes `#tag` in body text from the vault's tags, most used first (those
 * starting with what is typed before the rest). The tags are fetched once
 * per tag typed, and again when `linksVersion` changes.
 */
export function tagCompletion(backend: Backend, linksVersion?: () => number): CompletionSource {
  let fetched: { key: string; tags: Promise<string[]> } | null = null;
  return async (cx) => {
    const m = cx.matchBefore(TAG_BEFORE);
    if (!m) return null;
    const at = m.from;
    // `#2024` is no tag.
    if (!isTagName(cx.state.sliceDoc(at + 1, cx.pos)) || !tagAllowed(cx.state, at)) return null;
    const key = `${at}\n${linksVersion?.()}`;
    if (fetched?.key !== key) fetched = { key, tags: backend.tags().then((t) => t.map((x) => x.tag), () => []) };
    const tags = await fetched.tags;
    const query = cx.state.sliceDoc(at + 1, cx.pos).toLowerCase();
    const found = tags.filter((t) => t.toLowerCase().includes(query));
    const first = found.filter((t) => t.toLowerCase().startsWith(query));
    const options = [...first, ...found.filter((t) => !t.toLowerCase().startsWith(query))].map((t) => ({ label: `#${t}`, apply: `#${t}`, type: "text" }));
    return { from: at, options, filter: false };
  };
}

export interface LinkHover {
  link: LinkTarget;
  /** Bounding box of the hovered link in viewport coordinates. */
  rect: DOMRect;
  /** A picture shown in the note, rather than a link. */
  image?: boolean;
  /** True when shown right away with the shorter delay. */
  immediate: boolean;
}

/** What previews the picture `img` shows. */
function imageLink({ dataset }: HTMLElement): LinkTarget {
  const target = dataset.target!;
  if (dataset.markdown === undefined) return { kind: "wiki", target };
  return { kind: /^https?:\/\//i.test(target) ? "url" : "markdown", target };
}

/** Report hovered embedded images and internal links (`wiki` / `markdown` /
 *  `http(s)`) for floating previews only while ⌘ is held. */
export function hoverLinks(onHover: (hover: LinkHover | null) => void, enabled: () => boolean = () => true) {
  let lastKey = "";
  let lastPoint: { x: number; y: number; target: HTMLElement | null } | null = null;
  const clear = () => {
    if (!lastKey) return;
    lastKey = "";
    onHover(null);
  };
  const inspect = (view: EditorView, x: number, y: number, target: HTMLElement | null, held: boolean) => {
    if (!enabled() || !held) {
      clear();
      return;
    }
    // Previewed by referencePreview.ts, though written as links (`[F1.2](#)`).
    if (target?.closest?.("[data-cross-reference], [data-citation], [data-footnote]")) {
      clear();
      return;
    }
    const img = target?.closest?.<HTMLElement>("img.cm-embed-img[data-target]");
    if (img) {
      const link = imageLink(img);
      const key = `image\n${link.target}`;
      if (key === lastKey) return;
      lastKey = key;
      onHover({ link, rect: img.getBoundingClientRect(), image: true, immediate: true });
      return;
    }
    const rendered = target?.closest?.<HTMLElement>(".cm-wikilink, .cm-link") ?? null;
    const pos = view.posAtCoords({ x, y });
    if (pos === null) {
      clear();
      return;
    }
    const line = view.state.doc.lineAt(pos).number;
    const link = linkAt(view.state, pos);
    if (!link || (link.kind !== "wiki" && link.kind !== "markdown" && !(link.kind === "url" && /^https?:\/\//i.test(link.target)))) {
      clear();
      return;
    }
    const key = `${link.kind}\n${link.target}\n${line}`;
    if (key === lastKey) return;
    lastKey = key;
    const coords = view.coordsAtPos(pos);
    const rect = rendered
      ? rendered.getBoundingClientRect()
      : coords
        ? new DOMRect(coords.left, coords.top, Math.max(1, coords.right - coords.left), Math.max(1, coords.bottom - coords.top))
        : new DOMRect(x, y, 1, 1);
    onHover({ link, rect, immediate: true });
  };
  let key: PreviewKey | undefined;
  const keys = ViewPlugin.fromClass(class {
    win: Window;
    key: PreviewKey;
    onKeyDown: (e: KeyboardEvent) => void;
    onBlur: () => void;
    constructor(view: EditorView) {
      this.win = view.dom.ownerDocument.defaultView!;
      this.key = key = previewKey(this.win, () => {
        if (lastPoint) inspect(view, lastPoint.x, lastPoint.y, lastPoint.target, true);
      }, clear);
      this.onKeyDown = (e) => {
        if (e.key === "Escape") clear();
      };
      this.onBlur = () => {
        lastPoint = null;
        clear();
      };
      this.win.addEventListener("keydown", this.onKeyDown, { capture: true });
      this.win.addEventListener("blur", this.onBlur);
    }
    destroy() {
      this.win.removeEventListener("keydown", this.onKeyDown, { capture: true });
      this.key.destroy();
      this.win.removeEventListener("blur", this.onBlur);
    }
  });
  return [
    EditorView.domEventHandlers({
      mousemove(e, view) {
        const target = e.target as HTMLElement | null;
        lastPoint = { x: e.clientX, y: e.clientY, target };
        inspect(view, e.clientX, e.clientY, target, !!key?.moved(e));
        return false;
      },
      mouseleave() {
        lastPoint = null;
        clear();
        return false;
      },
      mousedown() {
        clear();
        return false;
      },
    }),
    keys,
  ];
}

/** Follow links and tags with ⌘-click or ⌘↵. */
export function followLinks(onFollow: (link: LinkTarget, newTab: boolean) => void) {
  return [
    EditorView.domEventHandlers({
      mousedown(e, view) {
        // In frontmatter's box a plain click will do; its text is edited by
        // a click beside the link.
        const boxed = e.button === 0 && !e.shiftKey && !e.altKey &&
          !!(e.target as Element | null)?.closest?.(".cm-frontmatter:not(.cm-frontmatter-raw) :is(.cm-link, .cm-wikilink, .cm-prop-icon)");
        if (!boxed && !isFollowClick(e)) return false;
        const pos = view.posAtCoords({ x: e.clientX, y: e.clientY });
        if (pos === null) return false;
        const link = linkAt(view.state, pos);
        if (!link) return false;
        e.preventDefault();
        onFollow(link, true);
        return true;
      },
    }),
    keymap.of([
      {
        key: "Mod-Enter",
        run: (view) => {
          const head = view.state.selection.main.head;
          const link = linkAt(view.state, head);
          if (!link) return false;
          onFollow(link, false);
          return true;
        },
      },
    ]),
  ];
}
