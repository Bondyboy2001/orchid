// Per-vault settings for daily notes and the editor. Kept in the
// vault's `.orchid/settings.json` (vaultState.ts); `.obsidian/` is not read.
import { type KeyValueStore, readObject, vaultKey } from "../storage";
import { isRelativePath, trimFolder } from "../attachments";
import { formatDate } from "../dates";
import { isViewMode, type ViewMode } from "./workspace.svelte";

export interface SettingsValues {
  /** Folder daily notes go in ("" = vault root). */
  dailyFolder: string;
  /** Moment-style format of a daily note's path below the folder; `/` makes subfolders. */
  dailyFormat: string;
  /** Keep note text to a comfortable column width. */
  readableLineLength: boolean;
  /** That column's width, in rem. */
  lineLength: number;
  /** Wrap a code block's long lines, rather than scroll the block sideways. */
  wrapCodeLines: boolean;
  /** Show a cell's whole output, rather than scroll it past about 24 lines. */
  expandOutput: boolean;
  rustWarnings: boolean;
  /** Offer names (variables, methods, keywords) as code is typed. */
  codeCompletion: boolean;
  /** Show a floating preview when hovering a link or image (no ⌘/Ctrl needed). */
  hoverPreview: boolean;
  /** The view new tabs open notes in. */
  defaultView: ViewMode;
}

export const DEFAULT_SETTINGS: Readonly<SettingsValues> = Object.freeze({
  dailyFolder: "daily notes",
  dailyFormat: "YYYY-MM-DD",
  readableLineLength: true,
  lineLength: 56,
  wrapCodeLines: true,
  expandOutput: true,
  rustWarnings: true,
  codeCompletion: true,
  hoverPreview: true,
  defaultView: "edit",
});

/** The settings that are on or off. */
type SwitchSetting = { [K in keyof SettingsValues]: SettingsValues[K] extends boolean ? K : never }[keyof SettingsValues];

/** Whether setting `id` is on or off (Settings draws it as a switch). */
export const isSwitch = (id: string): id is SwitchSetting =>
  typeof (DEFAULT_SETTINGS as Readonly<Record<string, unknown>>)[id] === "boolean";

/** The widths Line length goes between, in rem. */
export const LINE_LENGTH = { min: 36, max: 64 } as const;

const clampLength = (n: number) =>
  Number.isFinite(n) ? Math.min(LINE_LENGTH.max, Math.max(LINE_LENGTH.min, Math.round(n))) : DEFAULT_SETTINGS.lineLength;

function normalize(v: SettingsValues): SettingsValues {
  return {
    ...v,
    dailyFolder: trimFolder(v.dailyFolder),
    dailyFormat: v.dailyFormat.trim(),
    lineLength: clampLength(v.lineLength),
    defaultView: isViewMode(v.defaultView) ? v.defaultView : DEFAULT_SETTINGS.defaultView,
  };
}

/** What's wrong with these settings, or null. */
export function validateSettings(values: SettingsValues, now: Date): string | null {
  const v = normalize(values);
  if (v.dailyFolder && !isRelativePath(v.dailyFolder)) return "The daily notes folder must be a folder inside the vault.";
  if (!v.dailyFormat) return "The date format can't be empty.";
  if (!isRelativePath(formatDate(now, v.dailyFormat)))
    return "The date format must give a file name (with optional subfolders), like YYYY-MM-DD.";
  return null;
}

export class Settings {
  values = $state<SettingsValues>({ ...DEFAULT_SETTINGS });
  #storage: KeyValueStore | null;
  #key: string;

  private constructor(storage: KeyValueStore | null, root: string) {
    this.#storage = storage;
    this.#key = vaultKey("settings", root);
  }

  /** This vault's settings; anything missing or broken is the default. */
  static load(storage: KeyValueStore | null, root: string): Settings {
    const settings = new Settings(storage, root);
    const saved = Object.entries(readObject(storage, settings.#key)).filter(
      ([key, value]) => key in DEFAULT_SETTINGS && typeof value === typeof DEFAULT_SETTINGS[key as keyof SettingsValues],
    );
    settings.values = normalize({ ...DEFAULT_SETTINGS, ...Object.fromEntries(saved) });
    return settings;
  }

  /** Validate, apply and remember; returns an error message, or null. */
  save(values: SettingsValues, now: Date): string | null {
    const error = validateSettings(values, now);
    if (error) return error;
    this.values = normalize(values);
    try {
      this.#storage?.setItem(this.#key, JSON.stringify(this.values));
      return null;
    } catch {
      return "Settings are in use but couldn't be saved for next time.";
    }
  }
}
