const callbacks = new WeakMap<Element, () => void>();
let observer: ResizeObserver | undefined;

/** Calls `fn` when `el` changes size, until the returned function is called.
 *  One observer serves every element: a long chat holds hundreds. */
export function onResize(el: Element, fn: () => void): () => void {
  callbacks.set(el, fn);
  if (typeof ResizeObserver !== "undefined") {
    observer ??= new ResizeObserver((entries) => {
      for (const e of entries) callbacks.get(e.target)?.();
    });
  }
  observer?.observe(el);
  return () => {
    observer?.unobserve(el);
    callbacks.delete(el);
  };
}
