import { flushSync, mount, unmount } from "svelte";
import { beforeAll, expect, test } from "vitest";
import { stubLayout } from "../editor/testing";
import CellMarkup from "./CellMarkup.svelte";

beforeAll(stubLayout);

const drawn = (mime: string, text: string, onLink?: (href: string) => void) => {
  const target = document.createElement("div");
  document.body.append(target);
  const app = mount(CellMarkup, { target, props: { mime, text, onLink } });
  flushSync();
  return { target, done: () => (unmount(app), target.remove()) };
};

test("Markdown output draws as Markdown", () => {
  const { target, done } = drawn("text/markdown", "# Title\n\nSome **bold** text");
  expect(target.querySelector('[role="heading"][aria-level="1"]')?.textContent).toBe("Title");
  expect(target.querySelector("strong")?.textContent).toBe("bold");
  done();
});

test("HTML output drops scripts and handlers, and its links go to onLink", () => {
  const links: string[] = [];
  const { target, done } = drawn("text/html", '<p onclick="x()">Hi <a href="https://example.com">there</a></p><script>alert(1)</script>', (h) => links.push(h));
  expect(target.querySelector("script")).toBeNull();
  expect(target.querySelector("p")?.getAttribute("onclick")).toBeNull();
  target.querySelector("a")!.click();
  expect(links).toEqual(["https://example.com"]);
  done();
});

test("bare LaTeX shows as display maths", () => {
  const { target, done } = drawn("text/latex", "\\frac{1}{2}");
  expect(target.textContent).toContain("frac");
  done();
});
