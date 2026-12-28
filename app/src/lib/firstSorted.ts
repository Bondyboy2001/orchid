/** The first `n` of `items` in `order`, as a (stable) sort then slice would
 *  give them, without sorting them all: a picker shows a few of many. */
export function firstSorted<T>(items: Iterable<T>, n: number, order: (a: T, b: T) => number): T[] {
  const out: T[] = [];
  if (n <= 0) return out;
  for (const item of items) {
    if (out.length === n && order(item, out[n - 1]) >= 0) continue;
    // After any it ties with, as a stable sort keeps them.
    let [lo, hi] = [0, out.length];
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (order(item, out[mid]) < 0) hi = mid;
      else lo = mid + 1;
    }
    out.splice(lo, 0, item);
    if (out.length > n) out.pop();
  }
  return out;
}
