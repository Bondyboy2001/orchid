// When a word is next asked: FSRS-6 with its default weights, the scheduler
// Anki uses, by days. A word is put off until it has a 90% chance of still
// being known. https://github.com/open-spaced-repetition

/** How well a word is known. */
export interface Memory {
  /** Days until there's a 90% chance of recalling it. */
  stability: number;
  /** 1 (easy) to 10. */
  difficulty: number;
}

export type Grade = "again" | "good";

const W = [0.212, 1.2931, 2.3065, 8.2956, 6.4133, 0.8334, 3.0194, 0.001, 1.8722, 0.1666, 0.796, 1.4835, 0.0614, 0.2629, 1.6483, 0.6014, 1.8729, 0.5425, 0.0912, 0.0658, 0.1542] as const;
const RATING: Record<Grade, number> = { again: 1, good: 3 };
const DECAY = -W[20];
const FACTOR = 0.9 ** (1 / DECAY) - 1;
/** The longest a word is put off: ten years. */
const MOST_DAYS = 3650;

const clamp = (n: number, low: number, high: number) => Math.min(high, Math.max(low, n));
const firstDifficulty = (rating: number) => W[4] - Math.exp(W[5] * (rating - 1)) + 1;

/** What `grade`, `days` after the last review, makes of `memory` (null for a new word). */
export function remember(memory: Memory | null, grade: Grade, days: number): Memory {
  const rating = RATING[grade];
  if (!memory) return { stability: W[rating - 1]!, difficulty: clamp(firstDifficulty(rating), 1, 10) };
  const { stability: s, difficulty: d } = memory;
  const recall = (1 + (FACTOR * Math.max(0, days)) / s) ** DECAY;
  const stability =
    grade === "good"
      ? s * (1 + Math.exp(W[8]) * (11 - d) * s ** -W[9] * (Math.exp(W[10] * (1 - recall)) - 1))
      : Math.min(W[11] * d ** -W[12] * ((s + 1) ** W[13] - 1) * Math.exp(W[14] * (1 - recall)), s / Math.exp(W[17] * W[18]));
  const moved = d - (W[6] * (rating - 3) * (10 - d)) / 9;
  return { stability: clamp(stability, 0.001, MOST_DAYS), difficulty: clamp(W[7] * firstDifficulty(4) + (1 - W[7]) * moved, 1, 10) };
}

export const daysUntil = (memory: Memory) => clamp(Math.round(memory.stability), 1, MOST_DAYS);

/** A number as the file keeps it. */
export const kept = (n: number) => n.toFixed(3);
/** The stability of a word asked once. */
export const FIRST: ReadonlySet<string> = new Set([kept(W[0]), kept(W[2])]);

const DAY = 86_400_000;
const pad = (n: number) => String(n).padStart(2, "0");

/** The day `date` is here, as `2026-12-25`. */
export const dayOf = (date: Date) => `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
/** Days as numbers, whatever the clocks do. */
const count = (day: string) => Date.parse(`${day}T00:00:00Z`) / DAY;
export const daysBetween = (from: string, to: string) => count(to) - count(from);
export const daysAfter = (day: string, days: number) => new Date((count(day) + days) * DAY).toISOString().slice(0, 10);
export const isDay = (text: string) => /^\d{4}-\d\d-\d\d$/.test(text) && !Number.isNaN(count(text));
