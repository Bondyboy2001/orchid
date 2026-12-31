<script lang="ts">
  // One tab's content: the editor for notes and source files, a viewer for
  // images and PDFs, Excalidraw for drawings, or a notice for other files.
  // HTML and SVG are source here, edited as text with their page beside them,
  // as a Typst or LaTeX file's pages are.
  // Right-click the editor for its menu.
  import type { Orchid } from "../app.svelte";
  import type { TextPlace } from "../state/textPlaces";
  import { untrack } from "svelte";
  import type { EditorView } from "@codemirror/view";
  import { editorBundle, loadEditor, loadNotebook, notebookBundleLoaded, type EditorBundle } from "../editor/loader";
  import { embedAt, withoutEmbed, type Embed } from "../editor/embeds";
  import type { TableMenuActions } from "../table/TableMenuItems.svelte";
  import ContextMenu from "../primitives/ContextMenu.svelte";
  import { CLIPBOARD_FAILED, runMenuItem } from "../primitives/menu";
  import SplitView from "./SplitView.svelte";
  import type { LinkTarget } from "../editor/links";
  import type { PastedImage } from "../editor/paste";
  import { isTauri } from "@tauri-apps/api/core";
  import { displayName, HUGE_PAGE, isDrawing, isHiddenPdfPath, isHtml, isImage as isImagePath, isJupyter, isLanguage, isNote as isNotePath, isNotebook, isPage, isParquet, isPdf, isTabular, isText, isTypeset, isWriting } from "../paths";
  import { errorMessage } from "../primitives/errorMessage";
  import type { Tab } from "../state/workspace.svelte";
  import { watchInk } from "../imageInk";
  import { focusKeptElsewhere } from "./keepsFocus";
  import type { SourcePlace } from "../ipc/backend";
  import { loadPdfPane } from "./pdfLoader";
  import { lazyComponent } from "../lazy.svelte";

  const csvView = lazyComponent(() => import("../table/CsvView.svelte"));
  const jupyterView = lazyComponent(() => import("./JupyterView.svelte"));
  const pagePreview = lazyComponent(() => import("./PagePreview.svelte"));
  const typesetPreviewView = lazyComponent(() => import("./TypesetPreview.svelte"));
  const leanEnglish = lazyComponent(() => import("./LeanEnglish.svelte"));
  const runPanel = lazyComponent(() => import("./RunPanel.svelte"));
  const notebookStatus = lazyComponent(() => import("./NotebookStatus.svelte"));
  const parquetView = lazyComponent(() => import("../table/ParquetView.svelte"));
  const drawingView = lazyComponent(() => import("../drawing/DrawingView.svelte"));
  const languageView = lazyComponent(() => import("../language/LanguageView.svelte"));
  const pdfPaneView = lazyComponent(loadPdfPane);

  let { app, tab, focused, active = true }: { app: Orchid; tab: Tab; focused: boolean; active?: boolean } = $props();
  const path = $derived(tab.path);
  const kind = $derived(app.vault.kind(path));
  const isNote = $derived(isNotePath(path));
  const isImage = $derived(isImagePath(path));
  const doc = $derived(isText(path) ? app.docs.get(path) : null);
  // Opened to be named (⌘N): the tab's name box takes focus, not the text.
  // Read now: the box clears this as it takes focus, which can be before the
  // editor is ready to ask.
  const titleFirst = untrack(() => app.ui.editTitle?.path === path);
  // Re-made by a rename the user left the name box for another control to
  // make, or opened while the user types elsewhere (the copilot following
  // its agent's edits): focus stays where they are.
  const focusElsewhere = $derived(
    untrack(
      () =>
        (app.renamedJustNow(path) && document.activeElement?.closest(".note") === null) ||
        focusKeptElsewhere(),
    ),
  );
  $effect(() => {
    void path;
    menu = null;
  });
  const deps = $derived({
    backend: app.backend,
    notes: () => app.vault.notes(),
    files: () => app.vault.files(),
    recent: () => app.recentFiles.paths,
    onFollow: (link: LinkTarget) => void app.follow(link, path),
    onHoverLink: (hover: import("../editor/links").LinkHover | null) => app.hoverLink(hover, path),
    onPasteImages: (images: PastedImage[]) => void app.pasteImages(path, images).catch((e) => app.notify(errorMessage(e))),
    aster: isNote && isTauri() ? {
      save: app.backend.pasteAsterFigures.bind(app.backend),
      notify: (message: string) => app.notify(message),
    } : undefined,
    resolves: (from: string, target: string, markdown: boolean) => app.vault.resolves(from, target, markdown),
    linksVersion: () => app.vault.linksVersion,
    filesVersion: () => app.vault.filesVersion,
    openText: (p: string) => app.docs.openText(p),
    cells: isNote ? app.notebooks : undefined,
    askCopilot: app.askAboutCode.bind(app),
    chooseLanguage: app.chooseBlockLanguage.bind(app),
    codeCompletion: () => app.settings.values.codeCompletion,
    hoverPreview: () => app.settings.values.hoverPreview,
  });

  function runFile(path: string) {
    void app.runFile(path).catch((e) => app.notify(errorMessage(e)));
  }

  /** Where the file was left, kept across launches (it opens there again).
   *  The editor keeps it as it goes, when this view's deriveds are gone and
   *  the tab may show another file: by the path last shown here. */
  let shown = untrack(() => tab.path);
  $effect.pre(() => {
    shown = path;
  });
  const place = {
    get: () => app.textPlaces.get(shown),
    set: (at: TextPlace) => app.textPlaces.setSoon(shown, at),
    onQuit: (keep: () => void) => app.onQuitKeep(keep),
  };

  /** An embedded image right-clicked: its editor, the embed, and its text. */
  type ImageHit = { view: EditorView; embed: Embed; source: string };
  /** The right-click menu; `image` when it was on an embedded image, `table` on a Markdown table. */
  let menu = $state<{ x: number; y: number; image: ImageHit | null; table: TableMenuActions | null; heading: string | null } | null>(null);
  const readable = $derived(app.settings.values.readableLineLength);
  // Only Markdown has views: a notebook's cells stay editable, as in Pluto,
  // so a tab left in another view shows the editing view.
  // A locked note shows reading view.
  const mode = $derived(isNotebook(path) ? "edit" : app.workspace.viewOf(tab));
  const reading = $derived(isNote && mode === "read");
  /** Split view: this view on the left, reading view on the right. */
  const split = $derived(isNote && !isNotebook(path) && app.workspace.splitOf(tab));
  let editingView = $state.raw<EditorView | null>(null);
  let readingView = $state.raw<EditorView | null>(null);
  let ed = $state.raw<EditorBundle | null>(editorBundle());
  let nbReady = $state(untrack(() => !isNotebook(tab.path) || (notebookBundleLoaded() && app.notebooks.isRestored(tab.path))));
  let pdfAllowed = $state(untrack(() => focused || !isPdf(tab.path)));
  $effect(() => {
    if (pdfAllowed || !isPdf(path)) return;
    if (focused) {
      pdfAllowed = true;
      return;
    }
    let cancelled = false;
    const raf = requestAnimationFrame(() => {
      if (!cancelled) setTimeout(() => { if (!cancelled) pdfAllowed = true; }, 0);
    });
    return () => {
      cancelled = true;
      cancelAnimationFrame(raf);
    };
  });
  $effect(() => {
    if (!ed && doc && !isLanguage(path) && !(isTabular(path) && mode !== "raw") && !(isJupyter(path) && mode !== "raw")) {
      void loadEditor().then((m) => (ed = m));
    }
  });
  $effect(() => {
    const p = path;
    if (!isNotebook(p)) {
      nbReady = true;
      return;
    }
    if (notebookBundleLoaded() && app.notebooks.isRestored(p)) {
      nbReady = true;
      return;
    }
    nbReady = false;
    let cancelled = false;
    void Promise.all([loadNotebook(), app.notebooks.ensureRestored(p)]).then(() => {
      if (!cancelled) nbReady = true;
    });
    return () => {
      cancelled = true;
    };
  });
  $effect(() => {
    if (split && editingView && readingView) {
      const a = editingView;
      const b = readingView;
      let stop = () => {};
      let cancelled = false;
      void import("../editor/scrollSync").then(({ syncScroll }) => {
        if (!cancelled) stop = syncScroll(a, b);
      });
      return () => {
        cancelled = true;
        stop();
      };
    }
  });
  /** Where a note is read, its words looked up with a click if it's in a language being learned. */
  const readIn = $derived(app.learning && isNote && !isNotebook(path) ? (split ? readingView : reading ? editingView : null) : null);
  $effect(() => {
    if (readIn || isLanguage(path) || (app.learning && isWriting(path))) void app.loadLanguages();
  });
  $effect(() => {
    if (readIn && doc?.status === "ready") return app.languages?.read(path, readIn);
  });
  $effect(() => {
    const [at, view] = [path, readIn];
    if (view) return () => app.languages?.leave(at);
  });
  /** Where a language being learned is written, its corrections shown. */
  const writeIn = $derived(app.learning && isWriting(path) && !reading ? editingView : null);
  $effect(() => {
    if (writeIn && doc?.status === "ready") return app.languages?.writing.show(path, writeIn);
  });
  // Code lines change height as they start or stop wrapping.
  let lastWrapCodeLines = untrack(() => app.settings.values.wrapCodeLines);
  $effect(() => {
    const wrap = app.settings.values.wrapCodeLines;
    if (wrap === lastWrapCodeLines) return;
    lastWrapCodeLines = wrap;
    untrack(() => {
      const bundle = ed;
      if (!bundle) return;
      const views = [editingView, readingView].filter((v): v is EditorView => v !== null);
      for (const view of views) bundle.remeasureLines(view);
    });
  });
  const output = $derived(app.runs.get(path));
  $effect(() => app.runs.prepare(path));
  /** A Lean file in English, shown beside it once asked for. */
  const english = $derived(app.runs.english.get(path));
  $effect(() => {
    if (!english && doc?.baseHash && app.englishShown.get(path)) app.runs.english.read(path, doc.baseHash);
  });
  /** A manim file's scenes, shown beside it once rendered. */
  const scene = $derived(output?.kind === "scene");
  /** A huge HTML file opens as its page alone, no editor (⇧⌘E shows the source). */
  const previewOnly = $derived.by(() => {
    void doc?.baseHash;
    return !!doc && isHtml(path) && mode !== "raw" && doc.loadedText.length > HUGE_PAGE;
  });
  /** A Typst or LaTeX file's pages, an HTML or SVG file's page, a Lean file's
   *  English, or a manim file's scenes, beside its editor. */
  const beside = $derived(isTypeset(path) || isPage(path) || scene || english !== null);

  /** A Typst or LaTeX file's pages, to show a spot of the text on. */
  let typesetPreview = $state<{ reveal: (line: number, offset: number) => Promise<void>; pdfBytes: () => Uint8Array | null } | null>(null);

  /** The preview beside the text, opened in the default browser: an HTML or
   *  SVG page as saved, Typst or LaTeX pages as last compiled, or a manim
   *  file's rendered scenes. */
  async function openInBrowser() {
    try {
      if (isPage(path)) {
        await app.backend.openInBrowser({ page: path });
      } else if (isTypeset(path)) {
        const pdf = typesetPreview?.pdfBytes();
        if (!pdf) return app.notify("No pages to open yet");
        await app.backend.openInBrowser({ path, pdf });
      } else if (output?.kind === "scene") {
        if (!output.media.length) return app.notify("No scenes to open yet");
        for (const m of output.media) await app.backend.openInBrowser({ media: m.path });
      }
    } catch (e) {
      app.notify(errorMessage(e));
    }
  }

  /** A click in a Typst or LaTeX file: the pages beside scroll to where the
   *  caret's spot shows and mark it. A drag or double-click that selects
   *  text leaves them be. */
  function showInPreview(e: MouseEvent) {
    const view = editingView;
    if (e.altKey || !view || !typesetPreview) return;
    const caret = view.state.selection.main;
    if (caret.empty) void typesetPreview.reveal(view.state.doc.lineAt(caret.head).number, caret.head);
  }

  /** A click on a Typst or LaTeX file's page: its text, at the spot it shows
   *  (or the word clicked, on the line), flashed for a moment. */
  async function showInText(spot: SourcePlace, word: string | null) {
    const view = editingView;
    const bundle = ed ?? await loadEditor();
    if (!view) return;
    const { spotInLine } = await import("./typesetSync");
    const line = view.state.doc.line(Math.min(Math.max(spot.line, 1), view.state.doc.lines));
    const at = spotInLine(line.text, spot.column, word);
    view.dispatch({ selection: { anchor: line.from + at.caret } });
    bundle.flashRange(view, line.from + at.from, line.from + at.to, [bundle.EditorView.scrollIntoView(line.from + at.caret, { y: "nearest", yMargin: 80 })]);
    view.focus();
  }

  function openMenu(e: MouseEvent) {
    e.preventDefault();
    menu = { x: e.clientX, y: e.clientY, image: imageAt(e.target), table: ed?.tableMenuAt(e.target) ?? null, heading: headingAt(e) };
  }

  /** The text of the heading right-clicked in the editor, if it was one. */
  function headingAt(e: MouseEvent): string | null {
    const view = editingView;
    if (!view || !ed || app.pdfBeside === null || !isNotePath(path) || !(e.target instanceof Node) || !view.dom.contains(e.target)) return null;
    const pos = view.posAtCoords({ x: e.clientX, y: e.clientY });
    if (pos === null) return null;
    const line = view.state.doc.lineAt(pos).number - 1;
    return ed.headingTextAt(view.state.doc.toString(), line, true);
  }

  /** The embed an image in the editor shows, if `el` is one. */
  function imageAt(el: EventTarget | null): ImageHit | null {
    const img = el instanceof HTMLElement ? el.closest("img.cm-embed-img") : null;
    const cm = img?.closest<HTMLElement>(".cm-editor");
    const view = cm ? (editingView?.dom === cm ? editingView : readingView?.dom === cm ? readingView : null) : null;
    if (!img || !view) return null;
    const pos = view.posAtDOM(img);
    const line = view.state.doc.lineAt(pos);
    const found = embedAt(line.text, pos - line.from);
    if (!found) return null;
    const embed = { ...found, from: line.from + found.from, to: line.from + found.to };
    return { view, embed, source: line.text.slice(found.from, found.to) };
  }

  function deleteImage(image: ImageHit) {
    closeMenu();
    const { view, embed } = image;
    const remove = () => {
      // The text may have moved on while the dialog was open: find it again.
      const text = view.state.doc.toString();
      const at = text.slice(embed.from, embed.to) === image.source ? embed.from : text.indexOf(image.source);
      if (at < 0) return;
      view.dispatch({ changes: { ...withoutEmbed(text, at, at + image.source.length), insert: "" } });
    };
    app.deleteImage(path, embed, remove).catch((e) => app.notify(errorMessage(e)));
  }

  /** Run a menu item on the editor, which has its focus back. */
  function run(action: () => unknown) {
    runMenuItem(closeMenu, action, () => app.notify(CLIPBOARD_FAILED));
  }

  const closeMenu = () => (menu = null);

  async function paste() {
    const text = await navigator.clipboard.readText();
    if (text) app.docs.insert(path, text);
  }
</script>

{#snippet cantShow()}
  <div class="notice">
    <p>{displayName(path)} can't be shown in Orchid.</p>
  </div>
{/snippet}

<div class="note" class:wide={!readable} class:reading class:unwrapped-code={!app.settings.values.wrapCodeLines} class:capped-output={!app.settings.values.expandOutput} style:--measure={readable ? `${app.settings.values.lineLength}rem` : undefined}>
  {#if doc}
    {#if doc.status === "error"}
      <div class="notice">
        <p>Could not open {displayName(path)}: {doc.error}</p>
        <button class="button" onclick={() => void doc.retry()}>Try again</button>
      </div>
    {:else if isLanguage(path)}
      {#if app.languages && languageView.value}{@const LanguageView = languageView.value}<LanguageView {app} languages={app.languages} {path} {focused} />{/if}
    {:else if isTabular(path) && mode !== "raw"}
      {#if csvView.value}{@const CsvView = csvView.value}<CsvView {app} {path} {doc} {focused} />{/if}
    {:else if isJupyter(path) && mode !== "raw"}
      {#if jupyterView.value}{@const JupyterView = jupyterView.value}<JupyterView {app} {path} {doc} />{/if}
    {:else}
      <div class="editor-host" role="presentation" oncontextmenu={openMenu}>
        {#snippet text()}
          <div class="text" onclick={showInPreview} role="presentation">
            {#if ed && nbReady}
              {@const Editor = ed.Editor}
              <Editor {doc} docs={app.docs} {deps} {place} source={!isNote} onRunFile={runFile} {mode} autofocus={focused && !(isNote && titleFirst) && !focusElsewhere} reveal={tab.reveal} onRevealed={() => app.workspace.revealed(tab)} onView={(v) => (editingView = v)} />
            {/if}
          </div>
        {/snippet}
        {#snippet readingSide()}
          {#if ed && nbReady}
            {@const Editor = ed.Editor}
            <Editor {doc} docs={app.docs} {deps} mode="read" mirror onView={(v) => (readingView = v)} />
          {/if}
        {/snippet}
        {#snippet previewSide()}
          <div class="fill" oncontextmenu={(e) => e.stopPropagation()} role="presentation">
            {#if isPage(path)}
              {#if app.copilotPlace.shownPreview !== path}
                {#if pagePreview.value}{@const PagePreview = pagePreview.value}<PagePreview {app} {path} saved={doc.baseHash} />{/if}
              {/if}
            {:else if isTypeset(path)}
              {#if typesetPreviewView.value}{@const TypesetPreview = typesetPreviewView.value}<TypesetPreview bind:this={typesetPreview} {app} {path} {doc} onLine={(line) => app.workspace.reveal(tab, line - 1)} onSpot={showInText} />{/if}
            {:else if english}
              {#if leanEnglish.value}{@const LeanEnglish = leanEnglish.value}<LeanEnglish {app} {path} reading={english} saved={doc.baseHash} onLine={(line) => app.workspace.reveal(tab, line - 1)} />{/if}
            {:else if output}
              {#if runPanel.value}{@const RunPanel = runPanel.value}<RunPanel {app} {path} run={output} saved={doc.baseHash} />{/if}
            {/if}
          </div>
        {/snippet}
        {#if previewOnly}
          {@render previewSide()}
        {:else}
          <SplitView main={text} aside={split ? readingSide : beside ? previewSide : null} kind={split ? "reading" : isPage(path) || isTypeset(path) ? "typeset" : english ? "english" : "scene"} onOpen={!split && beside && !english ? openInBrowser : null} />
        {/if}
      </div>
      {#if output && !scene}{#if runPanel.value}{@const RunPanel = runPanel.value}<RunPanel {app} {path} run={output} saved={doc.baseHash} />{/if}{/if}
      {#if isNotebook(path) && mode !== "raw"}
        {#if notebookStatus.value}{@const NotebookStatus = notebookStatus.value}<NotebookStatus {app} {path} />{/if}
      {/if}
    {/if}
  {:else if isImage && kind}
    <div class="media"><img src={app.backend.assetUrl(path)} alt={path} use:watchInk /></div>
  {:else if isParquet(path) && kind}
    {#if parquetView.value}{@const ParquetView = parquetView.value}<ParquetView {app} {path} {focused} />{/if}
  {:else if isPdf(path) && kind}
    <!-- `tab.page`: opened from a link to a page (`[[file.pdf#page=3]]`). -->
    {#if pdfAllowed && pdfPaneView.value}{@const PdfPane = pdfPaneView.value}<PdfPane {app} {path} page={tab.page} highlight={tab.highlight} onShown={() => app.workspace.highlighted(tab)} {focused} {active} />{/if}
  {:else if isPdf(path) && isHiddenPdfPath(path)}
    <!-- Companion PDF metadata is still loading on restore. -->
  {:else if isDrawing(path) && kind}
    {#if drawingView.value}{@const DrawingView = drawingView.value}<DrawingView {app} {path} {focused} unreadable={cantShow} />{/if}
  {:else}
    {@render cantShow()}
  {/if}
</div>

{#if menu}
  {@const table = menu.table}
  {@const tableCopy = table?.copy}
  <ContextMenu x={menu.x} y={menu.y} label="Editor" onclose={closeMenu}>
    {#if app.hasSelection(path)}
      <button role="menuitem" tabindex="-1" onclick={() => run(() => app.askCopilot())}>Ask Copilot</button>
      <button role="menuitem" tabindex="-1" onclick={() => run(() => app.explainSelection())}>Explain</button>
      {@const learnt = app.languages?.languageOf(path)}
      {@const view = editingView}
      {#if learnt && view}<button role="menuitem" tabindex="-1" onclick={() => run(() => app.languages?.lookUpSelected(learnt, view))}>Look up in {learnt.name}</button>{/if}
      <div class="menu-sep" role="separator"></div>
    {/if}
    {#if !reading}<button role="menuitem" tabindex="-1" onclick={() => run(() => document.execCommand("cut"))}>Cut</button>{/if}
    <button role="menuitem" tabindex="-1" onclick={() => run(() => (tableCopy ? tableCopy() : document.execCommand("copy")))}>Copy</button>
    {#if !reading}<button role="menuitem" tabindex="-1" onclick={() => run(paste)}>Paste</button>{/if}
    {#if table}
      <button role="menuitem" tabindex="-1" onclick={() => run(() => table.selectAll())}>Select all cells</button>
      {#await import("../table/TableMenuItems.svelte") then { default: TableMenuItems }}<TableMenuItems actions={table} {run} showClipboard={false} />{/await}
    {/if}
    {#if menu.heading !== null && app.pdfBeside}
      {@const heading = menu.heading}
      <div class="menu-sep" role="separator"></div>
      <button role="menuitem" tabindex="-1" onclick={() => run(() => app.showInPdfBeside(heading))}>Show in PDF beside</button>
    {/if}
    {#if menu.image}
      {@const image = menu.image}
      <div class="menu-sep" role="separator"></div>
      <button role="menuitem" tabindex="-1" class="danger" onclick={() => deleteImage(image)}>Delete image</button>
    {/if}
  </ContextMenu>
{/if}

<style>
  .note {
    position: relative;
    height: 100%;
    display: flex;
    flex-direction: column;
    min-height: 0;
  }
  .editor-host {
    flex: 1;
    min-height: 0;
  }
  /* Each fills its side of the split (SplitView.svelte). */
  .text {
    height: 100%;
  }
  .fill {
    height: 100%;
    display: flex;
    flex-direction: column;
  }
  /* Readable line length off: the text uses the full width, and no more:
     code that doesn't wrap runs on inside its block, which scrolls sideways,
     rather than widening the note. */
  .wide {
    --measure: 100%;
  }
  .notice {
    color: var(--fg-muted);
    padding: 2rem;
    text-align: center;
  }
  .media {
    overflow: auto;
    padding: 1.5rem;
    text-align: center;
  }
  .media img {
    max-width: 100%;
  }
</style>
