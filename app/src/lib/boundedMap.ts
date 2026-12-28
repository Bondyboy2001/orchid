// A Map that keeps only its `max` most recently set entries: a cache of
// things worked out from text (a diagram, a parsed reply) that a view asks
// for again and again.
export class BoundedMap<K, V> extends Map<K, V> {
  constructor(readonly max: number) {
    super();
  }
  /** Set `key` as the newest entry, forgetting the oldest past `max`. */
  override set(key: K, value: V): this {
    this.delete(key);
    super.set(key, value);
    if (this.size > this.max) this.delete(this.keys().next().value!);
    return this;
  }
}
