// Joins the lines of a paragraph wrapped by hand (or by where it was copied
// from), whose lines stop partway across the page. Lines broken on purpose
// stay: a paragraph is taken as wrapped only if a long line in it stops in the
// middle of a sentence, or at the end of one with more text under it.
import type { Tree } from "@lezer/common";
import type { TextChange } from "../textChange";

/** The shortest line that ran out of room. Shorter ones may be verse, an
 *  address or a list of words. */
const LONG_LINE = 50;

/** A line break, with the space and the quotes' `>`s around it. */
const BREAK = /(?<![ \t])[ \t]*\n[ \t>]*/g;

/** Marks and brackets that may open a line's text. */
const OPENING = String.raw`[\p{Ps}\p{Pi}\p{Quotation_Mark}*_~=]*`;
const LOWER_START = new RegExp(`^${OPENING}\\p{Ll}`, "u");
/** Code, maths or a link: they say nothing of where a sentence starts. */
const NEUTRAL_START = /^[*_~=]*[`$[(]/;
/** Nor does a number, but one may start an entry too: a date, a house's number. */
const NUMBER_START = /^[*_~=]*\d/;
const SENTENCE_END = /[\p{Sentence_Terminal}:;,][\p{Pe}\p{Pf}\p{Quotation_Mark}*_~=]*$/u;
/** The end of a whole sentence. */
const FULL_STOP = /\p{Sentence_Terminal}[\p{Pe}\p{Pf}\p{Quotation_Mark}*_~=]*$/u;
/** A word that no sentence, title or name ends with. */
const UNFINISHED = /(?:^|\s)(?:an?|the|and|or|of|to|in|on|at|by|for|from|with|as|is|are|was|were|be|that|which|this|these|than|if|its|their|your|our)$/i;

/** A line that starts something of its own: a bold label or a word and a
 *  colon, `(a)`, `2)` or `2.`, an address, an image, HTML, or a callout's title. */
const OWN_LINE = /^(?:\*\*[^*\n]+(?::\*\*|\*\*:)|__[^_\n]+(?::__|__:)|\p{Lu}[\p{L} ]{0,24}: |\(?(?:\p{L}|\d{1,3}|[ivx]+)\)|\d{1,3}\.\s|\w+:\/\/|!\[|<\/?\w|\[!)/u;
/** A line after which the next is meant to start: a line break, an image, HTML, a callout's title. */
const KEEPS_BREAK = /(?: {2}|\\|<[^<>]+>|!\[\[[^\]]+\]\]|!\[[^\]]*\]\([^)]*\))$/;

/** Whether each of `lines` but the last is full: the next one's first word had no room on it. */
function filled(lines: string[]): boolean {
  const width = Math.max(...lines.slice(0, -1).map((line) => line.length));
  return lines.every((line, i) => i === lines.length - 1 || line.length + 1 + lines[i + 1].search(/\s|$/) > width);
}

/** Whether a sentence goes on from line `a` to line `b`, of a paragraph `full` of text or not. */
function goesOn(a: string, b: string, full: () => boolean): boolean {
  if (LOWER_START.test(b)) return true;
  if (NUMBER_START.test(b)) return !SENTENCE_END.test(a) && full();
  return !SENTENCE_END.test(a) && (NEUTRAL_START.test(b) || UNFINISHED.test(a));
}

/** What joins line `a` to `b`: nothing after a word's hyphen (`well-` `known`),
 *  but for one left hanging (`pre-` `and post-war`). */
const joint = (a: string, b: string): string => (/\p{L}-$/u.test(a) && /^\p{Ll}/u.test(b) && !/^(?:and|or|to)\b/.test(b) ? "" : " ");

/** The rest of a word that is never a word itself: `func-` `tions`. */
const WORD_REST = /^(?:[ts]ion|ments?\b|ings?\b|ity\b|ities\b|ness\b|ly\b|ed\b|ical)/;

/** How to join a line of `text` that ends at a place to the next one. A word's
 *  hyphen goes when it only broke the line: when the rest is no word, or the
 *  note has the word whole more often than with its hyphen. */
function joiner(text: string) {
  let counts: Map<string, number> | undefined;
  const count = (word: string) => {
    if (!counts) {
      counts = new Map();
      for (const [run] of text.matchAll(/\p{L}+(?:-\p{L}+)*/gu)) {
        const key = run.toLowerCase();
        counts.set(key, (counts.get(key) ?? 0) + 1);
      }
    }
    return counts.get(word.toLowerCase()) ?? 0;
  };
  return (a: string, b: string, from: number, to: number): TextChange => {
    const insert = joint(a, b);
    if (!insert) {
      const start = /\p{L}{2,}(?=-$)/u.exec(a)?.[0];
      const rest = /^\p{Ll}{2,}/u.exec(b)?.[0];
      if (start && rest && (WORD_REST.test(b) || count(start + rest) > count(`${start}-${rest}`))) return { from: from - 1, to, insert };
    }
    return { from, to, insert };
  };
}

/** The changes that join the wrapped lines of `text`'s paragraphs. */
export function unwrapChanges(text: string, outline: () => Tree): TextChange[] {
  const changes: TextChange[] = [];
  const join = joiner(text);
  outline().iterate({
    enter({ name, node, from, to }) {
      if (name !== "Paragraph" && name !== "Task") return;
      const body = text.slice(from, to);
      const inItem = node.parent?.name === "ListItem";
      const joins: TextChange[] = [];
      let wrapped = false;
      let start = 0;
      const breaks = [...body.matchAll(BREAK)];
      const full = () => filled(body.split(BREAK));
      breaks.forEach((m, i) => {
        const a = body.slice(start, m.index);
        const next = m.index + m[0].length;
        const b = body.slice(next, breaks[i + 1]?.index);
        const title = start === 0 && a.startsWith("[!");
        start = next;
        if (title || OWN_LINE.test(b) || KEEPS_BREAK.test(a + /^[ \t]*/.exec(m[0])![0])) return;
        // After a colon, what it announces may be meant to start a line.
        if (/:$/.test(a) && !LOWER_START.test(b)) return;
        const ended = FULL_STOP.test(a) && !LOWER_START.test(b);
        // A number after a number starts another entry of a log or the like.
        if (NUMBER_START.test(a) && NUMBER_START.test(b) && !SENTENCE_END.test(a)) return;
        // At the margin under a list's item, a new sentence is about the list.
        if (ended && inItem && m[0].endsWith("\n")) return;
        if (a.length >= LONG_LINE && (ended || goesOn(a, b, full))) wrapped = true;
        joins.push(join(a, b, from + m.index, from + next));
      });
      if (wrapped) changes.push(...joins);
      return false;
    },
  });
  return changes;
}

/** A sentence's start: a capital first, or after another sentence. */
const HAS_SENTENCE = new RegExp(`(?:^|\\p{Sentence_Terminal}\\S*\\s+)${OPENING}\\p{Lu}`, "u");
/** An end that isn't text cut off: punctuation but a comma, a display formula, a block's id. */
const WHOLE_END = /(?:[\p{Sentence_Terminal}:;][\p{Pe}\p{Pf}\p{Quotation_Mark}*_~=]*|\$\$|\s\^[\w-]+)$/u;
/** A line that is an image, a footnote or a formula and no more. */
const NOT_TEXT = /^(?:!\[|\[\^|\$\$)/;
/** A bold label (`**step 1** do this`), or a word and a colon. */
const LABEL = /^(?:\*\*|__|\p{L}+:\s)/u;

/** The changes that join a sentence cut in two by blank lines, as where a PDF's
 *  page ended: a long line that stops with no full stop, then a paragraph that
 *  starts in lower case. Notes typed without capitals keep their paragraphs. */
export function cutParagraphChanges(text: string, outline: () => Tree): TextChange[] {
  const changes: TextChange[] = [];
  const join = joiner(text);
  for (let node = outline().topNode.firstChild; node; node = node.nextSibling) {
    const next = node.nextSibling;
    if (node.name !== "Paragraph" || next?.name !== "Paragraph") continue;
    const a = text.slice(node.from, node.to).trimEnd();
    const b = text.slice(next.from, next.to);
    const from = node.from + a.length;
    const last = a.slice(a.lastIndexOf("\n") + 1);
    if (last.length < LONG_LINE || WHOLE_END.test(last) || KEEPS_BREAK.test(text.slice(node.from, node.to)) || NOT_TEXT.test(last)) continue;
    if (!LOWER_START.test(b) || OWN_LINE.test(b) || LABEL.test(b) || !HAS_SENTENCE.test(a)) continue;
    if (/\S/.test(text.slice(from, next.from))) continue;
    changes.push(join(a, b, from, next.from));
  }
  return changes;
}
