// Correcting what someone writes in a language they're learning: what the
// model is asked, its answer read, and where a sentence and its correction
// differ. The model only rewrites sentences; what changed is worked out here,
// so every mark is really in the text.
import { segmentsOf } from "./text";

/** Something to put right in a sentence, by offsets in it. */
export interface Fix {
  from: number;
  to: number;
  /** What to put there; "" if the words only have to go. */
  insert: string;
  /** The word or words as they should be, with the one before if they were
   *  only missing; "" if there are none. */
  word: string;
  /** Where in the corrected sentence `word` is. */
  at: number;
  /** The sentence, corrected. */
  sentence: string;
  why: string;
}

/** A sentence for the model: one to correct, or one it only reads to follow the rest. */
export interface Line {
  text: string;
  read: boolean;
}

/** Tried against real models with planted mistakes: numbering each sentence
 *  and having all of it written again finds more than asking for the mistakes.
 *  Those only read cost no accuracy, and halve the wait of having them answered. */
export function askFor(lines: readonly Line[], language: string, reader: string): string {
  let n = 0;
  const around = lines.some((l) => l.read)
    ? "- Lines that start with a dash are the rest of the paragraph, already corrected: read them for the sense, but don't answer them.\n"
    : "";
  return `Correct the ${language} of someone learning it. Their text is below, a numbered sentence to a line.

Reply with one line of JSON for each sentence, every one in turn, and nothing else:
{"n": 1, "right": "the whole sentence, corrected", "why": [["wrong words", "why they're wrong"]]}

- Read each sentence as a strict native teacher would. Look at each word in turn: articles, gender, number, which verb, its tense and ending, prepositions wrong or missing, word order, accents.
- "right": the sentence with its mistakes put right and nothing else changed. What is correct stays word for word, even if you'd say it another way; so do names and Markdown. A sentence without mistakes, or in another language, is copied as it is.
- "why": for each change, the words changed, as they were, and the rule in ${reader}, in one short sentence a beginner understands. [] if nothing changed.
${around}- Everything you need is here. Use no tools.

${lines.map((l) => (l.read ? `- ${l.text}` : `${++n}: ${l.text}`)).join("\n")}
`;
}

export interface Answer {
  n: number;
  right: string;
  /** Words changed, and why. */
  why: [string, string][];
}

/** One line of the model's reply; null if it isn't an answer. */
export function readAnswer(line: string): Answer | null {
  const text = line.trim().replace(/,$/, "");
  if (!text.startsWith("{")) return null;
  let said: { n?: unknown; right?: unknown; why?: unknown };
  try {
    said = JSON.parse(text) as typeof said;
  } catch {
    // Models often miss a bracket at its end: its strings are all there still.
    const [head, n, right] = /"n"\s*:\s*(\d+)\s*,\s*"right"\s*:\s*("(?:[^"\\]|\\.)*")(?:\s*,\s*"why"\s*:)?/.exec(text) ?? [];
    if (!head || !n || !right) return null;
    try {
      const rest = text.slice(text.indexOf(head) + head.length);
      said = { n: Number(n), right: JSON.parse(right), why: (rest.match(/"(?:[^"\\]|\\.)*"/g) ?? []).map((s) => JSON.parse(s) as unknown) };
    } catch {
      return null;
    }
  }
  if (typeof said.n !== "number" || typeof said.right !== "string" || !said.right.trim()) return null;
  // Pairs, however they were nested.
  const flat = (Array.isArray(said.why) ? said.why.flat(3) : []).filter((s): s is string => typeof s === "string");
  const why: [string, string][] = [];
  for (let i = 0; i + 1 < flat.length; i += 2) why.push([flat[i]!, flat[i + 1]!]);
  return { n: said.n, right: said.right.trim(), why };
}

interface Piece {
  text: string;
  from: number;
  to: number;
}
/** Words and marks, without the spaces between. */
const piecesOf = (text: string, code: string): Piece[] =>
  segmentsOf(text, code).filter(({ text }) => text.trim() !== "");

/** Pieces changed: [from, to) of the sentence for [from, to) of its correction. */
interface Hunk {
  a0: number;
  a1: number;
  b0: number;
  b1: number;
}

function hunksOf(a: string[], b: string[]): Hunk[] {
  const width = b.length + 1;
  const longest = new Uint16Array((a.length + 1) * width);
  for (let i = a.length - 1; i >= 0; i--)
    for (let j = b.length - 1; j >= 0; j--)
      longest[i * width + j] = a[i] === b[j] ? longest[(i + 1) * width + j + 1]! + 1 : Math.max(longest[(i + 1) * width + j]!, longest[i * width + j + 1]!);
  const hunks: Hunk[] = [];
  let [i, j] = [0, 0];
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      i++;
      j++;
      continue;
    }
    const hunk = { a0: i, a1: i, b0: j, b1: j };
    while ((i < a.length || j < b.length) && !(i < a.length && j < b.length && a[i] === b[j])) {
      if (j >= b.length || (i < a.length && longest[(i + 1) * width + j]! >= longest[i * width + j + 1]!)) i++;
      else j++;
    }
    hunks.push({ ...hunk, a1: i, b1: j });
  }
  return hunks;
}

/** How far a word moves to still be one change ("ich habe" for "habe ich"). */
const MOVED = 4;
/** A word taken out here and put in there is one change, not two. */
function movesJoined(hunks: Hunk[], a: string[], b: string[]): Hunk[] {
  const joined: Hunk[] = [];
  for (const hunk of hunks) {
    const last = joined.at(-1);
    const [out, into] = last && last.a0 === last.a1 ? [hunk, last] : [last, hunk];
    const moved = last && out && out.b0 === out.b1 && into.a0 === into.a1 && hunk.a0 - last.a1 <= MOVED
      && a.slice(out.a0, out.a1).join(" ").toLowerCase() === b.slice(into.b0, into.b1).join(" ").toLowerCase();
    if (moved) joined[joined.length - 1] = { a0: last.a0, a1: hunk.a1, b0: last.b0, b1: hunk.b1 };
    else joined.push(hunk);
  }
  return joined;
}

const wordsIn = (text: string, code: string) => new Set(piecesOf(text.toLowerCase(), code).map((p) => p.text));
const HAS_WORD = /[\p{L}\p{N}]/u;

/** Text with its quotes, dashes and dots all of one kind: those a model types its own way aren't mistakes. */
const typed = (text: string) => text.normalize("NFC").replace(/[’‘ʼ]/g, "'").replace(/[“”„«»]/g, '"').replace(/[–—]/g, "-").replace(/…/g, "...").replace(/\s+/g, "");

/** What to change in `sentence` to make it `corrected`. */
export function differences(sentence: string, corrected: string, why: readonly [string, string][], code: string): Fix[] {
  // The apostrophe the writer uses, inside words too.
  const right = !sentence.includes("'") && sentence.includes("’") ? corrected.replaceAll("'", "’") : !sentence.includes("’") ? corrected.replaceAll("’", "'") : corrected;
  const [a, b] = [piecesOf(sentence, code), piecesOf(right, code)];
  const [as, bs] = [a.map((p) => p.text), b.map((p) => p.text)];
  const hunks = movesJoined(hunksOf(as, bs), as, bs).filter(
    ({ a0, a1, b0, b1 }) => typed(as.slice(a0, a1).join("")) !== typed(bs.slice(b0, b1).join("")),
  );
  const reasons = why.map(([words, reason]) => ({ words: wordsIn(words, code), reason }));
  return hunks.map(({ a0, a1, b0, b1 }, i) => {
    // The whole gap between the words kept either side, less the spaces both have.
    let from = a[a0 - 1]?.to ?? 0;
    let to = a[a1]?.from ?? sentence.length;
    let start = b[b0 - 1]?.to ?? 0;
    let end = b[b1]?.from ?? right.length;
    while (from < to && start < end && sentence[from] === right[start] && /\s/.test(right[start]!)) [from, start] = [from + 1, start + 1];
    while (from < to && start < end && sentence[to - 1] === right[end - 1] && /\s/.test(right[end - 1]!)) [to, end] = [to - 1, end - 1];
    // Only missing: with the word before it, "visitar a" says more than "a".
    const missing = a0 === a1 && b0 > 0 && HAS_WORD.test(bs[b0 - 1]!);
    const at = b1 > b0 ? b[missing ? b0 - 1 : b0]!.from : 0;
    const word = b1 > b0 ? right.slice(at, b[b1 - 1]!.to) : "";
    // The reason that names most of its words, or the words beside those missing.
    const names = (a0 < a1 ? as.slice(a0, a1) : [as[a0 - 1], as[a0]]).flatMap((w) => (w ? [w.toLowerCase()] : []));
    let best = { score: 0, reason: hunks.length === why.length || why.length === 1 ? (reasons[why.length === 1 ? 0 : i]?.reason ?? "") : "" };
    for (const { words, reason } of reasons) {
      const score = names.filter((w) => words.has(w)).length / (words.size || 1);
      if (score > best.score) best = { score, reason };
    }
    return { from, to, insert: right.slice(start, end), word: HAS_WORD.test(word) ? word : "", at, sentence: right, why: best.reason };
  });
}

/** What two readings of `sentence` found, as one correction. A later fix next
 *  to an earlier one is left out: they may be two ways to put the same thing
 *  right ("mes voisine" is "mes voisines" or "ma voisine", never "ma voisines"). */
export function together(sentence: string, before: readonly Fix[], later: readonly Fix[], code: string): Fix[] {
  const apart = (a: Fix, b: Fix) => {
    const [first, second] = a.from <= b.from ? [a, b] : [b, a];
    return second.from > first.to && piecesOf(sentence.slice(first.to, second.from), code).filter((p) => HAS_WORD.test(p.text)).length > 1;
  };
  const all = [...before, ...later.filter((fix) => before.every((had) => apart(had, fix)))].sort((a, b) => a.from - b.from);
  const right = all.reduceRight((text, fix) => text.slice(0, fix.from) + fix.insert + text.slice(fix.to), sentence);
  return differences(sentence, right, all.map((fix): [string, string] => [`${sentence.slice(fix.from, fix.to)} ${fix.word}`, fix.why]), code);
}
