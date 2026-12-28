// Moment.js-style date formats (the subset Obsidian users write in daily-note
// settings), in local time with English names. No dependency.

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const DAY_MS = 86_400_000;

const pad = (n: number, width = 2) => String(n).padStart(width, "0");
/** Days since the epoch for a local calendar date (immune to DST). */
const dayNumber = (d: Date) => Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / DAY_MS;

function ordinal(n: number) {
  const tens = n % 100;
  if (tens >= 11 && tens <= 13) return `${n}th`;
  return n + (["th", "st", "nd", "rd"][n % 10] ?? "th");
}

/** ISO week-numbering year and week of `d`. */
function isoWeek(d: Date): { year: number; week: number } {
  const thursday = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 3 - ((d.getDay() + 6) % 7));
  const year = thursday.getFullYear();
  return { year, week: 1 + Math.floor((dayNumber(thursday) - dayNumber(new Date(year, 0, 1))) / 7) };
}

const dayOfYear = (d: Date) => dayNumber(d) - dayNumber(new Date(d.getFullYear(), 0, 1)) + 1;
const hour12 = (d: Date) => d.getHours() % 12 || 12;

const FORMATTERS: Record<string, (d: Date) => string> = {
  YYYY: (d) => String(d.getFullYear()),
  YY: (d) => pad(d.getFullYear() % 100),
  Q: (d) => String(Math.floor(d.getMonth() / 3) + 1),
  MMMM: (d) => MONTHS[d.getMonth()],
  MMM: (d) => MONTHS[d.getMonth()].slice(0, 3),
  MM: (d) => pad(d.getMonth() + 1),
  M: (d) => String(d.getMonth() + 1),
  DDDD: (d) => pad(dayOfYear(d), 3),
  DDD: (d) => String(dayOfYear(d)),
  DD: (d) => pad(d.getDate()),
  Do: (d) => ordinal(d.getDate()),
  D: (d) => String(d.getDate()),
  dddd: (d) => DAYS[d.getDay()],
  ddd: (d) => DAYS[d.getDay()].slice(0, 3),
  dd: (d) => DAYS[d.getDay()].slice(0, 2),
  d: (d) => String(d.getDay()),
  E: (d) => String(d.getDay() || 7),
  GGGG: (d) => String(isoWeek(d).year),
  WW: (d) => pad(isoWeek(d).week),
  W: (d) => String(isoWeek(d).week),
  HH: (d) => pad(d.getHours()),
  H: (d) => String(d.getHours()),
  hh: (d) => pad(hour12(d)),
  h: (d) => String(hour12(d)),
  mm: (d) => pad(d.getMinutes()),
  m: (d) => String(d.getMinutes()),
  ss: (d) => pad(d.getSeconds()),
  s: (d) => String(d.getSeconds()),
  A: (d) => (d.getHours() < 12 ? "AM" : "PM"),
  a: (d) => (d.getHours() < 12 ? "am" : "pm"),
  X: (d) => String(Math.floor(d.getTime() / 1000)),
  x: (d) => String(d.getTime()),
};

/** Longest first, so `MMMM` is never read as `MM` + `MM`. */
const TOKENS = Object.keys(FORMATTERS).sort((a, b) => b.length - a.length);

type Part = { token: string } | { literal: string };

function tokenize(format: string): Part[] {
  const parts: Part[] = [];
  let i = 0;
  while (i < format.length) {
    if (format[i] === "[") {
      const close = format.indexOf("]", i + 1);
      if (close > i) {
        parts.push({ literal: format.slice(i + 1, close) });
        i = close + 1;
        continue;
      }
    }
    const token = TOKENS.find((t) => format.startsWith(t, i));
    if (token) {
      parts.push({ token });
      i += token.length;
    } else {
      parts.push({ literal: format[i] });
      i++;
    }
  }
  return parts;
}

export function formatDate(date: Date, format: string): string {
  return tokenize(format)
    .map((p) => ("token" in p ? FORMATTERS[p.token](date) : p.literal))
    .join("");
}
