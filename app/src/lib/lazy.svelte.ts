import { lazy } from "./lazy";

/** Lazy-load a Svelte component once and expose its resolved default export
 *  synchronously via `$state.raw`, avoiding pending-frame flashes on remount
 *  without duplicating `{#await}` template markup. */
export function lazyComponent<T>(load: () => Promise<{ default: T }>) {
  let value = $state.raw<T | undefined>(undefined);
  const component = lazy(() => load().then((m) => (value = m.default)));
  return {
    get value(): T | undefined {
      if (!value) void component.load().catch(() => {});
      return value;
    },
    load: component.load,
  };
}
