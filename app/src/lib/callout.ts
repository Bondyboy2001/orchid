// Obsidian callouts, `> [!type] Title` on a quote's first line, as notes and
// copilot replies show them: a box in the type's colour, its title in a
// tinted band with the type's icon. A `-` after the type starts it folded,
// a `+` (or nothing) open.

/** A callout's colour: one of the theme's `--icon-…` tokens. */
export type CalloutHue = "blue" | "teal" | "green" | "yellow" | "orange" | "red" | "purple" | "pink" | "grey";

/** Lucide icons (24×24, stroked), as SVG path data. */
const TABLE = ["M5 3h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2Z", "M3 9h18M3 15h18M10 9v12"];
const IMAGE = [
  "M5 3h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2Z",
  "M10 8a2 2 0 1 1-4 0 2 2 0 0 1 4 0Z", "m21 15-4-4a2 2 0 0 0-3 0L4.5 21",
];
const PENCIL = ["M21.174 6.812a1 1 0 0 0-3.986-3.987L3.842 16.174a2 2 0 0 0-.5.83l-1.321 4.352a.5.5 0 0 0 .623.622l4.353-1.32a2 2 0 0 0 .83-.497z", "m15 5 4 4"];
const CLIPBOARD = [
  "M9 2h6a1 1 0 0 1 1 1v2a1 1 0 0 1-1 1H9a1 1 0 0 1-1-1V3a1 1 0 0 1 1-1z",
  "M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2",
  "M12 11h4", "M12 16h4", "M8 11h.01", "M8 16h.01",
];
const CIRCLE = "M2 12a10 10 0 1 0 20 0a10 10 0 1 0-20 0";
const INFO = [CIRCLE, "M12 16v-4", "M12 8h.01"];
const CIRCLE_CHECK = [CIRCLE, "m9 12 2 2 4-4"];
const FLAME = ["M12 3q1 4 4 6.5t3 5.5a1 1 0 0 1-14 0 5 5 0 0 1 1-3 1 1 0 0 0 5 0c0-2-1.5-3-1.5-5q0-2 2.5-4"];
const CHECK = ["M20 6 9 17l-5-5"];
const HELP = [CIRCLE, "M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3", "M12 17h.01"];
const ALERT = ["m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3", "M12 9v4", "M12 17h.01"];
const X = ["M18 6 6 18", "m6 6 12 12"];
const ZAP = ["M4 14a1 1 0 0 1-.78-1.63l9.9-10.2a.5.5 0 0 1 .86.46l-1.92 6.02A1 1 0 0 0 13 10h7a1 1 0 0 1 .78 1.63l-9.9 10.2a.5.5 0 0 1-.86-.46l1.92-6.02A1 1 0 0 0 11 14z"];
const BUG = [
  "M12 20v-9", "M14 7a4 4 0 0 1 4 4v3a6 6 0 0 1-12 0v-3a4 4 0 0 1 4-4z", "M14.12 3.88 16 2", "M21 21a4 4 0 0 0-3.81-4",
  "M21 5a4 4 0 0 1-3.55 3.97", "M22 13h-4", "M3 21a4 4 0 0 1 3.81-4", "M3 5a4 4 0 0 0 3.55 3.97", "M6 13H2", "m8 2 1.88 1.88", "M9 7.13V6a3 3 0 1 1 6 0v1.13",
];
const QUOTE = [
  "M16 3a2 2 0 0 0-2 2v6a2 2 0 0 0 2 2 1 1 0 0 1 1 1v1a2 2 0 0 1-2 2 1 1 0 0 0-1 1v2a1 1 0 0 0 1 1 6 6 0 0 0 6-6V5a2 2 0 0 0-2-2z",
  "M5 3a2 2 0 0 0-2 2v6a2 2 0 0 0 2 2 1 1 0 0 1 1 1v1a2 2 0 0 1-2 2 1 1 0 0 0-1 1v2a1 1 0 0 0 1 1 6 6 0 0 0 6-6V5a2 2 0 0 0-2-2z",
];
const BOOK_OPEN = [
  "M12 7v14",
  "M3 18a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h5a4 4 0 0 1 4 4 4 4 0 0 1 4-4h5a1 1 0 0 1 1 1v13a1 1 0 0 1-1 1h-6a3 3 0 0 0-3 3 3 3 0 0 0-3-3z",
];
const SIGMA = ["M18 7V5a1 1 0 0 0-1-1H6.5a.5.5 0 0 0-.4.8l4.5 6a2 2 0 0 1 0 2.4l-4.5 6a.5.5 0 0 0 .4.8H17a1 1 0 0 0 1-1v-2"];
const LAYERS = [
  "M12.83 2.18a2 2 0 0 0-1.66 0L2.6 6.08a1 1 0 0 0 0 1.83l8.58 3.91a2 2 0 0 0 1.66 0l8.58-3.9a1 1 0 0 0 0-1.83z",
  "M2 12a1 1 0 0 0 .58.91l8.6 3.91a2 2 0 0 0 1.65 0l8.58-3.9A1 1 0 0 0 22 12",
  "M2 17a1 1 0 0 0 .58.91l8.6 3.91a2 2 0 0 0 1.65 0l8.58-3.9A1 1 0 0 0 22 17",
];
const CORNER_DOWN_RIGHT = ["m15 10 5 5-5 5", "M4 4v7a4 4 0 0 0 4 4h12"];
const COMPASS = [CIRCLE, "m16.24 7.76-1.804 5.411a2 2 0 0 1-1.265 1.265L7.76 16.24l1.804-5.411a2 2 0 0 1 1.265-1.265z"];
const ANCHOR = ["M12 22V8", "M5 12H2a10 10 0 0 0 20 0h-3", "M12 2a3 3 0 1 0 0 6 3 3 0 1 0 0-6"];
const FLASK = [
  "M14 2v6a2 2 0 0 0 .245.96l5.51 10.08A2 2 0 0 1 18 22H6a2 2 0 0 1-1.755-2.96l5.51-10.08A2 2 0 0 0 10 8V2",
  "M6.453 15h11.094", "M8.5 2h7",
];
const SQUARE_CHECK = ["M5 3h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2z", "m9 12 2 2 4-4"];
const MESSAGE_SQUARE = ["M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"];
const GRADUATION_CAP = [
  "M21.42 10.922a1 1 0 0 0-.019-1.838L12.83 5.18a2 2 0 0 0-1.66 0L2.6 9.08a1 1 0 0 0 0 1.832l8.57 3.908a2 2 0 0 0 1.66 0z",
  "M22 10v6", "M6 12.5V16a6 3 0 0 0 12 0v-3.5",
];
const TERMINAL = ["m4 17 6-6-6-6", "M12 19h8"];

/** Each type's colour and icon, and the types that share them, as Obsidian has them plus math/textbook boxes. */
const KINDS: { types: string[]; hue: CalloutHue; icon: string[] }[] = [
  { types: ["note"], hue: "blue", icon: PENCIL },
  { types: ["abstract", "summary", "tldr"], hue: "teal", icon: CLIPBOARD },
  { types: ["info"], hue: "blue", icon: INFO },
  { types: ["todo"], hue: "blue", icon: CIRCLE_CHECK },
  { types: ["tip", "hint", "important"], hue: "teal", icon: FLAME },
  { types: ["success", "check", "done"], hue: "green", icon: CHECK },
  { types: ["question", "help", "faq"], hue: "orange", icon: HELP },
  { types: ["warning", "caution", "attention"], hue: "orange", icon: ALERT },
  { types: ["failure", "fail", "missing"], hue: "red", icon: X },
  { types: ["danger", "error"], hue: "red", icon: ZAP },
  { types: ["bug"], hue: "red", icon: BUG },
  { types: ["example", "ex"], hue: "green", icon: FLASK },
  { types: ["quote", "cite"], hue: "grey", icon: QUOTE },
  { types: ["table"], hue: "blue", icon: TABLE },
  { types: ["figure"], hue: "blue", icon: IMAGE },
  { types: ["definition", "def"], hue: "teal", icon: BOOK_OPEN },
  { types: ["theorem", "thm"], hue: "purple", icon: SIGMA },
  { types: ["lemma", "lem"], hue: "blue", icon: LAYERS },
  { types: ["corollary", "cor"], hue: "pink", icon: CORNER_DOWN_RIGHT },
  { types: ["proposition", "prop"], hue: "yellow", icon: COMPASS },
  { types: ["axiom", "postulate", "assumption"], hue: "red", icon: ANCHOR },
  { types: ["proof"], hue: "grey", icon: SQUARE_CHECK },
  { types: ["remark", "observation"], hue: "grey", icon: MESSAGE_SQUARE },
  { types: ["exercise", "problem"], hue: "orange", icon: GRADUATION_CAP },
  { types: ["algorithm", "alg"], hue: "teal", icon: TERMINAL },
];
const BY_TYPE = new Map(KINDS.flatMap((k) => k.types.map((t) => [t, k] as const)));

interface Callout {
  type: string;
  /** Its own title, or the type's name. */
  title: string;
  /** Whether the title was written (not the type's name standing in). */
  titled: boolean;
  hue: CalloutHue;
  /** The type's icon, as SVG path data (a type Obsidian doesn't know is a note). */
  icon: string[];
  /** Whether it starts folded (`[!type]-`). */
  folded: boolean;
  /** Quote nesting depth (1 for `> [!type]`, 2 for `> > [!type]`, …). */
  depth: number;
  /** Where `[!type]` and the space after it are in the line. */
  markFrom: number;
  markTo: number;
}

/** Whether any callout in a note starts folded (`> [!type]-` or nested `> > [!type]-`). */
export const hasFoldedCallout = (note: string) => /^(?:\s*>)+\s*\[![\w-]+\]-/m.test(note);

/** The callout a quote's first line starts, if any (top-level or nested). */
export function calloutOf(line: string): Callout | null {
  const m = /^((?:\s*>)+\s*)(\[!([\w-]+)\]([+-]?)[ \t]*)(.*)$/.exec(line);
  if (!m) return null;
  const type = m[3].toLowerCase();
  const own = m[5].trim();
  const kind = BY_TYPE.get(type) ?? KINDS[0];
  let depth = 0;
  for (let i = 0; i < m[1].length; i++) if (m[1][i] === ">") depth++;
  return {
    type,
    title: own || type.charAt(0).toUpperCase() + type.slice(1),
    titled: own !== "",
    hue: kind.hue,
    icon: kind.icon,
    folded: m[4] === "-",
    depth,
    markFrom: m[1].length,
    markTo: m[1].length + m[2].length,
  };
}
