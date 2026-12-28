import { expect, test, vi } from "vitest";
import { docsCard } from "./docsCard";

test("draws a server's Markdown: signature first, web links live, the rest as text", async () => {
  const open = vi.fn();
  const dom = (await docsCard(
    "```rust\nalloc::vec\n```\n\n```rust\npub struct Vec<T>\n```\n\n---\n\nThe [`vec!`](`vec!`) macro, [here](https://a.b/).\n\n# Examples\n\n- one\n- `two`\n\n<b>x</b>",
    open,
  ))!;
  expect(dom.querySelector("pre")!.textContent).toBe("pub struct Vec<T>");
  expect([...dom.querySelectorAll("a")].map((a) => a.textContent)).toEqual(["here"]);
  dom.querySelector("a")!.click();
  expect(open).toHaveBeenCalledWith("https://a.b/");
  expect(dom.querySelector("h4")!.textContent).toBe("Examples");
  expect([...dom.querySelectorAll("li")].map((li) => li.textContent)).toEqual(["one", "two"]);
  expect(dom.querySelector("b, hr")).toBeNull();
});

test("a lone signature is kept; nothing said is no card", async () => {
  expect((await docsCard("```rust\ni32\n```", () => {}))!.textContent).toBe("i32");
  expect(await docsCard("\n", () => {})).toBeNull();
});
