// A `.language` file: tab-separated text, a word a line, its columns named on
// the first line. The last four keep when each word is next asked; the table
// leaves them out. Other columns, and their order, are kept as found.
import { dayOf, daysAfter, daysBetween, daysUntil, FIRST, type Grade, isDay, kept, type Memory, remember } from "./schedule";

export const SHOWN = ["Word", "Translation", "Example", "Notes"] as const;
const KEPT = ["Reviewed", "Due", "Stability", "Difficulty"] as const;
type Column = (typeof SHOWN)[number] | (typeof KEPT)[number];
const COLUMNS: readonly Column[] = [...SHOWN, ...KEPT];

/** What a new file holds. */
export const EMPTY_LANGUAGE = `${COLUMNS.join("\t")}\n`;

/** New words asked in a day, on top of those due, unless more are asked for. */
export const NEW_A_DAY = 20;

export interface Due {
  /** Lines of the words due, and of those never asked. */
  due: number[];
  fresh: number[];
  /** How many were asked for the first time today. */
  begun: number;
}

/** `text` as a cell holds it. */
const cell = (text: string) => text.replace(/\s+/g, " ").trim();
/** Words are told apart by this. */
export const wordKey = (word: string) => word.normalize("NFC").toLowerCase();

export class WordList {
  /** Each line's cells, the names' line first. */
  readonly #lines: string[][];
  readonly #at: Record<Column, number>;

  constructor(text: string) {
    const lines = text.replace(/\r\n?/g, "\n").replace(/\n+$/, "").split("\n");
    this.#lines = lines.map((line) => line.split("\t"));
    let names = this.#lines[0]!;
    const found = names.map((name) => name.trim().toLowerCase());
    // A file with no names (emptied, or a plain list) gets them.
    if (!found.includes("word")) {
      this.#lines = [[...COLUMNS], ...(text.trim() ? this.#lines : [])];
      names = this.#lines[0]!;
      found.splice(0, found.length, ...names.map((name) => name.toLowerCase()));
    }
    const at = {} as Record<Column, number>;
    for (const column of COLUMNS) {
      at[column] = found.indexOf(column.toLowerCase());
      if (at[column] < 0) at[column] = names.push(column) - 1;
    }
    this.#at = at;
  }

  /** How many words; each is counted from 1, as its line is. */
  get size() {
    return this.#lines.length - 1;
  }

  get(row: number, column: Column): string {
    return this.#lines[row]?.[this.#at[column]] ?? "";
  }

  /** The line of each word, by `wordKey`. */
  readonly byWord = lazily(() => {
    const words = new Map<string, number>();
    for (let row = this.size; row > 0; row--) {
      const word = this.get(row, "Word");
      if (word) words.set(wordKey(word), row);
    }
    return words;
  });

  /** The words to ask on `today`: those due, the longest overdue first, then
   *  new ones in the file's order. A word with no translation can't be asked,
   *  and one there twice is asked once. */
  due(today: string): Due {
    const due: number[] = [];
    const fresh: number[] = [];
    let begun = 0;
    const words = this.byWord();
    for (let row = 1; row <= this.size; row++) {
      const word = this.get(row, "Word");
      if (!word || !this.get(row, "Translation") || words.get(wordKey(word)) !== row) continue;
      const day = this.get(row, "Due");
      if (this.get(row, "Reviewed") === today && FIRST.has(this.get(row, "Stability"))) begun++;
      if (!isDay(day)) fresh.push(row);
      else if (day <= today) due.push(row);
    }
    due.sort((a, b) => (this.get(a, "Due") < this.get(b, "Due") ? -1 : this.get(a, "Due") > this.get(b, "Due") ? 1 : a - b));
    return { due, fresh, begun };
  }

  #memory(row: number): Memory | null {
    const [stability, difficulty] = [Number(this.get(row, "Stability")), Number(this.get(row, "Difficulty"))];
    return stability > 0 && difficulty >= 1 ? { stability, difficulty } : null;
  }

  // Each change gives the file's new text; the list stays as it was.

  #text(lines: string[][]) {
    return `${lines.map((line) => line.join("\t")).join("\n")}\n`;
  }

  set(row: number, values: Partial<Record<Column, string>>): string {
    const lines = this.#lines.slice();
    const line = [...(lines[row] ?? [])];
    for (const [column, value] of Object.entries(values)) {
      const at = this.#at[column as Column];
      while (line.length <= at) line.push("");
      line[at] = cell(value);
    }
    while (line.length > 1 && !line.at(-1)) line.pop();
    lines[row] = line;
    return this.#text(lines);
  }

  add(values: Partial<Record<Column, string>>): string {
    return this.set(this.size + 1, values);
  }

  /** Add an empty line at `row`. */
  insert(row: number): string {
    return this.#text([...this.#lines.slice(0, row), this.#lines[0]!.map(() => ""), ...this.#lines.slice(row)]);
  }

  /** The line at `row` as it's written, for `restore` to put back. */
  line(row: number): string {
    return this.#lines[row]!.join("\t");
  }
  restore(line: string): string {
    return this.#text([...this.#lines, line.split("\t")]);
  }

  remove(row: number): string {
    return this.#text(this.#lines.filter((_, at) => at !== row));
  }

  /** Empty the shown columns from `from` to `to` on `rows`. */
  clear(rows: readonly number[], from: number, to: number): string {
    const lines = this.#lines.slice();
    for (const row of rows) {
      if (!lines[row]) continue;
      const line = [...lines[row]];
      for (const column of SHOWN.slice(from, to + 1)) if (this.#at[column] < line.length) line[this.#at[column]] = "";
      lines[row] = line;
    }
    return this.#text(lines);
  }

  grade(row: number, grade: Grade, now: Date): string {
    const today = dayOf(now);
    const last = this.get(row, "Reviewed");
    const memory = remember(this.#memory(row), grade, isDay(last) ? daysBetween(last, today) : 0);
    return this.set(row, {
      Reviewed: today,
      Due: daysAfter(today, daysUntil(memory)),
      Stability: kept(memory.stability),
      Difficulty: kept(memory.difficulty),
    });
  }
}

/** `make`, called the first time it's asked for. */
function lazily<T>(make: () => T): () => T {
  let made: { value: T } | undefined;
  return () => (made ??= { value: make() }).value;
}
