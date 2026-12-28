import { describe, expect, test } from "vitest";
import { embedAt, withoutEmbed } from "./embeds";

describe("embedAt", () => {
  const line = "See ![[Plan 1.png|300]] and ![shot](.attachments/My%20shot.png) or ![x](https://e.com/a.png).";

  test("finds the wiki or Markdown embed around an offset", () => {
    expect(embedAt(line, 4)).toEqual({ from: 4, to: 23, target: "Plan 1.png", markdown: false });
    expect(embedAt(line, 10)).toMatchObject({ target: "Plan 1.png" });
    expect(embedAt(line, 28)).toEqual({ from: 28, to: 63, target: ".attachments/My%20shot.png", markdown: true });
  });

  test("is null away from an embed, or for a web image", () => {
    expect(embedAt(line, 0)).toBeNull();
    expect(embedAt(line, 70)).toBeNull();
    expect(embedAt("![[Note#Part]]", 0)).toMatchObject({ target: "Note" });
  });
});

describe("Markdown images with brackets", () => {
  test.each([
    '![a](pic.png "Parsing (top to bottom).")',
    "![a](pic.png 'Parsing (top to bottom).')",
    String.raw`![a](pic.png "say \"hi :)\" (ok).")`,
  ])("a title's brackets don't end the embed: %s", (image) => {
    expect(embedAt(`${image} after (x)`, 3)).toEqual({ from: 0, to: image.length, target: "pic.png", markdown: true });
  });

  test("nor do a path's", () => {
    expect(embedAt("![a](Foo_(bar).png) after", 3)).toEqual({ from: 0, to: 19, target: "Foo_(bar).png", markdown: true });
  });
});

describe("withoutEmbed", () => {
  test("drops the whole line when the embed was all of it", () => {
    expect(withoutEmbed("a\n![[x.png]]\nb", 2, 12)).toEqual({ from: 2, to: 13 });
    expect(withoutEmbed("a\n![[x.png]]", 2, 12)).toEqual({ from: 1, to: 12 });
    expect(withoutEmbed("![[x.png]]", 0, 10)).toEqual({ from: 0, to: 10 });
  });

  test("otherwise just the embed, and one space beside it", () => {
    expect(withoutEmbed("see ![[x.png]] here", 4, 14)).toEqual({ from: 4, to: 15 });
    expect(withoutEmbed("see ![[x.png]]", 4, 14)).toEqual({ from: 3, to: 14 });
  });
});
