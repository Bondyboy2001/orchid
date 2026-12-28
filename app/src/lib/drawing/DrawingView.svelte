<script lang="ts">
  // A drawing (`.excalidraw`) in a tab: Excalidraw, a React app, mounted
  // here. It saves as a note does (lib/state/documents): the document's
  // text is the scene as JSON, written 500 ms after a change, and a change
  // on disk loads into the drawing (merged with unsaved strokes).
  // Loaded only when a drawing is first shown (React and Excalidraw are
  // about 2 MB).
  import "./assets";
  import "@excalidraw/excalidraw/index.css";
  import { CaptureUpdateAction, Excalidraw, hashElementsVersion, restoreElements, serializeAsJSON } from "@excalidraw/excalidraw";
  import type { AppState, BinaryFiles, ExcalidrawImperativeAPI, ExcalidrawProps } from "@excalidraw/excalidraw/types";
  import { type Snippet, untrack } from "svelte";
  import { createElement } from "react";
  import { createRoot, type Root } from "react-dom/client";
  import type { Orchid } from "../app.svelte";
  import { displayName, isUrl } from "../paths";
  import { parseScene, type Scene } from "./scene";

  /** `unreadable`: what shows for a file that isn't a drawing (NoteView's notice). */
  let { app, path, focused = false, unreadable }: { app: Orchid; path: string; focused?: boolean; unreadable: Snippet } = $props();

  const doc = $derived(app.docs.get(path));
  let shown = $state<"loading" | "drawing" | "unreadable">("loading");
  /** The file's scene, until Excalidraw has it (then only Excalidraw keeps it). */
  let start: Scene | null = null;

  $effect(() => {
    const d = doc;
    void d.load().then(() => {
      start = d.status === "ready" ? parseScene(d.text()) : null;
      shown = start ? "drawing" : "unreadable";
    });
  });

  /** What a save would change: the elements' versions, the background and
   *  the images (cheap; the JSON is only made when saving). */
  const sceneKey = (elements: Parameters<typeof hashElementsVersion>[0], appState: AppState, files: BinaryFiles) =>
    `${hashElementsVersion(elements)}:${appState.viewBackgroundColor}:${Object.keys(files).length}`;

  function mount(host: HTMLElement) {
    const initialData = start;
    start = null;
    const root: Root = createRoot(host);
    let api: ExcalidrawImperativeAPI | null = null;
    /** The key of the scene as last loaded or reported changed; null
     *  until Excalidraw has loaded the file (its first change report). */
    let known: string | null = null;

    const detach = app.docs.attach(path, {
      getText: () => (api ? serializeAsJSON(api.getSceneElements(), api.getAppState(), api.getFiles(), "local") : doc.loadedText),
      replace(text) {
        const next = parseScene(text);
        if (!next || !api) return;
        api.updateScene({
          elements: restoreElements(next.elements, null),
          appState: next.appState?.viewBackgroundColor ? { viewBackgroundColor: next.appState.viewBackgroundColor } : undefined,
          captureUpdate: CaptureUpdateAction.NEVER,
        });
        api.addFiles(Object.values(next.files));
        known = sceneKey(api.getSceneElementsIncludingDeleted(), api.getAppState(), api.getFiles());
      },
    });

    const props: ExcalidrawProps = {
      excalidrawAPI: (a) => (api = a),
      onChange: (elements, appState, files) => {
        const key = sceneKey(elements, appState, files);
        if (known !== null && key !== known) app.docs.changed(path);
        known = key;
      },
      // A link on a shape: a web page, or a note or file in the vault.
      onLinkOpen: (element, event) => {
        event.preventDefault();
        const target = element.link ?? "";
        void app.follow({ kind: isUrl(target) ? "url" : "wiki", target }, path);
      },
      name: displayName(path),
      autoFocus: untrack(() => focused),
      // Its AI features call Excalidraw's servers.
      aiEnabled: false,
      // Saving is Orchid's: no Open or Save as.
      UIOptions: { canvasActions: { loadScene: false, saveToActiveFile: false, export: false, toggleTheme: null } },
    };
    root.render(createElement(Excalidraw, { ...props, initialData: initialData ?? undefined }));

    return () => {
      detach(); // reads the scene: before Excalidraw goes
      const canvases = host.querySelectorAll("canvas");
      root.unmount();
      // Their memory (32 MB filling the window) goes now, not when WebKit cleans up.
      for (const canvas of canvases) canvas.width = canvas.height = 0;
    };
  }
</script>

{#if shown === "drawing"}
  <div class="drawing" {@attach mount}></div>
{:else if shown === "unreadable"}
  {@render unreadable()}
{/if}

<style>
  .drawing {
    flex: 1;
    min-height: 0;
    position: relative;
  }
  /* Its own UI in the app's interface font and accent. */
  .drawing :global(.excalidraw) {
    --ui-font: var(--font-ui);
    --color-primary: var(--accent);
    --color-primary-darker: var(--accent);
    --color-primary-darkest: var(--accent);
  }
  .drawing :global(.layer-ui__wrapper__footer-right) {
    margin-right: var(--orb-room, 0px);
  }
  /* Labels and controls only: no hints under the toolbar, no key numbers
     on its tools. */
  .drawing :global(.HintViewer),
  .drawing :global(.ToolIcon__keybinding) {
    display: none;
  }
  /* What the eraser and laser trail behind them is drawn on: as big as the
     window (20 MB), so only while there is a trail. */
  .drawing :global(.SVGLayer:not(:has(path[d]:not([d=""])))) {
    display: none;
  }
  /* No Mermaid in drawings (see vite.ts): hide More tools' Generate heading
     and the item under it, Mermaid to Excalidraw (the rest is AI, off). */
  .drawing :global(.App-toolbar__extra-tools-dropdown .dropdown-menu-container > :is(div:not([class]), div:not([class]) + *)) {
    display: none;
  }
</style>
