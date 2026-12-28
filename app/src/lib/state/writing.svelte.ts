// Writing in a language being learned: a note beside its words ("Spanish
// writing"), its sentences corrected by the copilot's model when asked. What
// was said of a sentence is kept, so only those new or changed are asked about.
import type { EditorView } from "@codemirror/view";
import type { Orchid } from "../app.svelte";
import { askFor, differences, type Fix, type Line, readAnswer, together } from "../language/correct";
import { fixesIn, type Shown, showFixes, shownIn, takeFix } from "../language/fixes";
import { englishName, readerLanguage } from "../language/names";
import { type Token, writtenIn } from "../language/text";
import { fileName, inFolder, parentOf, writingNote } from "../paths";
import { errorMessage } from "../primitives/errorMessage";
import type { Language, Languages } from "./languages.svelte";

/** Sentences asked about at once: with more, the model reads each less closely. */
const BATCH = 15;
/** Batches asked at the same time. */
const AT_ONCE = 3;
/** How long after an edit marks undone or typed back are drawn again. */
const REDRAW_MS = 250;
/** How long typing pauses before the model is made ready to correct it. */
const PREPARE_MS = 600;

export class Writing {
  readonly #app: Orchid;
  readonly #languages: Languages;
  /** The notes being corrected. */
  correcting = $state.raw<ReadonlyMap<string, AbortController>>(new Map());
  /** What was found in each sentence read, by language and text. */
  readonly #read = new Map<string, readonly Fix[]>();
  /** Fixes the user would rather not have. */
  readonly #ignored = new Set<string>();
  /** Each note's editors: one in two panes has two. */
  readonly #views = new Map<string, Set<EditorView>>();
  readonly #redraws = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(app: Orchid, languages: Languages) {
    this.#app = app;
    this.#languages = languages;
  }

  /** Each language's writing: its own folder's note, or one moved elsewhere. */
  readonly #notes: ReadonlyMap<string, Language> = $derived.by(() => {
    const notes = new Map<string, Language>();
    const files = this.#app.vault.files();
    for (const language of this.#languages.files) {
      const name = writingNote(language.name);
      const beside = inFolder(parentOf(language.path), name);
      const path = files.includes(beside) ? beside : files.find((p) => fileName(p) === name);
      if (path && !notes.has(path)) notes.set(path, language);
    }
    return notes;
  });

  /** The language the note at `path` is the writing of (reactive). */
  languageOf(path: string): Language | undefined {
    return this.#notes.get(path);
  }

  /** Open `language`'s writing, made the first time. */
  async open(language: Language) {
    try {
      let path = [...this.#notes].find(([, l]) => l.path === language.path)?.[0];
      if (!path) {
        path = inFolder(parentOf(language.path), writingNote(language.name));
        await this.#app.backend.createNote(path, "");
        this.#app.vault.reveal(path);
      }
      this.#app.open(path);
    } catch (e) {
      this.#app.notify(errorMessage(e));
    }
  }

  /** The note at `path` is written in `view`: draw what was found in it. For an effect. */
  show(path: string, view: EditorView): (() => void) | undefined {
    const language = this.languageOf(path);
    if (!language) return;
    const views = this.#views.get(path) ?? new Set();
    this.#views.set(path, views.add(view));
    const stop = fixesIn(view, {
      code: language.code,
      onpick: (shown, rect) => this.#pick(path, language, view, shown, rect),
      onedit: () => {
        this.#languages.closeCard();
        this.#drawSoon(path, REDRAW_MS);
        this.#prepareSoon();
      },
    });
    this.#draw(path);
    return () => {
      this.#languages.closeCard();
      stop();
      views.delete(view);
      if (!views.size) this.#views.delete(path);
    };
  }

  #key = (language: Language, sentence: string) => `${language.code} ${sentence}`;
  #fixKey = (language: Language, sentence: string, fix: Fix) => `${this.#key(language, sentence)}\n${fix.from} ${fix.to} ${fix.insert}`;

  #drawSoon(path: string, ms: number) {
    clearTimeout(this.#redraws.get(path));
    this.#redraws.set(path, setTimeout(() => {
      this.#redraws.delete(path);
      // A letter still being composed (Japanese, accents) is lost if the text is drawn again.
      if ([...(this.#views.get(path) ?? [])].some((v) => v.composing)) this.#drawSoon(path, REDRAW_MS);
      else this.#draw(path);
    }, ms));
  }

  #prepare: ReturnType<typeof setTimeout> | undefined;
  /** Something was written: it's likely to be corrected next. */
  #prepareSoon() {
    clearTimeout(this.#prepare);
    this.#prepare = setTimeout(() => void this.#app.loadCopilot().then((copilot) => copilot.prepareAside()), PREPARE_MS);
  }

  readonly #sentences = new WeakMap<object, Token[]>();
  #sentencesIn(view: EditorView, language: Language): Token[] {
    const { doc } = view.state;
    let found = this.#sentences.get(doc);
    if (!found) this.#sentences.set(doc, (found = writtenIn(doc.toString(), language.code).flat()));
    return found;
  }

  /** Draw each sentence's fixes; one changed since it was read keeps those not typed over. */
  #draw(path: string) {
    const language = this.languageOf(path);
    if (language) for (const view of this.#views.get(path) ?? []) this.#drawIn(view, language);
  }

  #drawIn(view: EditorView, language: Language) {
    const had = shownIn(view);
    const all = this.#sentencesIn(view, language).flatMap((sentence): Shown[] => {
      const read = this.#read.get(this.#key(language, sentence.text));
      if (!read) return had.filter((s) => s.from >= sentence.from && s.to <= sentence.to);
      return read
        .filter((fix) => !this.#ignored.has(this.#fixKey(language, sentence.text, fix)))
        .map((fix) => ({ from: sentence.from + fix.from, to: sentence.from + fix.to, fix }));
    });
    showFixes(view, all);
  }

  /** Correct the note at `path`: the sentences new or changed, or if
   *  none are, all of them once more. Asked again meanwhile, it stops. */
  async correct(path: string) {
    const language = this.languageOf(path);
    if (!language) return;
    const running = this.correcting.get(path);
    if (running) return running.abort();
    const stop = new AbortController();
    this.#running(path, stop);
    try {
      await this.#correct(path, language, stop);
    } catch (e) {
      stop.abort();
      this.#app.notify(errorMessage(e));
    } finally {
      this.#running(path, null);
    }
  }

  async #correct(path: string, language: Language, stop: AbortController) {
    await this.#app.docs.get(path).load();
    const paragraphs = writtenIn(this.#app.docs.openText(path) ?? "", language.code);
    const unread = (s: Token) => !this.#read.has(this.#key(language, s.text));
    const changed = paragraphs.flat().filter(unread);
    const sentences = changed.length ? changed : paragraphs.flat();
    if (!sentences.length) return this.#app.notify("Nothing written yet");

    let answered = 0;
    let found = 0;
    const fixed: Fix[] = [];
    const batches = Array.from({ length: Math.ceil(sentences.length / BATCH) }, (_, i) => sentences.slice(i * BATCH, (i + 1) * BATCH)).map((asked) =>
      // With the rest of their paragraphs, unless all is being read again.
      paragraphs.filter((p) => p.some((s) => asked.includes(s))).flatMap((p) => p.flatMap((s): Line[] => {
        if (asked.includes(s)) return [{ text: s.text, read: false }];
        return changed.length && !unread(s) ? [{ text: this.#corrected(language, s.text), read: true }] : [];
      })),
    );
    const worker = async () => {
      for (let batch = batches.shift(); batch && !stop.signal.aborted; batch = batches.shift()) {
        await this.#ask(language, batch, stop.signal, (sentence, fixes) => {
          answered++;
          fixed.push(...fixes);
          found += this.#keep(language, sentence, fixes);
          this.#drawSoon(path, 0);
        });
      }
    };
    await Promise.all(Array.from({ length: Math.min(AT_ONCE, batches.length) }, worker));
    if (stop.signal.aborted) return;
    void this.#languages.translateAhead(language, fixed);
    if (!answered) this.#app.notify("The copilot's answer couldn't be read. Try again.");
    else if (!found) this.#app.notify("No mistakes found");
  }

  #running(path: string, stop: AbortController | null) {
    const next = new Map(this.correcting);
    if (stop) next.set(path, stop);
    else next.delete(path);
    this.correcting = next;
  }

  /** `sentence` as it was corrected; one with a fix not wanted stays as written. */
  #corrected(language: Language, sentence: string): string {
    const fixes = this.#read.get(this.#key(language, sentence)) ?? [];
    return fixes.some((fix) => this.#ignored.has(this.#fixKey(language, sentence, fix))) ? sentence : (fixes[0]?.sentence ?? sentence);
  }

  /** Ask about `lines`; `onfixes` is told of each sentence to correct as its answer comes. */
  async #ask(language: Language, lines: readonly Line[], signal: AbortSignal, onfixes: (sentence: string, fixes: Fix[]) => void) {
    const copilot = await this.#app.loadCopilot();
    if (signal.aborted) return;
    const sentences = lines.filter((l) => !l.read).map((l) => l.text);
    let text = "";
    const seen = new Set<number>();
    const read = (line: string) => {
      const answer = readAnswer(line);
      const sentence = answer && sentences[answer.n - 1];
      if (!answer || !sentence || seen.has(answer.n)) return;
      seen.add(answer.n);
      onfixes(sentence, differences(sentence, answer.right, answer.why, language.code));
    };
    await copilot.aside(askFor(lines, englishName(language.code), englishName(readerLanguage(language.code))), {
      signal,
      onText: (piece) => {
        text += piece;
        const whole = text.split("\n");
        text = whole.pop()!;
        whole.forEach(read);
      },
    });
    if (!signal.aborted) read(text);
  }

  /** Keep what was found in `sentence`, with what an earlier reading
   *  found; how many there are to show. */
  #keep(language: Language, sentence: string, fixes: Fix[]): number {
    const key = this.#key(language, sentence);
    const before = this.#read.get(key) ?? [];
    const all = before.length ? together(sentence, before, fixes, language.code) : fixes;
    this.#read.set(key, all);
    // Put right as told, there's nothing more to say of it.
    const right = all[0] && this.#key(language, all[0].sentence);
    if (right && !this.#read.has(right)) this.#read.set(right, []);
    return all.filter((fix) => !this.#ignored.has(this.#fixKey(language, sentence, fix))).length;
  }

  #sentenceOf(view: EditorView, language: Language, shown: { from: number; to: number }): Token | undefined {
    return this.#sentencesIn(view, language).find((s) => s.from <= shown.from && shown.to <= s.to);
  }

  #pick(path: string, language: Language, view: EditorView, shown: Shown, rect: DOMRect) {
    const { fix } = shown;
    const wrong = view.state.sliceDoc(shown.from, shown.to).trim();
    this.#languages.showFix(language, fix, wrong, rect, {
      take: () => {
        takeFix(view, shown);
        const sentence = this.#sentenceOf(view, language, { from: shown.from, to: shown.from + fix.insert.length });
        // The rest of its fixes stand.
        if (sentence) {
          const rest = shownIn(view).filter((s) => s.from >= sentence.from && s.to <= sentence.to);
          this.#read.set(this.#key(language, sentence.text), rest.map((s) => ({ ...s.fix, from: s.from - sentence.from, to: s.to - sentence.from })));
        }
        this.#draw(path);
      },
      ignore: () => {
        const sentence = this.#sentenceOf(view, language, shown);
        if (sentence) this.#ignored.add(this.#fixKey(language, sentence.text, { ...fix, from: shown.from - sentence.from, to: shown.to - sentence.from }));
        for (const v of this.#views.get(path) ?? []) showFixes(v, shownIn(v).filter((s) => s.fix !== fix || s.from !== shown.from));
      },
    });
  }

  dispose() {
    clearTimeout(this.#prepare);
    for (const redraw of this.#redraws.values()) clearTimeout(redraw);
    for (const stop of this.correcting.values()) stop.abort();
  }
}
