import { describe, expect, test } from "vitest";
import { codeOutline, hasCodeOutline } from "./codeOutline";

const shown = (path: string, text: string) => codeOutline(path, text).map((h) => `${"  ".repeat(h.level - 1)}${h.text}@${h.line}`);

describe("codeOutline", () => {
  test("Python: classes hold their methods; strings and comments define nothing", () => {
    const text = ['"""Doc', "def not_this():", '"""', "import os", "class A(B):", '    """One line."""', "    async def go(self):", "        def inner(): ...", "    def stop(self): ...", "# def no():", "def main():", "    pass"].join("\n");
    expect(shown("a.py", text)).toEqual(["A@4", "  go()@6", "    inner()@7", "  stop()@8", "main()@10"]);
  });

  test("Rust: impl blocks hold their functions, `where` left out", () => {
    const text = ["pub struct P<T> {", "    x: T,", "}", "impl<T> Display for P<T> where T: Copy {", "    pub(crate) async fn go(&self) {}", "}", "/* fn no() {", "fn no2() {} */", "fn main() {", "    let a = 1;", "}"].join("\n");
    expect(shown("a.rs", text)).toEqual(["P@0", "impl<T> Display for P<T>@3", "  go()@4", "main()@8"]);
  });

  test("TypeScript: functions, arrows, classes and methods, not calls or branches", () => {
    const text = ["export function a(x: number) {", "  if (x) {", "  }", "  run(() => {", "  });", "}", "export const b = async (y: string): Promise<void> => {", "};", "const n = 3;", "class C {", "  #d(e: string) {", "    while (e) {", "    }", "  }", "}", "type T = string;", 'const g = "src/*.ts";', "interface I {}"].join("\n");
    expect(shown("a.ts", text)).toEqual(["a()@0", "b()@6", "C@9", "  #d()@10", "T@15", "I@17"]);
  });

  test("Julia, R, C, Go and shell", () => {
    expect(shown("a.jl", "function f!(x)\nend\ng(x) = x^2\nstruct S end\ny == g(2)\nh = 3")).toEqual(["f!()@0", "g()@2", "S@3"]);
    expect(shown("a.R", "f <- function(x) x\ny <- f(2)")).toEqual(["f()@0"]);
    expect(shown("a.c", "#include <stdio.h>\nstatic int add(int a, int b) {\n  return f(a);\n}\nint add2(int);\nint main(void)\n{\n  if (x) {\n  }\n}")).toEqual(["add()@1", "main()@5"]);
    expect(shown("a.go", "type T struct {\n}\nfunc (t *T) Go() {\n}")).toEqual(["T@0", "Go()@2"]);
    expect(shown("a.sh", "go() {\n  echo hi\n}\ngo")).toEqual(["go()@0"]);
  });

  test("only code has one", () => {
    expect(hasCodeOutline("a.py")).toBe(true);
    for (const p of ["a.csv", "a.json", "a.txt", "a.md", "Makefile"]) expect(hasCodeOutline(p)).toBe(false);
  });
});
