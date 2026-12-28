import { describe, expect, test } from "vitest";
import languageNames from "../fixtures/languageNames.json";
import { canonicalLanguage, exerciseAppend, languageChanges, notebookLanguage, notebookTemplate } from "./notebook";
import { applyChanges } from "../textChange";

test.each(Object.entries(languageNames))("%j is what the shell calls %s", (name, language) => {
  expect(canonicalLanguage(name)).toBe(language);
});

describe("notebook language", () => {
  test.each(["zig", "kt", "kotlin", "hs", "haskell", "ml", "ocaml", "cs", "c#", "csharp", "scala", "lean", "lean4", "swift", "lua", "php"])("recognizes %s cells", (fence) => {
    expect(notebookLanguage(notebookTemplate(fence))).toBe(fence);
  });

  test("isn't manim: a scene is drawn, not a cell", () => {
    expect(notebookLanguage("```manim\nx\n```\n\n```py\ny\n```")).toBe("py");
  });

  test("is read from code fences or a legacy header", () => {
    expect(notebookLanguage(notebookTemplate("julia"))).toBe("julia");
    expect(notebookLanguage("---\ntitle: x\nlanguage: \"Python\"\n---\nbody")).toBe("python");
    expect(notebookLanguage("---\nlanguage: r\n...\nbody")).toBe("r");
    expect(notebookLanguage("no frontmatter\nlanguage: r")).toBeNull();
    expect(notebookLanguage("---\nlanguage:\n---\n")).toBeNull();
  });

  test("a new notebook has one empty cell of its language", () => {
    expect(notebookTemplate("r")).toBe("\n```r\n\n```\n");
  });

  test("changing it rewrites the frontmatter and the old language's fences", () => {
    const text = "---\nlanguage: python\n---\n\nProse.\n\n```python\nx = 1\n```\n\n```\ny = 2\n```\n\n```mermaid\ngraph TD\n```\n\n- ```python\n  z = 3\n  ```\n";
    expect(applyChanges(text, languageChanges(text, "julia"))).toBe(
      "---\nlanguage: julia\n---\n\nProse.\n\n```julia\nx = 1\n```\n\n```julia\ny = 2\n```\n\n```mermaid\ngraph TD\n```\n\n- ```julia\n  z = 3\n  ```\n",
    );
  });

  test("a fence's content that looks like a fence isn't one", () => {
    const text = "---\nlanguage: python\n---\n````python\n```python\n````\n";
    expect(applyChanges(text, languageChanges(text, "r"))).toBe("---\nlanguage: r\n---\n````r\n```python\n````\n");
  });

  test("changing a headerless notebook leaves diagrams and other languages alone", () => {
    const text = "```mermaid\ngraph TD\n```\n\n```rust\nx\n```\n\n```js\ny\n```";
    expect(notebookLanguage(text)).toBe("rust");
    expect(applyChanges(text, languageChanges(text, "r"))).toBe(text.replace("rust", "r"));
  });

  test("choosing a language for prose adds an empty cell without YAML", () => {
    expect(applyChanges("x", languageChanges("x", "r"))).toBe("x\n" + notebookTemplate("r"));
  });
});

describe("exerciseAppend", () => {
  test("adds a heading and an empty cell after a blank line, caret in the cell", () => {
    const text = "---\nlanguage: python\n---\n\n```python\nx = 1\n```\n";
    const add = exerciseAppend(text, "  9-1. Restaurant:\n make a  class ", "python")!;
    const next = text + add.insert;
    expect(next.endsWith("\n\n## 9-1. Restaurant: make a class\n\n```python\n\n```\n")).toBe(true);
    expect(next.slice(add.caret - 10, add.caret + 4)).toBe("```python\n\n```");
    expect(next.slice(0, add.caret).endsWith("```python\n")).toBe(true);
  });
  test("pads a text with no final newline, and ignores an empty selection", () => {
    expect(exerciseAppend("a", "B", "julia")!.insert.startsWith("\n\n## B")).toBe(true);
    expect(exerciseAppend("a\n\n", "B", "julia")!.insert.startsWith("## B")).toBe(true);
    expect(exerciseAppend("a", "  \n ", "julia")).toBeNull();
  });
});
