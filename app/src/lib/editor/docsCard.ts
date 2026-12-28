// The card a name's documentation is read in (codeDocs.ts): the server's
// Markdown, drawn from the same parser and code colours as the copilot's
// replies. Elements only: nothing in it becomes HTML.
import { highlightNow, loadLanguage } from "../agent/highlight";
import { type Block, type Inline, parseMarkdown } from "../agent/markdown";

/** Where a name comes from, alone in a block over its signature (`alloc::string::String`). */
const PATH = /^[\w:.<>, ]+$/;

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className = ""): HTMLElementTagNameMap[K] {
  const dom = document.createElement(tag);
  if (className) dom.className = className;
  return dom;
}

function inline(into: Node, parts: readonly Inline[], openLink: (url: string) => void) {
  for (const p of parts) {
    if (p.t === "text") into.appendChild(document.createTextNode(p.v));
    else if (p.t === "code") into.appendChild(el("code")).textContent = p.v;
    else if (p.t === "br") into.appendChild(el("br"));
    else if (p.t === "math") into.appendChild(el("code")).textContent = p.tex;
    else if (p.t === "wikilink") into.appendChild(document.createTextNode(p.label));
    else if (p.t !== "link") inline(into.appendChild(el(p.t)), p.c, openLink);
    else if (!/^https?:\/\//i.test(p.href)) inline(into, p.c, openLink);
    else {
      const a = into.appendChild(el("a"));
      a.href = p.href;
      a.addEventListener("click", (e) => {
        e.preventDefault();
        openLink(p.href);
      });
      inline(a, p.c, openLink);
    }
  }
}

interface PendingCode {
  pre: HTMLElement;
  text: string;
  lang: string;
}

function fillCode(pre: HTMLElement, text: string, lang: string): boolean {
  const lines = highlightNow(text, lang);
  if (!lines) {
    pre.textContent = text;
    return lines === undefined;
  }
  pre.textContent = "";
  lines.forEach((line, i) => {
    if (i) pre.append("\n");
    for (const { text: part, cls } of line) {
      if (cls) pre.appendChild(el("span", cls)).textContent = part;
      else pre.append(part);
    }
  });
  return false;
}

function code(text: string, lang: string, pending: PendingCode[]): HTMLElement {
  const pre = el("pre");
  if (fillCode(pre, text, lang) && lang) pending.push({ pre, text, lang });
  return pre;
}

function blocks(into: HTMLElement, all: readonly Block[], openLink: (url: string) => void, pending: PendingCode[]) {
  for (const b of all) {
    if (b.t === "code") into.append(code(b.v.replace(/\n+$/, ""), b.lang, pending));
    else if (b.t === "p" || b.t === "task") inline(into.appendChild(el("p")), b.c, openLink);
    else if (b.t === "h") inline(into.appendChild(el("h4")), b.c, openLink);
    else if (b.t === "math") into.append(code(b.tex, "", pending));
    else if (b.t === "quote") blocks(into.appendChild(el("blockquote")), b.c, openLink, pending);
    else if (b.t === "list") {
      const list = into.appendChild(el(b.ordered ? "ol" : "ul"));
      if (b.ordered) (list as HTMLOListElement).start = b.start;
      for (const item of b.items) blocks(list.appendChild(el("li")), item, openLink, pending);
    } else if (b.t === "table") {
      const table = into.appendChild(el("table"));
      for (const row of [b.head, ...b.rows]) {
        const tr = table.insertRow();
        for (const cell of row) inline(tr.insertCell(), cell, openLink);
      }
    }
  }
}

/** The card for `markdown`, built synchronously without waiting for syntax
 *  grammars; any unhighlighted code blocks fill in once their grammar loads. */
export function docsCardNow(markdown: string, openLink: (url: string) => void): HTMLElement | null {
  let all = parseMarkdown(markdown);
  const [first, second] = all;
  if (first?.t === "code" && second?.t === "code" && PATH.test(first.v.trim())) all = all.slice(1);
  if (!all.length) return null;
  const dom = el("div", "cm-code-docs");
  dom.setAttribute("role", "tooltip");
  const pending: PendingCode[] = [];
  blocks(dom, all, openLink, pending);
  if (pending.length) {
    const langs = new Set(pending.map((p) => p.lang));
    void Promise.all([...langs].map((lang) => loadLanguage(lang).catch(() => false))).then(() => {
      for (const p of pending) fillCode(p.pre, p.text, p.lang);
    });
  }
  return dom;
}

/** The card for `markdown`, its links opened by `openLink`; null if it says nothing. */
export async function docsCard(markdown: string, openLink: (url: string) => void): Promise<HTMLElement | null> {
  return docsCardNow(markdown, openLink);
}
