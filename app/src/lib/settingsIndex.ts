// The settings Settings shows, by tab, and the search across them. No DOM.
import { matchScore } from "./state/palette.svelte";

interface Row {
  id: string;
  label: string;
  /** Other words people search for it by. */
  keywords: string;
}

interface Tab<R> {
  id: "editor" | "appearance" | "copilot" | "vaults" | "hotkeys" | "system";
  title: string;
  icon: "pencil" | "contrast" | "sparkles" | "files" | "keyboard" | "settings";
  /** Its colour (`data-hue`, app.css). */
  hue: string;
  /** Tab-level search keywords for custom sections (vaults, hotkeys, system, snippets). */
  keywords?: string;
  rows: readonly R[];
}

const TABS = [
  {
    id: "editor",
    hue: "note",
    title: "Editor",
    icon: "pencil",
    rows: [
      { id: "defaultView", label: "Default view", keywords: "editing reading raw mode tab" },
      { id: "readableLineLength", label: "Readable line length", keywords: "width column wide" },
      { id: "lineLength", label: "Line length", keywords: "width column wide narrow readable measure" },
      { id: "wrapCodeLines", label: "Wrap lines in code blocks", keywords: "wrap long lines codeblock scroll sideways horizontal" },
      { id: "codeCompletion", label: "Code completion", keywords: "autocomplete complete tab suggestions names variables methods intellisense codeblock cell notebook" },
      { id: "hoverPreview", label: "Hover preview", keywords: "hover link image preview popover card popup option alt modifier" },
      { id: "rustWarnings", label: "Show Rust warnings in code blocks", keywords: "rustc compiler cargo lint cell notebook output" },
      { id: "expandOutput", label: "Expand cell output", keywords: "output result printed long tall height size scroll cell run codeblock notebook" },
    ],
  },
  {
    id: "appearance",
    hue: "notebook",
    title: "Appearance",
    icon: "contrast",
    rows: [
      { id: "theme", label: "Theme", keywords: "look colours colors style palette file colours dark obsidian neovim" },
      { id: "matchSystem", label: "Match system", keywords: "theme light dark mode automatic macos appearance night" },
      { id: "lightTheme", label: "Light theme", keywords: "look colours colors day mode" },
      { id: "darkTheme", label: "Dark theme", keywords: "look colours colors night mode" },
      { id: "zoom", label: "Zoom", keywords: "zoom in out bigger smaller larger scale window whole percent page" },
      { id: "defaultZoom", label: "Default zoom", keywords: "zoom reset start actual size 100 percent scale window page" },
      { id: "interfaceFont", label: "Interface font", keywords: "typeface app sidebar menus ui serif" },
      { id: "fileFont", label: "Text font", keywords: "typeface note text editor serif file markdown" },
      { id: "codeFont", label: "Code font", keywords: "typeface monospace mono codeblock block inline" },
      { id: "interfaceSize", label: "Interface font size", keywords: "app sidebar menus ui bigger smaller larger scale" },
      { id: "fileSize", label: "Text font size", keywords: "text size bigger smaller larger scale note editor file markdown code" },
    ],
  },
  // Custom tabs/sections searchable via tab keywords.
  { id: "copilot", hue: "copilot", title: "Copilot", icon: "sparkles", keywords: "default model reasoning effort agent chat", rows: [] },
  { id: "vaults", hue: "data", title: "Vaults", icon: "files", keywords: "vault open add remove forget", rows: [] },
  { id: "hotkeys", hue: "code", title: "Hotkeys", icon: "keyboard", keywords: "shortcut", rows: [] },
  {
    id: "system",
    hue: "other",
    title: "System",
    icon: "settings",
    keywords: "diagnostics tools tooling kernels compilers toolchains python jupyter typst latex julia r rust go zig swift haskell ocaml lean kotlin java scala csharp dotnet bun duckdb ruby perl lua manim git version bug report copy",
    rows: [],
  },
] as const satisfies readonly Tab<Row>[];

export type SettingRow = Row & { id: (typeof TABS)[number]["rows"][number]["id"] };
export type SettingsTab = Tab<SettingRow>;
export const SETTINGS_TABS: readonly SettingsTab[] = TABS;

/** Whether a custom section matches `query` (all words present in its tab title/keywords + optional extra). */
export function matchesSection(id: SettingsTab["id"], query: string, extra = ""): boolean {
  if (!query.trim()) return false;
  const tab = SETTINGS_TABS.find((t) => t.id === id);
  return matchScore(query, `${tab?.title ?? ""} ${tab?.keywords ?? ""} ${extra}`) !== null;
}

/** The rows `query` finds, by tab, in order: every word must be in the row's
 *  label, its keywords or its tab's title. A blank query finds nothing. */
export function searchSettings(query: string): { tab: SettingsTab; rows: readonly SettingRow[] }[] {
  if (!query.trim()) return [];
  return SETTINGS_TABS.map((tab) => ({
    tab,
    rows: tab.rows.filter((row) => matchScore(query, `${tab.title} ${row.label} ${row.keywords}`) !== null),
  })).filter((found) => found.rows.length > 0);
}
