import { beforeAll, expect, test } from "vitest";
import { preloadTextWasm } from "../wasm/textWasm";
import { linkMentionInText } from "./mentions";

beforeAll(async () => {
  expect(await preloadTextWasm()).toBe(true);
});

for (const size of [1, 5000]) {
  test(`mention priority and protected regions, padding ${size}`, () => {
    const prefix = [
      "---", "name: Rose", "...", "  ~~~~", "Rose", "~~~", "Rose", "~~~~",
      "`Rose` [[Rose]] [Rose](x) https://example.org/Rose Roses", "x".repeat(size),
    ].join("\n") + "\n";
    const text = prefix + "rose here\nRose there";
    expect(linkMentionInText(text, 12, "Rose")).toBe(prefix + "rose here\n[[Rose]] there");
    for (const line of [2, 7, 9, 20]) {
      expect(linkMentionInText(text, line, "Rose")).toBe(prefix + "[[Rose|rose]] here\nRose there");
    }
    expect(linkMentionInText(prefix, 5, "Rose")).toBe(prefix);
    expect(linkMentionInText(prefix + "🌹 café", 11, "café")).toBe(prefix + "🌹 [[café]]");
  });
}
