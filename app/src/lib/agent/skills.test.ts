import bookPaths from "./skills/textbook/book-paths.json";
import { isMarkdownBook } from "../paths";
import { expect, test } from "vitest";
import { builtinSkillBody, requestedSkill, skillNames } from "./skills";

const skills = skillNames(["/skills/undo/SKILL.md", "/skills/textbook/SKILL.md", "/skills/review/SKILL.md", "/skills/summarize/SKILL.md"]);

test("skill names keep built-in commands reserved and include builtin descriptions", () => {
  expect(skills.map((s) => s.name)).toEqual(["textbook", "review", "summarize"]);
  expect(skills[0].description).toMatch(/Audit or repair converted textbook/);
  expect(skills[1].description).toMatch(/Read-only review/);
  expect(skills[2]).toEqual({ name: "summarize", path: "/skills/summarize/SKILL.md" });
  expect(requestedSkill("/review this", skills, [])?.name).toBe("review");
  expect(requestedSkill("/summarize this", skills, [])?.name).toBe("summarize");
});

test("textbook triggers on slash command anywhere in text or textbook/OCR cleanup requests on a note", () => {
  expect(requestedSkill("/textbook", skills, [])).toBeUndefined();
  expect(requestedSkill("/textbook Books/My Intro.md", skills, [])?.name).toBe("textbook");
  expect(requestedSkill("please clean this up with /textbook", skills, ["Intro.book.md"])?.name).toBe("textbook");
  expect(requestedSkill("run /review on chapter 2.", skills, [])?.name).toBe("review");
  expect(requestedSkill("check Books/textbook/ch1.md", skills, [])).toBeUndefined();
  expect(requestedSkill("Clean up this textbook note", skills, ["Books/Book.md"])?.name).toBe("textbook");
  expect(requestedSkill("Audit OCR in [[Books/Book.md]]", skills, [])?.name).toBe("textbook");
  expect(requestedSkill("Fix the converted textbook", skills, ["Books/Book.md"])?.name).toBe("textbook");
  expect(requestedSkill("Clean up this textbook", skills, [])).toBeUndefined();
  expect(requestedSkill("How do I clean up this textbook?", skills, ["Books/Book.md"])).toBeUndefined();
  expect(requestedSkill("Summarize this textbook", skills, ["Books/Book.md"])).toBeUndefined();
  expect(requestedSkill("Convert this PDF to Markdown", skills, ["Books/Book.md"])).toBeUndefined();
});

test("textbook excludes notebooks and non-book notes even with explicit commands", () => {
  for (const path of ["study.notebook", "Books/Study.NOTEBOOK", "Books/foo.notebook.md", "work.md", "Books/../work.md", "Books/a.qmd"]) {
    expect(requestedSkill("/textbook", skills, [path])).toBeUndefined();
    expect(requestedSkill("Fix the converted textbook", skills, [path])).toBeUndefined();
  }
  expect(requestedSkill("/textbook", skills, ["Books/Intro.md", "study.notebook"])).toBeUndefined();
  expect(requestedSkill("/textbook study.notebook", skills, ["Books/Intro.md"])).toBeUndefined();
});

test("editor and skill follow the shared book path rules", () => {
  for (const [path, expected] of Object.entries(bookPaths)) {
    expect(isMarkdownBook(path), path).toBe(expected);
    expect(!!requestedSkill("/textbook " + path, skills, []), path).toBe(expected);
    expect(!!requestedSkill("/textbook", skills, [path]), path).toBe(expected);
  }
  for (const link of ["notes.md", "Books/../notes.md", "study.ipynb", "Books/study.notebook"]) {
    expect(requestedSkill("/textbook " + link, skills, ["Books/Other.md"])).toBeUndefined();
  }
});

test("review triggers on /review or explicit error-check requests without hijacking textbook cleanup or explanations", () => {
  expect(requestedSkill("review this note for math, spelling and formatting errors", skills, ["Notes/Linear Algebra.md"])?.name).toBe("review");
  expect(requestedSkill("proofread this", skills, ["Notes/Linear Algebra.md"])?.name).toBe("review");
  expect(requestedSkill("check this file for typos and math mistakes", skills, ["Books/Book.md"])?.name).toBe("review");
  expect(requestedSkill("How do I review this note?", skills, ["Notes/Linear Algebra.md"])).toBeUndefined();
  expect(requestedSkill("Don't review this note for errors", skills, ["Notes/Linear Algebra.md"])).toBeUndefined();
});

test("textbook skill appends benchmark rules only for benchmark prompts", () => {
  const normal = builtinSkillBody("textbook", "/textbook Books/Intro.md") ?? "";
  const bench = builtinSkillBody("textbook", "/textbook run a one-shot benchmark on Books/Intro.md") ?? "";
  const benchIng = builtinSkillBody("textbook", "/textbook benchmarking Books/Intro.md") ?? "";
  expect(normal).not.toContain("# Textbook Benchmarking Rules");
  expect(bench).toContain("# Textbook Benchmarking Rules");
  expect(benchIng).toContain("# Textbook Benchmarking Rules");
  expect(benchIng.length).toBeGreaterThan(normal.length);
  expect(builtinSkillBody("review", "/review") ?? "").toContain("strictly read-only");
});

test("textbook skill loads REPAIR.md only when manual edits are in scope and routes PDF comparisons", () => {
  const cleanup = builtinSkillBody("textbook", "/textbook clean up Books/Intro.md") ?? "";
  const targeted = builtinSkillBody("textbook", "/textbook repair chapter 2 equations") ?? "";
  const reviewOnly = builtinSkillBody("textbook", "/textbook review Books/Intro.md against the PDF (read-only)") ?? "";
  const compareOnly = builtinSkillBody("textbook", "Compare this textbook with the PDF") ?? "";
  const previewOnly = builtinSkillBody("textbook", "/textbook preview fixes on Books/Intro.md (dry-run)") ?? "";
  const autoOnly = builtinSkillBody("textbook", "/textbook automatic only on Books/Intro.md") ?? "";
  const oneShotBench = builtinSkillBody("textbook", "/textbook run a one-shot benchmark on Books/Intro.md") ?? "";
  const e2eBench = builtinSkillBody("textbook", "/textbook run end-to-end benchmark on Books/Intro.md") ?? "";

  expect(cleanup).toContain("## Manual Repair Protocol");
  expect(targeted).toContain("## Manual Repair Protocol");
  expect(e2eBench).toContain("## Manual Repair Protocol");
  expect(e2eBench).toContain("# Textbook Benchmarking Rules");

  for (const body of [reviewOnly, compareOnly, previewOnly, autoOnly, oneShotBench]) {
    expect(body).not.toContain("## Manual Repair Protocol");
  }
  expect(requestedSkill("Compare this textbook with the PDF", skills, ["Books/Book.md"])?.name).toBe("textbook");
  expect(requestedSkill("Compare this note with the PDF", skills, ["Notes/Scratch.md"])).toBeUndefined();
});

test("cleanup and review requests that ask to explain results still trigger", () => {
  expect(requestedSkill("Clean up this textbook and explain what changed", skills, ["Books/Book.md"])?.name).toBe("textbook");
  expect(requestedSkill("Review this note and explain why eq. 3 is wrong", skills, ["Notes/LA.md"])?.name).toBe("review");
  expect(requestedSkill("Explain how to clean up this textbook", skills, ["Books/Book.md"])).toBeUndefined();
});

test("textbook requests distinguish constraints from negated actions", () => {
  const paths = ["Books/Intro.md"];
  for (const request of ["Clean up this textbook without changing bold math", "Audit OCR but don't change the PDF", "Audit this textbook without fixing it"]) {
    expect(requestedSkill(request, skills, paths)?.name).toBe("textbook");
  }
  for (const request of ["Don't clean up this textbook", "Do not audit OCR", "Avoid textbook cleanup", "Read this textbook without fixing it", "Never repair this textbook"]) {
    expect(requestedSkill(request, skills, paths)).toBeUndefined();
  }
});

test("textbook separates inspection from requests to apply corrections", () => {
  const body = (request: string) => builtinSkillBody("textbook", "/textbook " + request);
  for (const request of [
    "audit Books/Intro.md",
    "review chapter 2 against the PDF",
    "compare chapter 1 and chapter 2",
    "full cleanup with no manual edits",
    "only run the mechanical pass",
    "compare with the PDF and fix errors (read-only)",
  ]) {
    expect(body(request), request).not.toContain("## Manual Repair Protocol");
  }
  for (const request of [
    "compare with the PDF and fix errors",
    "audit and repair chapter 2",
    "review and correct the equations",
    "review chapter 2 and join the split code blocks",
    "audit and convert algorithm tables to callouts",
    "full cleanup without editing the PDF",
  ]) {
    expect(body(request), request).toContain("## Manual Repair Protocol");
  }
});

test("book cleanup requests activate textbook only on eligible book paths and respect negation", () => {
  expect(requestedSkill("Clean up this book", skills, ["Books/Linear Algebra.md"])?.name).toBe("textbook");
  expect(requestedSkill("Fix the equations in this book", skills, ["Books/Linear Algebra.md"])?.name).toBe("textbook");
  expect(requestedSkill("Clean up this book", skills, ["Notes/Scratch.md"])).toBeUndefined();
  expect(requestedSkill("Don't clean up this book", skills, ["Books/Linear Algebra.md"])).toBeUndefined();
});

test("a negated PDF comparison does not activate textbook", () => {
  expect(requestedSkill("Don't compare this textbook with the PDF", skills, ["Books/Intro.md"])).toBeUndefined();
  expect(requestedSkill("Don't check this textbook against the PDF", skills, ["Books/Intro.md"])).toBeUndefined();
});

test("textbook handles post-noun fix and PDF verification requests without stray supplement frontmatter", () => {
  expect(requestedSkill("Review this textbook and fix the errors", skills, ["Books/Intro.md"])?.name).toBe("textbook");
  expect(requestedSkill("Check this textbook against the PDF", skills, ["Books/Intro.md"])?.name).toBe("textbook");
  expect(requestedSkill("Verify this book against the PDF", skills, ["Books/Intro.md"])?.name).toBe("textbook");
  expect(builtinSkillBody("textbook", "Check this textbook against the PDF")).not.toContain("## Manual Repair Protocol");
  expect(builtinSkillBody("textbook", "Verify this book against the PDF")).not.toContain("## Manual Repair Protocol");
  expect(builtinSkillBody("textbook", "Check this textbook against the PDF and fix errors")).toContain("## Manual Repair Protocol");
  const full = builtinSkillBody("textbook", "/textbook run end-to-end benchmark on Books/Intro.md") ?? "";
  expect(full).not.toContain("name: textbook-repair");
  expect(full).not.toContain("name: textbook-benchmark");
});
