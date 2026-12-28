// How the note history and trash dialogs name a time: its day, then its time.
import { formatDate } from "./dates";

/** "Today", "Yesterday", or the date ("20 Oct", with the year if not this one). */
export function versionDay(at: number, now = Date.now()): string {
  const d = new Date(at);
  const today = new Date(now);
  const start = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const days = Math.round((start(today) - start(d)) / 86_400_000);
  if (days <= 0) return "Today";
  if (days === 1) return "Yesterday";
  return formatDate(d, d.getFullYear() === today.getFullYear() ? "D MMM" : "D MMM YYYY");
}

/** `items` (newest first) in runs of one day, each with its index. */
export function byDay<T>(items: readonly T[], at: (item: T) => number): { day: string; items: { item: T; i: number }[] }[] {
  const out: { day: string; items: { item: T; i: number }[] }[] = [];
  items.forEach((item, i) => {
    const day = versionDay(at(item));
    if (out.at(-1)?.day === day) out.at(-1)!.items.push({ item, i });
    else out.push({ day, items: [{ item, i }] });
  });
  return out;
}

/** "14:05" */
export const versionTime = (at: number) => formatDate(new Date(at), "HH:mm");
