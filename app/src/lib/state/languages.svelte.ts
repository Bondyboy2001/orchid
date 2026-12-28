// The languages being learned: a `.language` file each, the notes that are in
// one of them, the card for a word looked up, and each file's review.
import { SvelteMap } from "svelte/reactivity";
import { untrack } from "svelte";
import type { EditorView } from "@codemirror/view";
import type { Translation } from "@orchid/shared/gen/Translation";
import type { Orchid } from "../app.svelte";
import { codeOf, readerLanguage } from "../language/names";
import { type Found, markShown, readWith, selectedIn } from "../language/reading";
import { dayOf, type Grade } from "../language/schedule";
import { onVoices, play, speak, stopSpeaking, voiceFor } from "../language/speak";
import { meaningOf, plainText, proseOf, sentencesOf, tidyTranslation } from "../language/text";
import { NEW_A_DAY, wordKey, WordList } from "../language/words";
import { fileName, isLanguage, stem } from "../paths";
import { errorMessage } from "../primitives/errorMessage";
import type { Fix } from "../language/correct";
import type { Doc } from "./documents.svelte";
import { Writing } from "./writing.svelte";

export interface Language {
  path: string;
  /** The file's name, as buttons call it ("Add to Spanish"). */
  name: string;
  code: string;
}

/** A word looked up. */
export interface WordCard {
  language: Language;
  word: string;
  sentence: string;
  /** Where in the sentence it is. */
  at: number;
  /** Where the word is in the window. */
  rect: DOMRect;
  /** Its translation, which can be typed over; "" until it's known. */
  meaning: string;
  /** The sentence's. */
  meant: string;
  lemma: string;
  error: string;
  /** What it puts right in the reader's own writing, if it does. */
  fix?: FixCard;
}

interface FixCard {
  /** The words as they were written. */
  wrong: string;
  why: string;
  take(): void;
  ignore(): void;
}

/** One sitting: the words to ask, by `wordKey`, those missed again at the end. */
export class Review {
  queue = $state.raw<string[]>([]);
  at = $state(0);
  /** Null while a word is asked, then whether it was known. */
  known = $state<boolean | null>(null);
  /** New words are left, for "More words". */
  more = $state(false);
  /** Asked already: a second time round changes nothing in the file. */
  readonly #graded = new Set<string>();

  get word(): string | undefined {
    return this.queue[this.at];
  }

  /** Ask the words due and, up to a day's worth (or `extra`), new ones. */
  start(list: WordList, extra = false) {
    const { due, fresh, begun } = list.due(dayOf(new Date()));
    const room = extra ? NEW_A_DAY : Math.max(0, NEW_A_DAY - begun);
    this.queue = [...due, ...fresh.slice(0, room)].map((row) => wordKey(list.get(row, "Word")));
    this.at = 0;
    this.known = null;
    this.more = fresh.length > room;
    this.#graded.clear();
  }

  /** Whether `word`'s grade counts; then on to the next. */
  next(grade: Grade | null): boolean {
    const word = this.word;
    if (word === undefined) return false;
    const counts = grade !== null && !this.#graded.has(word);
    this.#graded.add(word);
    if (grade === "again") this.queue = [...this.queue, word];
    this.at++;
    this.known = null;
    return counts;
  }
}

/** How often the translator is woken ahead of a word; it ends when quiet for longer. */
const WARM_MS = 4 * 60_000;
/** How long a card is empty before it says what it's waiting for. */
const SLOW_MS = 1500;
/** Translations kept at hand. */
const MOST_FOUND = 2000;

/** A fix's words and sentence as they read: an example in the list has no
 *  Markdown, and is found by its words. */
const asRead = ({ word, sentence }: Fix): [string, string] => [plainText(word), plainText(sentence)];

export class Languages {
  readonly #app: Orchid;
  readonly writing: Writing;
  card = $state<WordCard | null>(null);
  /** What's being read aloud: a note's path, or a word or sentence. */
  speaking = $state<string | null>(null);
  #voices = $state.raw<SpeechSynthesisVoice[]>([]);
  /** The languages Orchid has voices of its own for. */
  #spoken = $state.raw<readonly string[]>([]);
  readonly #reviewing = new SvelteMap<string, boolean>();
  readonly #reviews = new Map<string, Review>();
  /** The language of each note read, as of its text at `key`. */
  readonly #notes = new SvelteMap<string, { key: string; code: string | null }>();
  readonly #identifying = new Set<string>();
  readonly #lists = new WeakMap<Doc, { revision: number; list: WordList }>();
  readonly #found = new Map<string, Promise<Translation>>();
  readonly #warmed = new Map<string, number>();

  constructor(app: Orchid) {
    this.#app = app;
    this.writing = new Writing(app, this);
    onVoices((voices) => (this.#voices = voices));
    void app.backend.spokenLanguages().then((codes) => (this.#spoken = codes), () => {});
  }

  /** The vault's language files whose names say which language they're for. */
  readonly files: readonly Language[] = $derived.by(() =>
    this.#app.vault.files().filter(isLanguage).flatMap((path) => {
      const code = codeOf(stem(path));
      return code ? [{ path, code, name: stem(path) }] : [];
    }),
  );

  at(path: string): Language | undefined {
    return this.files.find((l) => l.path === path);
  }

  /** The words in the file at `path`, once it's read (reactive). */
  list(path: string): WordList | null {
    const doc = untrack(() => this.#app.docs.get(path));
    if (doc.status !== "ready") {
      void doc.load();
      return null;
    }
    const revision = doc.revision;
    const had = this.#lists.get(doc);
    if (had?.revision === revision) return had.list;
    const list = new WordList(doc.text());
    this.#lists.set(doc, { revision, list });
    return list;
  }

  /** Change the file at `path`, open in a tab or not; `change` gives its new text. */
  async edit(path: string, change: (list: WordList) => string | null): Promise<void> {
    const doc = this.#app.docs.get(path);
    await doc.load();
    const list = this.list(path);
    const text = list && change(list);
    if (text) this.#app.docs.edit(path, () => text);
    else if (!list) this.#app.notify(`Couldn't change ${fileName(path)}: ${doc.error ?? "it isn't there"}`);
  }

  // Reading

  /** The language, of those being learned, the note at `path` is in, once known (reactive). */
  languageOf(path: string): Language | undefined {
    const code = this.#notes.get(path)?.code;
    return code ? this.files.find((l) => l.code === code) : undefined;
  }

  async #identify(path: string, key: string) {
    if (this.#identifying.has(path)) return;
    this.#identifying.add(path);
    try {
      const text = proseOf((this.#app.docs.openText(path) ?? "").slice(0, 20_000)).trim().slice(0, 4000);
      const codes = [...new Set(this.files.map((l) => l.code))];
      const code = text ? await this.#app.backend.identifyLanguage(text, codes) : null;
      // Its words are read first: state made while an effect runs isn't followed by it.
      const language = this.files.find((l) => l.code === code);
      if (language) await this.#app.docs.get(language.path).load();
      this.#notes.set(path, { key, code });
    } catch {
      this.#notes.set(path, { key, code: null });
    } finally {
      this.#identifying.delete(path);
    }
  }

  /** The note at `path` is read in `view`: look its words up, if it's in a
   *  language being learned. For an effect, which its list's changes run again. */
  read(path: string, view: EditorView): (() => void) | undefined {
    const key = `${this.files.map((l) => l.code).join()} ${this.#app.docs.get(path).baseHash}`;
    if (this.#notes.get(path)?.key !== key) void untrack(() => this.#identify(path, key));
    const language = this.languageOf(path);
    const list = language && this.list(language.path);
    if (!language || !list) return;
    untrack(() => this.#warm(language.code));
    return readWith(view, {
      code: language.code,
      known: list.byWord(),
      onpick: (found) => this.lookUp(language, found),
      onrest: ({ word, sentence }) => this.#ahead(language.code, word, sentence),
    });
  }

  /** The note at `path` is read no longer: its card goes, and its reading aloud. */
  leave(path: string) {
    this.closeCard();
    if (this.speaking !== path) return;
    stopSpeaking();
    this.speaking = null;
  }

  /** Get the translator loaded ahead of the first word (it takes 2 s). */
  #warm(code: string) {
    const now = performance.now();
    if (now - (this.#warmed.get(code) ?? -Infinity) < WARM_MS) return;
    this.#warmed.set(code, now);
    void this.#app.backend.translate(code, readerLanguage(code), "", null).catch(() => {});
  }

  #busy = false;
  #waiting: (() => void) | null = null;
  /** Translate a word the pointer rests on: one at a time, and of those come
   *  to meanwhile only the last, so a click never waits behind a trail of them. */
  #ahead(code: string, word: string, sentence: string) {
    const go = () => this.#alone([this.translate(code, sentence, null), this.translate(code, word, sentence)]);
    if (this.#busy) this.#waiting = go;
    else go();
  }

  /** Until `asked` is answered, what's translated ahead waits. */
  #alone(asked: Promise<unknown>[]) {
    this.#busy = true;
    void Promise.allSettled(asked).then(() => {
      this.#busy = false;
      const next = this.#waiting;
      this.#waiting = null;
      next?.();
    });
  }

  /** `text` in the reader's language; `within` is the sentence it's a word of,
   *  if it's one: a word's dictionary form goes by it. */
  translate(code: string, text: string, within: string | null): Promise<Translation> {
    const key = JSON.stringify([code, text, within]);
    let found = this.#found.get(key);
    if (!found) {
      if (this.#found.size >= MOST_FOUND) this.#found.clear();
      found = this.#app.backend.translate(code, readerLanguage(code), text, within);
      this.#found.set(key, found);
      found.catch(() => this.#found.delete(key));
      if (within !== null) this.#warmed.set(code, performance.now());
    }
    return found;
  }

  /** Show the card for `word`, and find out what it and its sentence mean. */
  lookUp(language: Language, { word, sentence, at, range, next }: Found) {
    const after = next?.() ?? "";
    this.#open(language, { word, sentence, at, rect: range.getBoundingClientRect() }, after);
    markShown(range);
  }

  /** Show the card for `fix` to the reader's own writing: its word can be added too. */
  showFix(language: Language, fix: Fix, wrong: string, rect: DOMRect, does: Pick<FixCard, "take" | "ignore">) {
    const { sentence, at, why } = fix;
    const [said, whole] = asRead(fix);
    const near = plainText(sentence.slice(0, at)).length;
    const found = Math.max(0, whole.lastIndexOf(said, near), whole.indexOf(said, near));
    this.#open(language, { word: said, sentence: whole, at: found, rect, fix: { wrong: plainText(wrong), why, ...does } });
  }

  /** Translate what `fixes`' cards will say, one at a time, before they're clicked. */
  async translateAhead(language: Language, fixes: readonly Fix[]) {
    for (const fix of fixes) {
      if (!fix.word) continue;
      const [word, sentence] = asRead(fix);
      await Promise.allSettled([this.translate(language.code, sentence, null), this.translate(language.code, word, sentence)]);
    }
  }

  #open(language: Language, card: Pick<WordCard, "word" | "sentence" | "at" | "rect" | "fix">, next = "") {
    this.#waiting = null;
    const list = untrack(() => this.list(language.path));
    const row = list?.byWord().get(wordKey(card.word));
    this.card = { language, ...card, meaning: (row && list?.get(row, "Translation")) || "", meant: "", lemma: "", error: "" };
    if (card.word) void this.#explain(this.card).then(() => this.#nextAhead(this.card, language.code, card, next));
  }

  /** Translate `next`, the sentence after the one looked up: the reader is
   *  likely there soon. Only once that card has all it says, and unless
   *  something else is asked for: sentences are translated one at a time. */
  #nextAhead(shown: WordCard | null, code: string, card: Pick<WordCard, "word" | "sentence">, next: string) {
    if (!next || (shown && (shown.word !== card.word || shown.sentence !== card.sentence))) return;
    const go = () => this.#alone([this.translate(code, next, null)]);
    // The word was translated as the pointer rested on it, and that's just ending.
    if (this.#busy) this.#waiting ??= go;
    else go();
  }

  /** Look up the words selected in `view`, of a note in `language`. */
  lookUpSelected(language: Language, view: EditorView) {
    const found = selectedIn(view, language.code);
    if (found) this.lookUp(language, found);
  }

  async #explain(card: WordCard) {
    const { language, word, sentence, at } = card;
    // The first time, a language may have to be fetched.
    const wait = `Getting ${language.name} ready…`;
    const slow = setTimeout(() => (card.meant = wait), SLOW_MS);
    try {
      const { code } = language;
      const alone = this.translate(code, word, sentence);
      const whole = wordKey(sentence) === wordKey(word) ? null : await this.translate(code, sentence, null);
      if (whole) card.meant = whole.text;
      const { text, lemma } = await alone;
      const part = whole?.parts.find((p) => p.from === at && p.to === at + word.length)?.text;
      card.meaning ||= whole ? meaningOf(word, text, whole.text, part) : tidyTranslation(text, word);
      if (lemma && wordKey(lemma) !== wordKey(word)) card.lemma = lemma;
      // Added before it came: filled in now.
      this.#fill(language.path, word, card.meaning);
    } catch (e) {
      card.error = errorMessage(e);
    } finally {
      clearTimeout(slow);
      if (card.meant === wait) card.meant = "";
    }
  }

  /** Give `word` in the file at `path` its translation, if it's there without one. */
  #fill(path: string, word: string, translation: string) {
    void this.edit(path, (list) => {
      const row = list.byWord().get(wordKey(word));
      return row && translation && !list.get(row, "Translation") ? list.set(row, { Translation: translation }) : null;
    });
  }

  closeCard() {
    this.card = null;
    markShown(null);
  }

  has(card: WordCard): boolean {
    return this.list(card.language.path)?.byWord().has(wordKey(card.word)) ?? false;
  }

  add(card: WordCard) {
    const { word, meaning, sentence, lemma } = card;
    return this.edit(card.language.path, (list) =>
      list.byWord().has(wordKey(word)) ? null : list.add({ Word: word, Translation: meaning, Example: sentence === word ? "" : sentence, Notes: lemma }),
    );
  }

  /** Take the word out; undone, it's back with its reviews. */
  async remove(card: WordCard) {
    const { path } = card.language;
    const key = wordKey(card.word);
    let line = "";
    await this.edit(path, (list) => {
      const row = list.byWord().get(key);
      if (!row) return null;
      line = list.line(row);
      return list.remove(row);
    });
    if (!line) return;
    const undo = () => void this.edit(path, (list) => (list.byWord().has(key) ? null : list.restore(line)));
    this.#app.notify(`Removed “${card.word}”`, { action: { label: "Undo", run: undo } });
  }

  /** The card's translation was typed over. */
  reword(card: WordCard) {
    return this.edit(card.language.path, (list) => {
      const row = list.byWord().get(wordKey(card.word));
      return row && list.get(row, "Translation") !== card.meaning ? list.set(row, { Translation: card.meaning }) : null;
    });
  }

  /** A word was typed in the table: find its translation, unless it has one. */
  async wordTyped(path: string, word: string) {
    const language = this.at(path);
    const list = this.list(path);
    const row = list?.byWord().get(wordKey(word.trim()));
    if (!language || !row || list?.get(row, "Translation")) return;
    const { text } = await this.translate(language.code, word.trim(), list?.get(row, "Example") || word.trim());
    this.#fill(path, word.trim(), tidyTranslation(text, word));
  }

  // Review

  reviewing(path: string): boolean {
    return this.#reviewing.get(path) ?? false;
  }

  show(path: string, review: boolean) {
    this.#reviewing.set(path, review);
  }

  /** The file's review, begun (or begun again, once done) as it's shown. */
  review(path: string): Review {
    let review = this.#reviews.get(path);
    if (!review) this.#reviews.set(path, (review = new Review()));
    return review;
  }

  grade(path: string, grade: Grade) {
    const review = this.review(path);
    const word = review.word;
    if (word === undefined || !review.next(grade)) return;
    void this.edit(path, (list) => {
      const row = list.byWord().get(word);
      return row ? list.grade(row, grade, new Date()) : null;
    });
  }

  // Listening

  /** Whether the computer has a voice for `code` (reactive). */
  hasVoice(code: string): boolean {
    return this.#spoken.includes(code) || voiceFor(code, this.#voices) !== null;
  }

  /** Read `text` aloud, or stop if it's what's being read. `as` names it. */
  say(text: string, code: string, as = text) {
    if (this.speaking === as || !this.hasVoice(code)) {
      stopSpeaking();
      this.speaking = null;
      return;
    }
    this.speaking = as;
    const parts = sentencesOf(text, code);
    const voice = voiceFor(code, this.#voices);
    if (voice) return speak(parts, voice, () => (this.speaking = null));
    play(parts, (part) => this.#app.backend.sayText(code, part), (error) => {
      this.speaking = null;
      if (error) this.#app.notify(errorMessage(error));
    });
  }

  /** Read the note at `path` aloud. */
  sayNote(path: string) {
    const language = this.languageOf(path);
    if (language) this.say(proseOf(this.#app.docs.openText(path) ?? ""), language.code, path);
  }

  dispose() {
    this.writing.dispose();
    this.closeCard();
    stopSpeaking();
    this.speaking = null;
  }
}
