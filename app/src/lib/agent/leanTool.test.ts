import { describe, expect, test, vi } from "vitest";
import { leanTool, type LeanToolDeps } from "./leanTool";

function deps(reading: { errors: { line: number; text: string }[]; text: string }): LeanToolDeps {
  return {
    vaultPath: (p) => p,
    flush: vi.fn(async () => {}),
    check: vi.fn(async () => reading),
  };
}

describe("leanTool", () => {
  test("refuses non-Lean files", async () => {
    const reply = await leanTool(deps({ errors: [], text: "" }), { path: "note.md" });
    expect(reply.isError).toBe(true);
    expect(reply.text).toContain("isn't a Lean file");
  });

  test("reports clean checks and flags sorry or custom axioms", async () => {
    expect(await leanTool(deps({ errors: [], text: "> [!theorem] Theorem — **ok**" }), { path: "a.lean" }))
      .toEqual({ text: "It checks with no errors.", isError: false });

    expect(await leanTool(deps({ errors: [], text: "**Not proven: the file leaves this out.**" }), { path: "a.lean" }))
      .toEqual({ text: "It checks with no errors (contains sorry).", isError: false });

    expect(await leanTool(deps({ errors: [], text: "**Assumed, not proven.**" }), { path: "a.lean" }))
      .toEqual({ text: "It checks with no errors (uses custom axioms).", isError: false });
  });

  test("returns line-numbered errors when Lean fails", async () => {
    const reply = await leanTool(
      deps({ errors: [{ line: 12, text: "unsolved goals\n⊢ 1 = 2" }], text: "" }),
      { path: "bad.lean" },
    );
    expect(reply.isError).toBe(false);
    expect(reply.text).toContain("1 error");
    expect(reply.text).toContain("Line 12: unsolved goals");
  });

  test("includes English translation when requested", async () => {
    const reply = await leanTool(
      deps({ errors: [], text: "> [!theorem] Theorem — **one**\n> $1 = 1$." }),
      { path: "a.lean", english: true },
    );
    expect(reply.text).toContain("It checks with no errors.");
    expect(reply.text).toContain("Theorem — **one**");
  });
});
