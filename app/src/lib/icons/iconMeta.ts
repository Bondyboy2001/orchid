// Metadata for file and folder picker icons, kept separate from the SVG
// markup in `pickerIcons.ts` so startup doesn't bundle 18 KB of SVG paths.
export const PICKER_ICON_NAMES = [
  "star", "heart", "bookmark", "flag", "pin", "lightbulb", "sparkles", "target", "trophy", "gift",
  "book", "book-open", "notebook-pen", "graduation-cap", "library", "pencil", "pen-tool", "palette", "brush", "highlighter",
  "code", "terminal", "cpu", "database", "server", "bug", "git-branch", "braces", "calculator", "sigma",
  "atom", "flask-conical", "microscope", "dna", "chart-line", "chart-pie", "chart-bar", "dollar-sign", "wallet", "piggy-bank",
  "briefcase", "building", "house", "store", "shopping-cart", "calendar", "clock", "alarm-clock", "list-todo", "circle-check",
  "archive", "inbox", "lock", "key", "shield", "user", "users", "message-circle", "mail", "phone",
  "globe", "map", "compass", "plane", "car", "music", "camera", "image", "film", "headphones",
  "gamepad-2", "puzzle", "coffee", "utensils", "dumbbell", "leaf", "flower-2", "sun", "moon", "cloud",
  "zap", "flame", "snowflake", "rocket", "anchor", "tag", "link",
] as const;

export type PickerIconName = (typeof PICKER_ICON_NAMES)[number];

const PICKER_ICON_SET: ReadonlySet<string> = new Set(PICKER_ICON_NAMES);

export const isPickerIcon = (name: unknown): name is PickerIconName =>
  typeof name === "string" && PICKER_ICON_SET.has(name);

/** An icon's name as shown: "graduation-cap" → "Graduation cap", "gamepad-2" → "Gamepad". */
export function iconLabel(name: string): string {
  const words = name.replace(/-\d+$/, "").split("-");
  return [words[0][0].toUpperCase() + words[0].slice(1), ...words.slice(1)].join(" ");
}

/** Colours an icon can take, each a theme token (`--icon-<name>` in `app.css`). */
export const ICON_COLORS = ["red", "orange", "yellow", "green", "teal", "blue", "purple", "pink", "grey"] as const;

export type IconColor = (typeof ICON_COLORS)[number];

export const isIconColor = (name: unknown): name is IconColor => ICON_COLORS.includes(name as IconColor);

/** The CSS colour for a picked colour, or undefined for the usual one. */
export const iconColorVar = (color: IconColor | null) => (color ? `var(--icon-${color})` : undefined);
