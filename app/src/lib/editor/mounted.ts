// Svelte components drawn by the editor's widgets. CodeMirror hands a reused
// DOM to the new, equal widget and destroys that one, so each is kept by its
// DOM.
import { type Component, mount, unmount } from "svelte";

const mounted = new WeakMap<HTMLElement, ReturnType<typeof mount>>();

export function mountIn<P extends Record<string, unknown>>(dom: HTMLElement, component: Component<P>, props: P) {
  mounted.set(dom, mount(component, { target: dom, props }));
}

export function unmountIn(dom: HTMLElement) {
  const app = mounted.get(dom);
  mounted.delete(dom);
  if (app) void unmount(app);
}
