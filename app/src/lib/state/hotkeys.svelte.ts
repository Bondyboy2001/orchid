// Hotkeys: the shortcuts changed from Orchid's own (Settings → Hotkeys). Kept
// with the app, for every vault. A shortcut is its label ("⌥⇧⌘C"): what the
// palette and Settings show, what the window's keys are matched by, and what
// the native menu's accelerator is made from.
import { MAC, otherKey, primaryKey } from "../platform";
import { type KeyValueStore, writeJson } from "../storage";

const KEY = "orchid:hotkeys";

/** Keys a shortcut's last key may be, by `KeyboardEvent.code`, as labelled. */
const PUNCTUATION: Record<string, string> = {
  Backquote: "`",
  Backslash: "\\",
  BracketLeft: "[",
  BracketRight: "]",
  Comma: ",",
  Equal: "=",
  Minus: "-",
  Period: ".",
  Quote: "'",
  Semicolon: ";",
  Slash: "/",
};

/** The macOS menu's and the editor's own: never given to a command. */
const RESERVED = new Set(["⌘Z", "⇧⌘Z", "⌘X", "⌘C", "⌘V", "⌘A", "⌘H", "⌥⌘H", "⌘M", "⌘`"]);

/** The key `code` stands for in a label ("KeyC" is "C"), or null if no
 *  shortcut ends in it. */
function keyOf(code: string): string | null {
  if (/^Key[A-Z]$/.test(code)) return code.slice(3);
  if (/^Digit\d$/.test(code)) return code.slice(5);
  if (/^F([1-9]|1[0-2])$/.test(code)) return code;
  if (code === "Space") return "Space";
  if (code === "ArrowUp") return "↑";
  if (code === "ArrowDown") return "↓";
  return PUNCTUATION[code] ?? null;
}

/** The shortcut a key press makes ("⇧⌘C", "⌃Space"), or null: it needs ⌘
 *  (Ctrl on Linux) and not the other, with a letter, digit, punctuation or
 *  function key; Space may go with any of ⌃ (Mac only), ⌥, ⇧ or ⌘. By the
 *  key's place, so ⌥ and ⇧ (which change the character typed) don't change it. */
export function eventLabel(e: KeyboardEvent): string | null {
  const key = keyOf(e.code);
  // Arrows move the caret (⌘↑ is the editor's): only with ⌥ do they make a shortcut.
  if (!key || ((key === "↑" || key === "↓") && !e.altKey)) return null;
  const ctrl = MAC && e.ctrlKey;
  if (key === "Space" ? (!MAC && e.metaKey) || !(primaryKey(e) || ctrl || e.altKey || e.shiftKey) : !primaryKey(e) || otherKey(e)) return null;
  return `${ctrl ? "⌃" : ""}${e.altKey ? "⌥" : ""}${e.shiftKey ? "⇧" : ""}${primaryKey(e) ? "⌘" : ""}${key}`;
}

function split(label: string): [string, string] {
  const at = label.match(/^[⌃⌥⇧⌘]*/)![0].length;
  return [label.slice(0, at), label.slice(at)];
}

/** A shortcut's keys, as keycaps show them ("⇧⌘F10" is ⇧, ⌘, F10; Ctrl,
 *  Shift, F10 on Linux). */
export function labelKeys(label: string): string[] {
  const [mods, key] = split(label);
  if (MAC) return [...mods, key];
  return [...(mods.includes("⌘") ? ["Ctrl"] : []), ...[...mods].filter((k) => k !== "⌘").map((k) => LINUX_NAMES[k]), key];
}

const LINUX_NAMES: Record<string, string> = { "⌥": "Alt", "⇧": "Shift" };

/** `label` as the platform writes it: "⇧⌘C" on a Mac, "Shift+Ctrl+C" on Linux. */
export const shownLabel = (label: string) => (MAC ? label : labelKeys(label).join("+"));

/** Whether `label` is kept for macOS or the editor's own. */
export const isReserved = (label: string) => RESERVED.has(label);

const ARROWS: Record<string, string> = { "↑": "Up", "↓": "Down" };

/** The native menu's accelerator for `label` ("⌥⌘C" is "CmdOrCtrl+Alt+C"). */
export function accelerator(label: string): string {
  if (!label) return "";
  const [mods, key] = split(label);
  return [mods.includes("⌃") && "Ctrl", mods.includes("⌘") && "CmdOrCtrl", label.includes("⌥") && "Alt", label.includes("⇧") && "Shift", ARROWS[key] ?? key].filter(Boolean).join("+");
}

export class Hotkeys {
  /** Changed shortcuts by command id; "" for none. */
  changed = $state<Record<string, string>>({});
  /** A shortcut is being pressed in Settings: the menu's are held off. */
  recording = $state(false);
  #storage: KeyValueStore | null;

  constructor(storage: KeyValueStore | null) {
    this.#storage = storage;
    try {
      const saved: unknown = JSON.parse(storage?.getItem(KEY) ?? "null");
      if (saved && typeof saved === "object") {
        this.changed = Object.fromEntries(Object.entries(saved).filter(([, v]) => typeof v === "string" && (v === "" || /^[⌃⌥⇧⌘]*⌘.|^[⌃⌥⇧]+Space$/.test(v))));
      }
    } catch {
      // Unreadable: Orchid's own.
    }
  }

  /** Command `id`'s shortcut, or undefined: `given` (Orchid's) unless changed. */
  shortcut(id: string, given: string | undefined): string | undefined {
    const changed = this.changed[id];
    return changed === undefined ? given : changed || undefined;
  }

  /** Give command `id` the shortcut `label` ("" for none). Any other command
   *  with it gives it up; returns that one's id. `defaults`: Orchid's own
   *  shortcuts, by command id. */
  set(id: string, label: string, defaults: Record<string, string | undefined>): string | null {
    const next = { ...this.changed };
    let taken: string | null = null;
    if (label) {
      for (const other of new Set([...Object.keys(defaults), ...Object.keys(next)])) {
        if (other !== id && this.shortcut(other, defaults[other]) === label) {
          taken = other;
          next[other] = "";
        }
      }
    }
    if (label === (defaults[id] ?? "")) delete next[id];
    else next[id] = label;
    // A command given back its own shortcut is no longer changed.
    for (const [other, value] of Object.entries(next)) if (value === (defaults[other] ?? "")) delete next[other];
    this.#save(next);
    return taken;
  }

  /** Command `id` back to Orchid's shortcut (taking it from any other). */
  reset(id: string, defaults: Record<string, string | undefined>): string | null {
    return this.set(id, defaults[id] ?? "", defaults);
  }

  #save(next: Record<string, string>) {
    this.changed = next;
    writeJson(this.#storage, KEY, next);
  }
}
