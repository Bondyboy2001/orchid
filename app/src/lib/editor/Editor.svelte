<script lang="ts">
  // One CodeMirror view on a document. Views showing the same document (split
  // panes) forward their changes to each other; the per-document state is
  // cached so switching tabs keeps the cursor, scroll position and undo history.
  import { isolateHistory } from "@codemirror/commands";
  import { Annotation, EditorState, type StateEffect, type Transaction } from "@codemirror/state";
  import { EditorView } from "@codemirror/view";
  import type { Attached, Doc, Documents } from "../state/documents.svelte";
  import type { ViewMode } from "../state/workspace.svelte";
  import { minimalChange } from "../textChange";
  import { extensionOf } from "../paths";
  import { untrack } from "svelte";
  import { trackEditor } from "./active";
  import { frontmatterEnd } from "../noteText";
  import { hasFoldedCallout } from "../callout";
  import { foldedLines, foldsAtLines, startingFolds } from "./folding";
  import { foldedRanges, forceParsing } from "@codemirror/language";
  import { primeMetrics } from "./heights";
  import { catchUp } from "./catchUp";
  import { seeded } from "./cellsShown";
  import { appEdit } from "./editOrigins";
  import { dispatchFlashing, flashRange } from "./flash";
  import { linksChanged, pastHeadingMark, settle } from "./livePreview";
  import { parsedToEnd, parsedUpTo } from "./syntax";
  import { editorExtensions, type EditorDeps, preloadLanguages, setViewMode, withViewMode } from "./setup";
  import type { TextPlace } from "../state/textPlaces";

  interface Props {
    doc: Doc;
    docs: Documents;
    /** `linksVersion` changes when files come and go: links are restyled. */
    deps: Omit<EditorDeps, "path"> & { linksVersion?: () => number };
    autofocus?: boolean;
    /** Scroll to and place the cursor on this 0-based line (seq changes per request). */
    reveal?: { line: number; seq: number };
    /** Called once a reveal is applied, so it isn't repeated on remount. */
    onRevealed?: () => void;
    /** A source file (code editor) rather than a note (live preview). */
    source?: boolean;
    onRunFile?: (path: string) => void;
    /** How a note is shown: editing, reading or raw view. */
    mode?: ViewMode;
    /** Where the file was left last time (kept across launches): it opens
     *  there, and where it's left now is kept. */
    place?: {
      get(): TextPlace | null;
      set(place: TextPlace): void;
      /** `keep` records a place not yet kept, for when Orchid quits. */
      onQuit(keep: () => void): () => void;
    };
    /** A second view beside the note's own (split view's reading side): it
     *  follows the text but keeps none of the note's state, cursor or place,
     *  and text inserted into the note goes to the other view. */
    mirror?: boolean;
    /** Told of the CodeMirror view as it comes and goes (split view's scroll sync). */
    onView?: (view: EditorView | null) => void;
  }
  let { doc, docs, deps, autofocus = false, reveal, onRevealed, source = false, onRunFile, mode = "edit", place, mirror = false, onView }: Props = $props();

  let host: HTMLDivElement;
  let liveView = $state<EditorView | null>(null);
  let liveDoc = $state<Doc | null>(null);
  let loading = $state(false);
  let revealed = 0;

  type ActiveBinding = {
    onTransactions: (trs: readonly Transaction[], self: EditorView) => void;
    onFocus: () => void;
    onScroll: () => void;
  };
  // Keep the previous Markdown viewport in this pane. Reattaching its DOM
  // skips setState's full plugin and line rebuild on a round trip.
  type Viewport = { view: EditorView; state: EditorState; links: number | undefined; top: number; left: number };
  let previous: Viewport | null = null;
  let outgoing: Viewport | null = null;
  let sharedView: EditorView | null = null;
  let activeBinding: ActiveBinding | null = null;
  $effect(() => () => {
    activeBinding = null;
    previous?.view.destroy();
    previous = outgoing = null;
    sharedView?.destroy();
    sharedView = null;
  });

  /** Where a note opened afresh puts its caret: after any frontmatter, in a
   *  heading's text rather than before its `#`s. */
  function startOfNote(text: string) {
    const from = frontmatterEnd(text);
    return pastHeadingMark(text.slice(from), from);
  }

  $effect(() => {
    const view = liveView;
    if (!view || liveDoc !== doc || !reveal || reveal.seq === revealed) return;
    revealed = reveal.seq;
    const line = view.state.doc.line(Math.min(reveal.line + 1, view.state.doc.lines));
    // In a note, into a heading's text, with the heading still drawn as one.
    const caret = source ? line.from + line.text.length - line.text.trimStart().length : pastHeadingMark(line.text, line.from);
    const effects = [EditorView.scrollIntoView(line.from, { y: "center" }), ...(source ? [] : [settle.of(null)])];
    if (line.to > line.from) {
      flashRange(view, line.from, line.to, effects, { anchor: caret });
    } else {
      view.dispatch({ selection: { anchor: caret }, effects });
    }
    view.focus();
    onRevealed?.();
  });

  let shown: ViewMode = untrack(() => mode);

  $effect(() => {
    const [view, next] = [liveView, mode];
    if (!view || source || next === shown) return;
    shown = next;
    setViewMode(view, next);
    if (next !== "read" && autofocus) view.focus();
  });

  // Files added, removed or renamed: links to them may have (un)resolved.
  let seenLinksVersion = untrack(() => deps.linksVersion?.());
  $effect(() => {
    const next = deps.linksVersion?.();
    if (next === seenLinksVersion) return;
    seenLinksVersion = next;
    untrack(() => liveView)?.dispatch({ effects: linksChanged.of(null) });
  });

  const docExt = $derived(extensionOf(doc.path).toLowerCase());

  $effect(() => {
    const current = doc;
    const isSource = source;
    const ext = docExt;
    let view: EditorView | null = null;
    let detach = () => {};
    let binding: ActiveBinding | null = null;
    let cancelled = false;
    // Where it's left, kept a moment after scrolling or moving the cursor
    // stops (and as it closes).
    let placeTimer = 0;
    /** It has moved since last kept: true until it's read, which waits for a
     *  frame after the timer (Orchid may quit, or the note close, before it). */
    let placeMoved = false;
    let placeKept: TextPlace | null = null;
    /** Putting the page back where it was left (`holdPlace`): where it is
     *  meanwhile isn't kept, or each launch would move the place a little. */
    let stopHolding: (() => void) | null = null;
    const notePlace = () => {
      if (stopHolding || !view || !place || !view.dom.isConnected) return;
      const top = view.scrollDOM.getBoundingClientRect().top - view.documentTop;
      const block = view.lineBlockAtHeight(Math.max(0, top));
      const { anchor, head } = view.state.selection.main;
      placeKept = {
        line: view.state.doc.lineAt(block.from).number,
        offset: Math.max(0, Math.round(top - block.top)),
        anchor,
        head,
        folds: foldedLines(view.state),
      };
    };
    const keepPlaceNow = () => {
      if (!placeMoved) return;
      placeMoved = false;
      clearTimeout(placeTimer);
      notePlace();
      if (placeKept) place?.set(placeKept);
    };
    /** Keep `offset` px down the line at `pos` at the top of the screen until
     *  the page is used or HOLD_MS pass. The heights it's first placed by are
     *  guesses: lines and cells' outputs drawn after that change them. */
    const holdPlace = (v: EditorView, pos: number, offset: number, placed: () => void) => {
      let frame = 0;
      let since = 0;
      const used = ["wheel", "pointerdown", "touchstart", "keydown"] as const;
      const stop = () => {
        cancelAnimationFrame(frame);
        for (const type of used) window.removeEventListener(type, stop, true);
        stopHolding = null;
      };
      stopHolding = stop;
      for (const type of used) window.addEventListener(type, stop, { capture: true, passive: true });
      /** Never past the line's height as known so far: a cell's first line or
       *  a long paragraph can be guessed shorter than `offset`, and with the
       *  page beyond it, it would never be drawn, nor its height corrected. */
      const off = () => {
        const line = v.lineBlockAt(pos);
        return v.documentTop + line.top + Math.min(offset, Math.max(0, line.height - 1)) - v.scrollDOM.getBoundingClientRect().top;
      };
      const move = (by: number) => {
        if (Math.abs(by) >= 0.5) v.scrollDOM.scrollTop += by;
      };
      const next = () => {
        if (since && performance.now() - since > HOLD_MS) return stop();
        if (since) {
          // Not in CodeMirror's measuring: it moves the page for changed
          // heights itself, and both at once would move it twice as far.
          v.elementAtHeight(0); // measures now, if that's waiting
          move(off());
        }
        frame = requestAnimationFrame(next);
      };
      v.requestMeasure({
        read: off,
        write: (by) => {
          if (stopHolding === stop) {
            move(by);
            // Before anything is painted: the rest of the way down a line
            // that was guessed too short, now that it can be measured.
            queueMicrotask(() => {
              for (let i = 0; i < 3 && stopHolding === stop; i++) {
                v.requestMeasure();
                v.elementAtHeight(0); // measures now
                const by = off();
                if (Math.abs(by) < 1) break;
                move(by);
              }
            });
          }
          placed();
          since = performance.now();
        },
      });
      frame = requestAnimationFrame(next);
    };
    /** Read in CodeMirror's own measuring, deferred until typing/scrolling pauses
     *  so keystrokes and scroll frames never force layout reads. */
    const placeMeasure = {};
    /** Tell the outline which line is first on screen, unless the cursor
     *  shows too: then it goes by that. */
    let topTimer = 0;
    const topMeasure = {};
    const noteTop = () => {
      topTimer ||= window.setTimeout(() => {
        topTimer = 0;
        view?.requestMeasure({
          key: topMeasure,
          read: (v) => {
            const box = v.scrollDOM.getBoundingClientRect();
            const top = box.top - v.documentTop;
            const caret = v.lineBlockAt(v.state.selection.main.head);
            const showing = caret.bottom > top && caret.top < top + box.height;
            // A little down the page: a heading a line or two below the edge is the one being read.
            return showing ? null : v.state.doc.lineAt(v.lineBlockAtHeight(Math.max(0, top + 48)).from).number - 1;
          },
          write: (line) => {
            if (!cancelled) current.topLine = line;
          },
        });
      }, TOP_MS);
    };
    const keepPlace = () => {
      placeMoved = true;
      clearTimeout(placeTimer);
      placeTimer = window.setTimeout(() => {
        view?.requestMeasure({
          key: placeMeasure,
          read: () => {
            if (!placeMoved) return; // kept already, as it closed
            placeMoved = false;
            notePlace();
            if (placeKept) place?.set(placeKept);
            // Kept with the place, for a leave whose cleanup finds the
            // view already out of the page (its scrollTop cleared).
            if (view) scrollCache.set(current, view.scrollSnapshot());
          },
        });
      }, PLACE_MS);
    };

    const mountReady = (cachedEntry: CachedState | undefined, sourceExt?: typeof import("./sourceSetup").sourceExtensions) => {
      if (cancelled || current.status === "error") return;
      let cached = cachedEntry?.state;
      let scrollTo = cached && scrollCache.get(current);
      // Changed while no editor showed it: the change is applied to the
      // cached state, so undo, the cursor and the scroll position survive.
      // When revision matches (or detachedText is the exact same CM6 Text rope),
      // skip flattening the document string twice.
      const unchanged = cached && (cachedEntry!.revision === current.revision || current.detachedText === cached.doc);
      const text = unchanged ? "" : current.text();
      const caught = cached && !unchanged ? catchUp(cached, text) : null;
      if (cached && caught) {
        cached = caught.state;
        scrollTo = scrollTo?.map(caught.changes);
      }
      shown = untrack(() => mode);
      let state: EditorState;
      // Not open since launch: where it was left last time, if known.
      const left = cached || mirror ? null : untrack(() => place?.get() ?? null);
      let leftAt: { pos: number; offset: number } | null = null;
      if (left && !scrollTo) {
        leftAt = { pos: lineStartIn(text, left.line), offset: left.offset };
      }
      // Cached, but its scroll snapshot was lost (its view was already out
      // of the page when it was left): fall back to where it was left,
      // kept by the debounced place. Only the scroll — the cached
      // selection is the later one and stands.
      if (!leftAt && !scrollTo && cached && !mirror) {
        const saved = untrack(() => place?.get() ?? null);
        if (saved) {
          const line = Math.min(saved.line, cached.doc.lines);
          leftAt = { pos: cached.doc.line(line).from, offset: saved.offset };
        }
      }
      if (!cached) {
        const end = text.length;
        const currentDeps = untrack(() => deps);
        state = EditorState.create({
          doc: text,
          selection: left ? { anchor: Math.min(left.anchor, end), head: Math.min(left.head, end) } : { anchor: isSource ? 0 : startOfNote(text) },
          extensions: isSource
            ? sourceExt!(
                () => current.path,
                { backend: currentDeps.backend, files: currentDeps.files, enabled: () => currentDeps.codeCompletion?.() ?? true },
                untrack(() => onRunFile),
              )
            : editorExtensions({ ...currentDeps, path: () => current.path }, shown),
        });
        // Parse synchronously through the initial viewport (or the whole file
        // only when saved folds or folded `[!type]-` callouts need the tail);
        // CodeMirror's background parser finishes the rest without blocking open.
        const kept = left?.folds;
        const needFull = !!kept?.length || (!isSource && hasFoldedCallout(text));
        if (needFull) state = parsedToEnd(state, 40);
        else if (!isSource) state = parsedUpTo(state, (leftAt?.pos ?? 0) + 8000, 20);
        state = seeded(state);
        // Folded as it was left; a note never left yet, its `[!type]-` callouts.
        // Before the view, so it scrolls to the place in the folded note.
        let folds: StateEffect<unknown>[] = [];
        if (kept) folds = foldsAtLines(state, kept);
        else if (!isSource) folds = startingFolds(state, text);
        if (folds.length) state = state.update({ effects: folds }).state;
      } else state = isSource ? cached : withViewMode(cached, shown);

      const attached: Attached = {
        getText: () => view!.state.doc.toString(),
        getSnapshot: () => view!.state.doc,
        replace: (next, options) => {
          const v = view;
          if (!v) return;
          const change = minimalChange(v.state.doc.toString(), next);
          if (!change) return;
          // An app edit: cells find their blocks again by code (see cells.ts).
          // Its own undo step (a restore, a lint, a reload from disk), never
          // joined to typing or to another such edit just before it.
          const annotations = [fromSibling.of(true), appEdit.of(true), isolateHistory.of("full")];
          if (options?.flash) dispatchFlashing(v, change, { annotations }, !!options.reveal && !v.hasFocus);
          else v.dispatch({ changes: change, annotations });
        },
        // Like typing: one undo step, reported (and mirrored) as a user edit.
        insert: mirror ? undefined : (inserted) => {
          const v = view;
          if (!v) return;
          v.dispatch({
            ...v.state.replaceSelection(inserted),
            scrollIntoView: true,
            userEvent: "input",
            annotations: isolateHistory.of("full"), // typing right after is a separate undo
          });
          v.focus();
        },
        focusedAt: 0,
      };

      binding = {
        onTransactions: (trs, self) => {
          // The text or the cursor moved on: so may the page.
          if (trs.some((tr) => tr.docChanged || tr.selection || tr.scrollIntoView)) stopHolding?.();
          self.update(trs);
          if (!mirror && trs.some((tr) => tr.selection || (tr.docChanged && !tr.annotation(fromSibling)) || foldedRanges(tr.state) !== foldedRanges(tr.startState))) {
            current.cursorLine = self.state.doc.lineAt(self.state.selection.main.head).number - 1;
            current.selected = !self.state.selection.main.empty;
            current.topLine = null;
            keepPlace();
          }
          for (const tr of trs) {
            if (!tr.docChanged || tr.annotation(fromSibling)) continue;
            docs.changed(current.path, !tr.annotation(appEdit));
            for (const other of siblings(current)) {
              if (other !== self) other.dispatch({ changes: tr.changes, annotations: fromSibling.of(true) });
            }
          }
        },
        onFocus: () => {
          attached.focusedAt = performance.now();
        },
        onScroll: () => {
          if (!mirror && view) {
            keepPlace();
            noteTop();
          }
        },
      };
      const warm = previous;
      previous = null;
      if (outgoing) {
        sharedView!.dom.remove();
        previous = outgoing;
        outgoing = null;
        sharedView = null;
      }
      let v: EditorView;
      if (warm && warm.state === state && warm.view.state === state && warm.links === seenLinksVersion) {
        sharedView?.destroy();
        sharedView = v = warm.view;
        host.append(v.dom);
        v.scrollDOM.scrollTop = warm.top;
        v.scrollDOM.scrollLeft = warm.left;
        v.requestMeasure();
      } else if (sharedView || warm) {
        // Both before the recycled editor is back on the page: there, each
        // would first lay out the note it showed last.
        if (!cached) primeMetrics(host);
        const recycled = sharedView ? null : warm!.view;
        if (sharedView) warm?.view.destroy();
        else sharedView = recycled;
        v = sharedView!;
        v.setState(state);
        if (recycled) host.append(v.dom);
        if (scrollTo) v.dispatch({ effects: scrollTo });
        else if (!leftAt && !recycled) v.scrollDOM.scrollTop = 0;
        v.requestMeasure();
      } else {
        // The sizes its drawn blocks' heights are guessed in (heights.ts).
        primeMetrics(host);
        v = new EditorView({
          state,
          // Back where it was scrolled to (tab switches, Go back / forward).
          scrollTo,
          parent: host,
          dispatchTransactions: (trs: readonly Transaction[], self: EditorView) => {
            if (self === sharedView && activeBinding) activeBinding.onTransactions(trs, self);
            else self.update(trs);
          },
        });
        v.contentDOM.addEventListener("focus", () => v === sharedView && activeBinding?.onFocus());
        v.scrollDOM.addEventListener("scroll", () => v === sharedView && activeBinding?.onScroll(), { passive: true });
        sharedView = v;
      }
      activeBinding = binding;
      // Where it was left, to the pixel, before the first paint (CodeMirror
      // then keeps that line in place as it measures the lines above).
      // Not scrollIntoView: that lines up the line's text, a few px below
      // its top, so another line could end up first on screen.
      const wantFocus = untrack(() => autofocus) && shown !== "read";
      if (leftAt) {
        holdPlace(v, leftAt.pos, leftAt.offset, () => {
          // Focus after scroll restores so `focus()` doesn't force a separate
          // synchronous WebKit layout pass before `requestMeasure`.
          if (wantFocus && !cancelled && v.dom.isConnected) v.contentDOM.focus({ preventScroll: true });
        });
      }
      view = v;
      liveView = v;
      liveDoc = current;
      loading = false;
      untrack(() => onView)?.(v);
      siblings(current).add(v);
      const untrackEditor = mirror ? () => {} : trackEditor(v, () => current.path);
      const forgetQuit = mirror ? undefined : untrack(() => place?.onQuit(keepPlaceNow));
      const detachDoc = docs.attach(current.path, attached);
      detach = () => {
        untrackEditor();
        forgetQuit?.();
        detachDoc();
      };
      if (wantFocus) {
        // Shown now, not when Svelte next draws: a hidden element takes no focus.
        host.classList.remove("loading");
        if (!leftAt) v.focus();
      }
    };

    const mountWithDeps = (cached: CachedState | undefined) => {
      let languages: Promise<unknown> | null = null;
      if (!cached) {
        if (isSource) {
          languages = preloadLanguages("", current.path, true, 80);
        } else {
          const fullText = current.text();
          const left = mirror ? null : untrack(() => place?.get() ?? null);
          const startPos = left ? lineStartIn(fullText, left.line) : 0;
          const sliceStart = Math.max(0, startPos - 1024);
          const sliceEnd = Math.min(fullText.length, startPos + 8192);
          const slice = sliceStart === 0 && sliceEnd === fullText.length ? fullText : fullText.slice(sliceStart, sliceEnd);
          // For large notes/notebooks, mount the editor immediately and let
          // code-block grammars load in the background so `parsedUpTo` doesn't
          // synchronously run nested language parsers over hundreds of off-screen blocks.
          if (fullText.length > 40_000) {
            // Colour what's on screen once they have: CodeMirror's own parser
            // waits 500 ms first in WebKit, which has no requestIdleCallback.
            void preloadLanguages(slice, current.path, false)?.then(() => {
              if (!cancelled && view) forceParsing(view, view.viewport.to, 50);
            });
          } else {
            languages = preloadLanguages(slice, current.path, false, 80);
          }
          if (slice.length < fullText.length) {
            const pathForTail = current.path;
            const preloadTail = () => {
              if (!cancelled) void preloadLanguages(fullText, pathForTail, false, 400);
            };
            setTimeout(() => {
              if (cancelled) return;
              if (typeof requestIdleCallback === "function") requestIdleCallback(preloadTail, { timeout: 1200 });
              else preloadTail();
            }, 600);
          }
        }
      }
      const needSource = !cached && isSource && !sourceSetup.value;
      if (!languages && !needSource) {
        mountReady(cached, !cached && isSource ? sourceSetup.value! : undefined);
      } else {
        loading = true;
        void Promise.all([languages, needSource ? sourceSetup.load() : null]).then(([, sourceExt]) => {
          if (!cancelled) mountReady(cached, sourceExt ?? sourceSetup.value);
        });
      }
    };

    // Fast path: when the doc is already loaded and needs no async language
    // imports, swap EditorState synchronously with zero blank frames. Untracked
    // so $state read while creating the view (e.g. notebook cells) never tears
    // down and remounts the editor mid-edit.
    if (untrack(() => current.status === "ready")) {
      untrack(() => mountWithDeps(mirror ? undefined : cacheGet(current)));
    } else {
      loading = true;
      void current.load().then(() => {
        if (cancelled || current.status === "error") return;
        mountWithDeps(mirror ? undefined : cacheGet(current));
      });
    }

    return () => {
      cancelled = true;
      if (activeBinding === binding) activeBinding = null;
      if (!view) return;
      // Kept as it was last seen: by now it may be out of the page.
      clearTimeout(topTimer);
      keepPlaceNow();
      stopHolding?.();
      liveView = null;
      liveDoc = null;
      untrack(() => onView)?.(null);
      if (!mirror) {
        // Out of the page by now, the scroller's scrollTop has been
        // cleared, so a snapshot taken here would point at the top: keep
        // the one the debounced keepPlace took while still mounted.
        if (view.dom.isConnected) scrollCache.set(current, view.scrollSnapshot());
        if (view === sharedView && view.dom.isConnected && !isSource && ext === ".md" &&
            !view.composing && !view.dom.querySelector(".cm-panels, .cm-tooltip, iframe, video, audio")) {
          outgoing = { view, state: view.state, links: seenLinksVersion, top: view.scrollDOM.scrollTop, left: view.scrollDOM.scrollLeft };
        }
        cacheSet(current, { state: view.state, revision: current.revision, ext });
      }
      siblings(current).delete(view);
      detach();
    };
  });
</script>

<script module lang="ts">
  import { lazy } from "../lazy";

  const sourceSetup = lazy(() => import("./sourceSetup").then((m) => m.sourceExtensions));
  /** Changes coming from another view (or a reload) of the same document. */
  const fromSibling = Annotation.define<boolean>();
  /** How long scrolling or the cursor rests before where it is is kept. */
  const PLACE_MS = 250;
  const TOP_MS = 80;
  /** How long a file just opened is held where it was left, as it's drawn. */
  const HOLD_MS = 1500;
  /** A saved line beyond the current file lands on its last line. */
  function lineStartIn(text: string, n: number): number {
    let at = 0;
    for (let i = 1; i < n; i++) {
      const end = text.indexOf("\n", at);
      if (end < 0) break;
      at = end + 1;
    }
    return at;
  }
  /** Cached states are what let a reopened note keep its undo history,
   *  cursor and parsed tree — but each one costs several times the note's
   *  text in memory, so without a bound a long session retains every note
   *  ever opened. The cache keeps the most recent few dozen: revisiting an
   *  older note still loads instantly, it just starts without undo history.
   *  (A Map, not a WeakMap: eviction is by recency, and a dead document's
   *  entry ages out instead of pinning anything.) */
  type CachedState = { state: EditorState; revision: number; ext: string };
  const STATE_CACHE_MAX = 24;
  const stateCache = new Map<Doc, CachedState>();
  const cacheGet = (doc: Doc): CachedState | undefined => {
    const entry = stateCache.get(doc);
    if (!entry) return undefined;
    if (entry.ext !== extensionOf(doc.path).toLowerCase()) {
      stateCache.delete(doc);
      scrollCache.delete(doc);
      return undefined;
    }
    stateCache.delete(doc);
    stateCache.set(doc, entry);
    return entry;
  };
  const cacheSet = (doc: Doc, entry: CachedState) => {
    stateCache.delete(doc);
    stateCache.set(doc, entry);
    while (stateCache.size > STATE_CACHE_MAX) stateCache.delete(stateCache.keys().next().value!);
  };
  export function forgetEditorState(doc: Doc) {
    stateCache.delete(doc);
    scrollCache.delete(doc);
  }
  /** Drop all cached CodeMirror editor states (e.g. when switching or closing a vault). */
  export function clearEditorStateCache() {
    stateCache.clear();
  }
  const scrollCache = new WeakMap<Doc, StateEffect<unknown>>();
  const open = new WeakMap<Doc, Set<EditorView>>();
  function siblings(doc: Doc): Set<EditorView> {
    let set = open.get(doc);
    if (!set) {
      set = new Set();
      open.set(doc, set);
    }
    return set;
  }
</script>

<div class="editor" class:loading bind:this={host} data-path={doc.path}></div>

<style>
  .editor {
    height: 100%;
    overflow: hidden;
  }
  .editor.loading {
    visibility: hidden;
  }
</style>
