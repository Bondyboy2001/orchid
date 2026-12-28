import { describe, expect, it } from "vitest";
import { parseScene } from "./scene";

describe("parseScene", () => {
  it("reads a file excalidraw.com saved", () => {
    const text = JSON.stringify({
      type: "excalidraw",
      version: 2,
      source: "https://excalidraw.com",
      elements: [{ id: "a", type: "rectangle" }],
      appState: { viewBackgroundColor: "#fff" },
      files: {},
    });
    expect(parseScene(text)).toEqual({ elements: [{ id: "a", type: "rectangle" }], appState: { viewBackgroundColor: "#fff" }, files: {} });
  });

  it("treats an empty file as an empty drawing", () => {
    expect(parseScene("")).toEqual({ elements: [], appState: {}, files: {} });
    expect(parseScene(" \n")).toEqual({ elements: [], appState: {}, files: {} });
  });

  it("fills in what a hand-written file leaves out", () => {
    expect(parseScene('{"elements":[]}')).toEqual({ elements: [], appState: {}, files: {} });
  });

  it("refuses what isn't a drawing", () => {
    expect(parseScene("{")).toBeNull();
    expect(parseScene("[]")).toBeNull();
    expect(parseScene('{"type":"excalidrawlib","libraryItems":[]}')).toBeNull();
    expect(parseScene('{"nodes":[],"edges":[]}')).toBeNull();
  });
});
