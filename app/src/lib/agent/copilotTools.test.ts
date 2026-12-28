import { describe, expect, test } from "vitest";
import { pdfAnnotationsTool } from "./pdfTool";
import { chatJson } from "./history";
import type { Item } from "./transcript";

describe("pdfAnnotationsTool", () => {
  test("one short line each: 1-based page, colour by name, what it is, its text on one line", async () => {
    const reply = await pdfAnnotationsTool(
      {
        vaultPath: (p) => p,
        annotations: () => [
          { key: "1", kind: "Text", page: 2, colour: "rgb(105, 219, 124)", text: "Key\n  theorem", deletable: true, rect: [0, 0, 10, 10] },
          { key: "2", kind: "Comment", page: 4, colour: "", text: "Check proof", deletable: true, rect: [0, 0, 10, 10] },
          { key: "3", kind: "Text", page: 6, colour: "rgb(1, 2, 3)", text: "", deletable: false, rect: [0, 0, 10, 10] },
        ],
      },
      { path: "paper.pdf" },
    );
    expect(reply.isError).toBe(false);
    expect(reply.text).toBe("3 annotations in “paper.pdf”:\n- p. 3 green highlight: Key theorem\n- p. 5 comment: Check proof\n- p. 7 highlight");
  });

  test("refuses non-PDF files", async () => {
    const reply = await pdfAnnotationsTool(
      { vaultPath: (p) => p, annotations: () => [] },
      { path: "note.md" },
    );
    expect(reply.isError).toBe(true);
  });
});

describe("chatJson", () => {
  test("strips redundant tool.changes in checkpointed turns", () => {
    const items: Item[] = [
      { kind: "user", id: 1, text: "edit", context: [], checkpoint: "cp-1" },
      {
        kind: "tool",
        id: 2,
        toolCallId: "t1",
        title: "Edit",
        toolKind: "edit",
        status: "completed",
        locations: [],
        content: [],
        diffs: [],
        changes: [{ path: "a.md", before: "old", after: "new" }],
        command: null,
      },
    ];
    const parsed = JSON.parse(
      chatJson({ id: "c1", title: "edit", notes: [], agent: "devin", sessionId: null, created: 1, updated: 1 }, items),
    );
    expect(parsed.items[1].changes).toBeUndefined();
  });
});
