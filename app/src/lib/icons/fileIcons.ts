// The icon each row of the file tree shows: the file format's own logo where
// there is one (Markdown, PDF, Python, …), so a folder of mixed files is quick
// to scan.
import type { FileKind } from "@orchid/shared/gen/FileKind";
import { extensionOf, fileName, isCopilotTab, isDrawing, isJupyter, isLanguage, isMarkdown, isNotebook, isParquet, isPdf, isTabular, isTerminal, isVirtualTab, isWebTab, showsWebsite } from "../paths";
import { SOURCE_KINDS } from "../sourceKinds";
import type { IconName } from "./icons";
import { CORE_LOGO_BY_EXTENSION, type LogoName } from "../ui/fileLogos";

/** A logo in its own colours, or one of the app's line icons in a tone. */
export type FileIcon = { logo: LogoName } | { icon: IconName; tone: Tone };
type Tone = "drawing" | "notebook" | "language" | "base" | "other";

let extraByExt: Record<string, LogoName> | null = null;
let extraByName: Record<string, LogoName> | null = null;
let loadingExtra: Promise<void> | null = null;
const listeners = new Set<() => void>();

export function onExtraFileLogosLoaded(listener: () => void): () => void {
  if (extraByExt) return () => {};
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function loadExtraFileLogos(): Promise<void> {
  if (extraByExt) return Promise.resolve();
  return (loadingExtra ??= import("../ui/fileLogosExtra").then(
    (m) => {
      extraByExt = m.EXTRA_LOGO_BY_EXTENSION;
      extraByName = m.EXTRA_LOGO_BY_NAME;
      for (const listener of listeners) listener();
      listeners.clear();
    },
    () => {
      loadingExtra = null;
    },
  ));
}

export function fileIcon(path: string, kind: FileKind, expanded: boolean): FileIcon {
  if (isTerminal(path)) return { icon: "terminal", tone: "other" };
  if (isCopilotTab(path)) return { icon: "sparkles", tone: "other" };
  if (isWebTab(path)) return { icon: "globe", tone: "other" };
  if (kind === "folder") return { logo: expanded ? "folder-open" : "folder" };
  if (showsWebsite(path)) return { icon: "globe", tone: "other" };
  const ext = extensionOf(path).toLowerCase().slice(1);
  // Excalidraw's, Obsidian's and Orchid's own formats have no logo in the set.
  if (isDrawing(path)) return { icon: "drawing", tone: "drawing" };
  if (isNotebook(path)) return { icon: "notebook", tone: "notebook" };
  if (isLanguage(path)) return { icon: "languages", tone: "language" };
  if (ext === "base") return { icon: "table", tone: "base" };
  let logo = ext ? CORE_LOGO_BY_EXTENSION[ext] : undefined;
  if (!logo) {
    if (extraByExt && extraByName) {
      logo = (ext && extraByExt[ext]) || extraByName[fileName(path).toLowerCase()];
    } else {
      void loadExtraFileLogos();
    }
  }
  return logo ? { logo } : { icon: "file", tone: "other" };
}

const SOURCE = new Set(SOURCE_KINDS.filter((k) => k.ext !== "txt").map((k) => `.${k.ext}`));

/** What the themes colour a file by (`data-hue`, app.css);
 *  undefined for what isn't a file (the terminal, the copilot, a web page). */
export function fileHue(path: string | null | undefined): "note" | "notebook" | "language" | "pdf" | "data" | "code" | "other" | "copilot" | undefined {
  if (path && isCopilotTab(path)) return "copilot";
  if (!path || isVirtualTab(path)) return undefined;
  if (isNotebook(path) || isJupyter(path)) return "notebook";
  if (isLanguage(path)) return "language";
  if (isMarkdown(path)) return "note";
  if (isPdf(path)) return "pdf";
  if (isTabular(path) || isParquet(path)) return "data";
  return SOURCE.has(extensionOf(path).toLowerCase()) ? "code" : "other";
}
