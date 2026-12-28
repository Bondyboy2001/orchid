import type { CssSnippet } from "./ipc/backend";

const ATTR = "data-orchid-snippet";

export function applySnippets(snippets: readonly CssSnippet[]): void {
  if (typeof document === "undefined" || !document.head) return;
  for (const el of document.head.querySelectorAll(`style[${ATTR}]`)) el.remove();
  for (const s of snippets) {
    const style = document.createElement("style");
    style.setAttribute(ATTR, s.name);
    style.textContent = s.css;
    document.head.appendChild(style);
  }
}
