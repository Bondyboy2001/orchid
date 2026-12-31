import { expect, test, vi } from "vitest";
import { diagramError, diagramFails, renderDiagram } from "./render";

/** Why Pele can't draw `source`, once it has tried. */
async function reason(source: string) {
  await new Promise<void>((done) => renderDiagram(source, document.createElement("div"), done));
  return diagramError(source);
}

test("a diagram that can't be drawn says what is wrong, and where", async () => {
  await vi.waitFor(async () => expect(await reason("graph TD\nA-->")).toBe("Line 2: ends too early"));
  expect(await reason("graph TD\nA --> B\nB[one --> C")).toMatch(/^Line 3: /);
  expect(await reason("sequenceDiagram\nA->>")).toBe("Line 2: ends too early");
  expect(await reason('pie\n "a" : x')).toBe("Line 2: unexpected “x”");
  expect(await reason("foo\nbar")).toBe("Unknown diagram type");
  expect(diagramFails("foo\nbar")).toBe(true);
});
