import { expect, test } from "vitest";
import { isMarked, marked } from "./exported";
import { covers, keepTogether } from "./notePage";

test("a note's export knows its own PDF, until something is written after it", () => {
  const pdf = new TextEncoder().encode("%PDF-1.4 … %%EOF");
  const ours = marked(pdf);
  expect(isMarked(ours)).toBe(true);
  expect(isMarked(pdf)).toBe(false);
  expect(isMarked(new Uint8Array())).toBe(false);
  expect(isMarked(new Uint8Array([...ours, ...new TextEncoder().encode("a highlight")]))).toBe(false);
});

test("a font face goes in the page only if it draws some of the note", () => {
  const chars = new Set([0x41, 0x3b1]); // A α
  expect(covers("", chars)).toBe(true);
  expect(covers("U+0-FF, U+131", chars)).toBe(true);
  expect(covers("U+3??", chars)).toBe(true);
  expect(covers("U+400-4FF", chars)).toBe(false);
});

test("pages don't end after a heading or inside a short block, but may inside a long one", () => {
  const page = document.createElement("div");
  const line = (cls: string, text = "x") => `<div class="cm-line ${cls}">${text}</div>`;
  const code = (n: number) => line("cm-codeblock cm-codeblock-first") + line("cm-codeblock").repeat(n) + line("cm-codeblock cm-codeblock-last");
  const stays = (html: string) => {
    page.innerHTML = `<div class="cm-content">${html}</div>`;
    keepTogether(page);
    return [...page.querySelectorAll(".cm-line")].map((l) => l.classList.contains("print-stay"));
  };
  expect(stays(line("cm-h2") + line("", "") + line(""))).toEqual([true, true, false]);
  expect(stays(code(2))).toEqual([true, true, true, false]);
  expect(stays(code(60))).not.toContain(true);
});
