// Finding the words and sentences in a text, in any language: Japanese and
// Chinese, which put no spaces between words, too.

import { frontmatterEnd } from "../noteText";

export interface Token {
  text: string;
  from: number;
  to: number;
}

const segmenters = new Map<string, Intl.Segmenter>();
function segmenter(code: string, granularity: "word" | "sentence"): Intl.Segmenter {
  const key = `${code} ${granularity}`;
  let made = segmenters.get(key);
  if (!made) segmenters.set(key, (made = new Intl.Segmenter(code, { granularity })));
  return made;
}

/** Languages that join short words to the next with an apostrophe: `l'homme`. */
const ELIDES = new Set(["fr", "it", "ca"]);
/** Whole words with an apostrophe in them. */
const WHOLE = /^(aujourd|prud|quelqu)['’]/i;
const LETTER = /\p{L}/u;

export function wordsIn(text: string, code: string): Token[] {
  const words: Token[] = [];
  for (const { segment, index, isWordLike } of segmenter(code, "word").segment(text)) {
    if (!isWordLike || !LETTER.test(segment)) continue;
    const mark = ELIDES.has(code) && !WHOLE.test(segment) ? segment.search(/['’]/) : -1;
    if (mark > 0 && mark < segment.length - 1) {
      words.push({ text: segment.slice(0, mark + 1), from: index, to: index + mark + 1 });
      words.push({ text: segment.slice(mark + 1), from: index + mark + 1, to: index + segment.length });
    } else words.push({ text: segment, from: index, to: index + segment.length });
  }
  return code === "ja" ? endingsJoined(words) : words;
}

/** What a Japanese verb or adjective ends in, which the segmenter cuts off it. */
const ENDING = /^(?:ま|ます|まし|ました|ません|ませ|た|たら|たい|たく|て|てい|ている|し|した|して|しま|っ|った|って|かっ|かった|く|くて|ない|なかっ|なく|なけれ|れ|れる|られ|られる|せ|せる|させ|させる|ば|ん|んで|んだ|き|り|い|う|え|べ|め|け|げ|み|ぎ|び|ち|る)$/;

/** Verbs whole ("見ました"), not in the pieces they're cut into ("見 ま した"). */
function endingsJoined(words: Token[]): Token[] {
  const joined: Token[] = [];
  let open = false;
  for (let i = 0; i < words.length; i++) {
    const word = words[i]!;
    const last = joined.at(-1);
    // The か of 面白かった, not the one that asks.
    const past = word.text === "か" && /^っ/.test(words[i + 1]?.text ?? "") && words[i + 1]!.from === word.to;
    if (open && last?.to === word.from && (past || ENDING.test(word.text))) joined[joined.length - 1] = { text: last.text + word.text, from: last.from, to: word.to };
    else {
      joined.push(word);
      open = /\p{Script=Han}/u.test(word.text);
    }
  }
  return joined;
}

/** A title or an initial ("Sr.", "J."): the full stop isn't the sentence's. */
const ABBREVIATED = /(?:^|[^\p{L}])(?:\p{Lu}|Sra?|Srta|Dra?|Dña|Uds?|Mme|Mlle|MM|Prof|Hr|Nr|St|Dott|Sig|Sig\.ra|dhr|mevr)\.\s*$/u;

/** Every word, mark and space of `text`. */
export function segmentsOf(text: string, code: string): Token[] {
  return Array.from(segmenter(code, "word").segment(text), ({ segment, index }) => ({ text: segment, from: index, to: index + segment.length }));
}

/** The sentences of `text`: each one's `text` is trimmed and `from` is where
 *  that starts; `to` is where the next begins. */
function* sentencesIn(text: string, code: string): Generator<Token> {
  let from = 0;
  let to = 0;
  const sentence = (): Token => {
    const whole = text.slice(from, to);
    return { text: whole.trim(), from: from + whole.length - whole.trimStart().length, to };
  };
  for (const { segment, index } of segmenter(code, "sentence").segment(text)) {
    if (to > from && !ABBREVIATED.test(text.slice(from, to))) {
      yield sentence();
      from = index;
    }
    to = index + segment.length;
  }
  yield sentence();
}

/** The sentence of `text` that `at` is in. */
export function sentenceAt(text: string, at: number, code: string): Token {
  let last: Token = { text: "", from: 0, to: 0 };
  for (last of sentencesIn(text, code)) if (at < last.to) break;
  return last;
}

/** What starts a line that isn't its text: a heading's marks, a list's, a quote's. */
const LINE_MARKS = /^[ \t>]*(?:#{1,6}[ \t]+|\[![^\]\n]*\][+-]?[ \t]*|[-*+][ \t]+(?:\[.\][ \t]+)?|\d+[.)][ \t]+)?/;

/** The sentences written in a note, paragraph by paragraph, by where they are
 *  in it: not its frontmatter, code, maths or tables. A line that carries on
 *  the one above (it starts small) is the same sentence. */
export function writtenIn(note: string, code: string): Token[][] {
  const paragraphs: { from: number; to: number }[] = [];
  let at = frontmatterEnd(note);
  let fence = "";
  let open = false;
  for (const line of note.slice(at).split("\n")) {
    const from = at;
    at += line.length + 1;
    const mark = /^[ \t>]*(`{3,}|~{3,}|\$\$)/.exec(line)?.[1];
    if (fence) {
      if (mark?.startsWith(fence) || (fence === "$$" && line.includes(fence))) fence = "";
      continue;
    }
    if (mark) {
      if (mark !== "$$" || !/\$\$.*\$\$/.test(line)) fence = mark;
      open = false;
      continue;
    }
    if (/^[ \t]*\|/.test(line) || !LETTER.test(line)) {
      open = false;
      continue;
    }
    if (open && /^[ \t]*\p{Ll}/u.test(line)) paragraphs.at(-1)!.to = from + line.length;
    else paragraphs.push({ from: from + LINE_MARKS.exec(line)![0].length, to: from + line.length });
    open = true;
  }
  return paragraphs.map(({ from, to }) =>
    [...sentencesIn(note.slice(from, to).replace(/\n/g, " "), code)]
      .filter((s) => LETTER.test(s.text))
      .map((s) => ({ text: s.text, from: from + s.from, to: from + s.from + s.text.length })),
  );
}

/** The word as a list has it: without the capital that starting its sentence
 *  gives it (a German one may be a noun's own). */
export function headword(token: Token, sentence: Token, code: string): string {
  const starts = !LETTER.test(sentence.text.slice(0, token.from));
  return starts && code !== "de" ? token.text.slice(0, 1).toLocaleLowerCase(code) + token.text.slice(1) : token.text;
}

/** A word's translation without the capital and full stop the translator gives
 *  it as a sentence, unless `sentence`, a translation it's used in, has it so
 *  too ("Spanish"). */
export function tidyTranslation(translation: string, word: string, sentence = ""): string {
  const text = translation.trim().replace(/(?<=\p{L})\.$/u, "");
  const first = word.slice(0, 1);
  if (first !== first.toLowerCase() || /^(I\b|\p{Lu}{2})/u.test(text) || sentence.indexOf(text) > 0) return text;
  return text.slice(0, 1).toLowerCase() + text.slice(1);
}

const wordsOf = (text: string): string[] => text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];

/** Whether two words are forms of one ("played", "playing"). */
function akin(a: string, b: string): boolean {
  if (a === b) return true;
  const short = Math.min(a.length, b.length);
  if (short < 3) return false;
  let same = 0;
  while (same < short && a[same] === b[same]) same++;
  return same >= Math.max(3, short - 2);
}

/** What `word` means where it was met: `alone`, its translation by itself, if
 *  its sentence's translation `meant` says that too; else what stands for it
 *  there (`part`), as "banco" is a bank by itself and a bench in a park. */
export function meaningOf(word: string, alone: string, meant: string, part: string | undefined): string {
  const said = wordsOf(meant);
  const agrees = wordsOf(alone).some((a) => !SMALL.has(a) && said.some((b) => akin(a, b)));
  const small = wordsOf(alone).every((a) => SMALL.has(a) && said.includes(a));
  return tidyTranslation(part && !agrees && !small ? part : alone, word, meant);
}
/** Words that come with others ("I went", "the market") and say little of them. */
const SMALL = new Set("a an the i he she it we you they to of in on at is are was".split(" "));

/** `example` split round `word`, to leave a gap for it; null if it isn't in it. */
export function around(example: string, word: string, code: string): [string, string] | null {
  const wanted = word.normalize("NFC").toLowerCase();
  const token = wordsIn(example, code).find((t) => t.text.normalize("NFC").toLowerCase() === wanted);
  // A phrase, or a word the segmenter cuts elsewhere.
  const from = token?.from ?? example.toLowerCase().indexOf(wanted);
  return from < 0 ? null : [example.slice(0, from), example.slice(token?.to ?? from + word.length)];
}

/** `text` as it reads, without Markdown's marks. */
export const plainText = (text: string): string =>
  text
    .replace(/!?\[\[(?:[^\]|\n]*\|)?([^\]\n]*)\]\]/g, "$1")
    .replace(/!?\[([^\]\n]*)\]\([^)\n]*\)/g, "$1")
    .replace(/\*+|~~|==|`|(?<![\p{L}\p{N}])_+|_+(?![\p{L}\p{N}])/gu, "")
    .replace(/\s+/g, " ");

const bare = (text: string) => text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replace(/[\s.,;:!?¡¿'’"-]+/g, " ").trim();
/** Whether `typed` is `word`, give or take its accents and capitals. In
 *  Japanese the marks make other letters, so there they count. */
export function sameWord(typed: string, word: string, code: string): boolean {
  if (code === "ja" || code === "ko" || code === "hi") return typed.normalize("NFKC").trim() === word.normalize("NFKC").trim();
  return bare(typed) === bare(word) && bare(typed) !== "";
}

/** What of a note is read aloud, or tells its language: its words, without
 *  Markdown's marks, code, maths or addresses. */
export function proseOf(markdown: string): string {
  return markdown
    .slice(frontmatterEnd(markdown))
    .replace(/^([ \t>]*)(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:^[ \t>]*\2[^\n]*$|$(?![\s\S]))/gm, "")
    .replace(/!\[\[[^\]\n]*\]\]|!\[[^\]\n]*\]\([^)\n]*\)/g, " ")
    .replace(/\[\[(?:[^\]|\n]*\|)?([^\]\n]*)\]\]/g, "$1")
    .replace(/\[([^\]\n]*)\]\([^)\n]*\)/g, "$1")
    .replace(/\$\$[\s\S]*?\$\$|\$[^\s$](?:[^$\n]*[^\s$])?\$|`[^`\n]*`|%%[\s\S]*?%%|<[^>\n]+>|https?:\/\/\S+/g, " ")
    .replace(/^[ \t>]*(?:#{1,6}[ \t]+|\[![^\]]*\][+-]?|[-*+][ \t]+(?:\[.\][ \t]+)?|\d+[.)][ \t]+|\|?[-:| ]+\|[-:| ]*$)?/gm, "")
    .replace(/[*_=~|]{1,3}/g, " ")
    .replace(/[ \t]+/g, " ");
}

/** `text` in sentences, for saying one at a time; a line on its own (a title) is one. */
export function sentencesOf(text: string, code: string): string[] {
  return text.split(/\n\s*\n/).flatMap((paragraph) => [...segmenter(code, "sentence").segment(paragraph.replace(/\s+/g, " "))].map((s) => s.segment.trim()).filter((s) => LETTER.test(s)));
}
