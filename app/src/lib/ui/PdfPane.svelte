<script lang="ts">
  // A PDF in one of Orchid's panes: the self-contained PDF viewer (lib/pdf),
  // given the vault's file and wired to the rest of Orchid: the pane
  // registry (menu commands, the copilot, quitting, and other panes showing
  // the same PDF), the sidebar's panels, where each PDF was last read, and
  // Ask Copilot on selected text.
  import { onMount, untrack } from "svelte";
  import type { Orchid } from "../app.svelte";
  import { pdfPageLink, pdfQuote } from "../attachments";
  import { displayName, fileName } from "../paths";
  import { errorMessage } from "../primitives/errorMessage";
  import type { PdfHandle, PdfHost } from "../pdf/host";
  import PdfView from "../pdf/PdfView.svelte";
  import { raisePdfNav, showPdfNav } from "../state/pdfNav.svelte";
  import { pdfGeneration, pdfSaveErrors, raisePdf, trackPdf, trackPdfFlush, waitPdfWrite, writePdf } from "../state/pdfPanes";

  /** `focused`: its pane is the active one. `highlight`: just opened in its
   *  tab, so it goes to its last green highlight (`Tab.highlight`);
   *  `onShown` says it has shown. */
  let { app, path, page, highlight = false, onShown, focused = false, active = true }: { app: Orchid; path: string; page?: number; highlight?: boolean; onShown?: () => void; focused?: boolean; active?: boolean } = $props();

  // Read once: showing it again later opens it where it was left.
  const resume = untrack(() => !highlight);
  onMount(() => onShown?.());

  let view = $state<ReturnType<typeof PdfView> | null>(null);
  /** Its handle, kept: the last save, as it closes, comes after `view` is gone. */
  let handle: PdfHandle | null = null;

  const host: PdfHost = {
    get url() {
      const base = app.backend.assetUrl(path);
      const gen = pdfGeneration(path);
      if (!gen || /^(data|blob):/i.test(base)) return base;
      return `${base}${base.includes("?") ? "&" : "?"}v=${gen}`;
    },
    beforeOpen: () => waitPdfWrite(path),
    onFlush: (done) => trackPdfFlush(path, done),
    generation: () => pdfGeneration(path),
    get openRange() {
      const open = app.backend.pdfOpenRange;
      const read = app.backend.pdfReadRange;
      if (!open || !read) return undefined;
      return async (chunkSize: number) => {
        const opened = await open.call(app.backend, path, chunkSize);
        return {
          ...opened,
          read: (begin: number, end: number) => read.call(app.backend, path, begin, end),
        };
      };
    },
    get name() {
      return displayName(path);
    },
    // Range-fetch only the pages being viewed (a 60 MB textbook opens at p. 200
    // without streaming all 60 MB up front; saveDocument() fetches the rest on demand).
    loading: { rangeChunkSize: 262_144, disableAutoFetch: true, disableStream: true },
    // After any write from another pane showing it, which then reloads.
    save: (bytes) =>
      writePdf(path, (handle ??= view!.handle), async () => {
        const written = await bytes();
        if (!written) return null;
        await app.backend.replaceFile(path, written.bytes, written.kept);
        app.docs.userEdited(path);
        return written.bytes;
      }),
    place: { get: () => app.pdfPlaces.get(path), set: (place) => app.pdfPlaces.setSoon(path, place), resume },
    onSaveError: (error) => (error === null ? pdfSaveErrors.delete(path) : pdfSaveErrors.set(path, error)),
    notify: (message) => app.notify(message),
    openExternal: (url) => void app.backend.openExternal(url).catch((e) => app.notify(errorMessage(e))),
    // Read each time the menu shows: "Add to notebook beside" only while a notebook shows in another pane.
    get textActions() {
      const asked = [
        { label: "Ask Copilot", run: () => app.askCopilot() },
        { label: "Explain", run: () => app.explainSelection() },
      ];
      if (!app.notebookBeside) return asked;
      return [...asked, { label: "Add to notebook beside", run: () => app.addExerciseBeside(view?.handle.selection() ?? "") }];
    },
    pageLink: (page) => pdfPageLink(path, page, app.vault.named(fileName(path))),
    quote: (text, page) => pdfQuote(text, pdfPageLink(path, page, app.vault.named(fileName(path)))),
  };

  // Registered under the other view of it, unless this one's pane is the
  // active one; with the PDF in two panes, commands and the sidebar follow
  // the active one.
  $effect(() => {
    const shown = view;
    if (!shown) return;
    handle = shown.handle;
    const offHandle = untrack(() => trackPdf(path, shown.handle, focused));
    const offNav = untrack(() => showPdfNav(path, shown.nav, focused));
    return () => {
      offHandle();
      offNav();
    };
  });
  $effect(() => {
    const shown = view;
    if (focused && shown)
      untrack(() => {
        raisePdf(path, shown.handle);
        raisePdfNav(path, shown.nav);
      });
  });
</script>

<PdfView bind:this={view} {host} {page} {active} {focused} />
