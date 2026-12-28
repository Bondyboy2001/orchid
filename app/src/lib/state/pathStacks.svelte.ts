import { SvelteMap } from "svelte/reactivity";

/** What is registered for each path, newest (or last raised) on top. The
 *  same PDF can show in two panes: each registers, a lookup gets the top
 *  one, and when one goes the other is found again. Reactive. */
export class PathStacks<T> {
  #stacks = new SvelteMap<string, readonly T[]>();

  /** Put `item` on top for `path` (or, not `onTop`, under what is there
   *  already); returns the function that takes it off. */
  push(path: string, item: T, onTop = true): () => void {
    const rest = this.#without(path, item);
    this.#stacks.set(path, onTop ? [...rest, item] : [item, ...rest]);
    return () => {
      const rest = this.#without(path, item);
      if (rest.length) this.#stacks.set(path, rest);
      else this.#stacks.delete(path);
    };
  }

  /** Bring `item` (already pushed) to the top for `path`. */
  raise(path: string, item: T) {
    const stack = this.#stacks.get(path);
    if (stack?.includes(item) && stack.at(-1) !== item) this.#stacks.set(path, [...this.#without(path, item), item]);
  }

  top(path: string): T | null {
    return this.#stacks.get(path)?.at(-1) ?? null;
  }

  /** Everything registered for `path`. */
  of(path: string): readonly T[] {
    return this.#stacks.get(path) ?? [];
  }

  /** Everything registered, with its path. */
  entries(): [string, T][] {
    return [...this.#stacks].flatMap(([path, stack]) => stack.map((item): [string, T] => [path, item]));
  }

  #without(path: string, item: T): T[] {
    return (this.#stacks.get(path) ?? []).filter((i) => i !== item);
  }
}
