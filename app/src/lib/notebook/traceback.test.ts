import { describe, expect, it } from "vitest";
import { failingLines, markFrames } from "./traceback";

const E = "\u001b";
const colour = (n: number, count: number) =>
  [
    `${E}[0;31m---------------------------------------------------------------------------${E}[0m`,
    `${E}[0;31mZeroDivisionError${E}[0m                         Traceback (most recent call last)`,
    `${E}[0;36mCell${E}[0m${E}[0;36m In[${count}]${E}[0m, ${E}[0;36mline ${n}${E}[0m`,
    `${E}[1;32m      1${E}[0m x = 1`,
    `${E}[0;31mZeroDivisionError${E}[0m: division by zero`,
  ];

/** Code of so many lines, where only their number counts. */
const blank = (lines: number) => "\n".repeat(lines - 1);
const failingLine = (traceback: string[], count: number | null, lines: number) => failingLines([traceback], count, blank(lines))[0] ?? null;

describe("failingLines", () => {
  it("reads the line of an IPython frame in this cell", () => {
    expect(failingLine(colour(3, 12), 12, 5)).toBe(3);
    expect(failingLine(["Cell In[12], line 3"], 12, 5)).toBe(3);
  });
  it("takes the innermost frame in the cell", () => {
    const tb = ["Cell In[4], line 6", "", "Cell In[4], line 2, in f(x)", "    1 / 0"];
    expect(failingLine(tb, 4, 8)).toBe(2);
  });
  it("ignores frames in another cell or module", () => {
    const tb = ["Cell In[4], line 6", "File /usr/lib/python3/json/decoder.py:355, in raw_decode(self, s)", "ValueError"];
    expect(failingLine(tb, 4, 8)).toBe(6); // the module frame is innermost, the cell's is the last of its own
    expect(failingLine(tb, 5, 8)).toBeNull();
    expect(failingLine(["Cell In[3], line 2, in f()", "Cell In[9], line 1"], 9, 4)).toBe(1);
    expect(failingLine(["Cell In[3], line 2"], 9, 4)).toBeNull();
  });
  it("ignores lines past the cell, no count and other formats", () => {
    expect(failingLine(["Cell In[1], line 9"], 1, 3)).toBeNull();
    expect(failingLine(["Cell In[1], line 1"], null, 3)).toBeNull();
    expect(failingLine(["File <stdin>, line 1"], 1, 3)).toBeNull();
    expect(failingLine([], 1, 3)).toBeNull();
  });
  it("reads every rustc error in the cell once, in order, by its first arrow", () => {
    const rustc = (line: number, file = "main.rs") => [
      `${E}[1m${E}[91merror[E0425]${E}[0m: cannot find value`,
      `  ${E}[1m${E}[94m--> ${E}[0m${file}:${line}:24`,
      `${E}[1m${E}[94m${line} |${E}[0m     assert_eq!(health, __);`,
      `  ${E}[1m${E}[94m--> ${E}[0mmain.rs:1:1`,
    ];
    expect(failingLines([rustc(25), rustc(23), rustc(23)], 1, blank(33))).toEqual([23, 25]);
    expect(failingLines([rustc(4, "/lib/macros.rs"), rustc(40)], 1, blank(33))).toEqual([]);
  });
  it("reads the line evcxr underlines as the error, not its header's 1:1 or a line explaining it", () => {
    const tb = [
      `${E}[31m[E0308] Error:${E}[0m mismatched types`,
      `   ${E}[38;5;246m╭${E}[0m${E}[38;5;246m─${E}[0m${E}[38;5;246m[${E}[0m command_3:1:1 ${E}[38;5;246m]${E}[0m`,
      ` ${E}[38;5;246m1 │${E}[0m ${E}[38;5;249mf${E}[0m${E}[38;5;100mu8${E}[0m`,
      ` ${E}[38;5;240m  │${E}[0m  ${E}[38;5;100m╰${E}[0m expected because of return type`,
      ` ${E}[38;5;246m2 │${E}[0m ${E}[38;5;54m"x"${E}[0m`,
      ` ${E}[38;5;240m  │${E}[0m  ${E}[38;5;54m╰${E}[0m expected`,
    ];
    expect(failingLines([tb], 3, blank(4))).toEqual([2]);
  });
  it("reads the cell's own frame of a Deno stack, the outermost", () => {
    expect(failingLines([["Error: x", "    at f (<anonymous>:1:20)", "    at <anonymous>:3:1"]], 2, blank(3))).toEqual([3]);
  });
  it("reads Julia's innermost frame in the cell, a syntax error's place, and a lone undefined name", () => {
    const stack = ["DomainError with -1.0:", "", "Stacktrace:", " [1] sqrt", "  @ ./math.jl:645 [inlined]", " [2] f(a::Int64)", `  @ Main ./${E}[4mIn[2]:1${E}[24m`, " [3] top-level scope", `  @ ${E}[4mIn[3]:2${E}[24m`];
    expect(failingLines([stack], 3, blank(4))).toEqual([2]);
    expect(failingLines([["ParseError:\n# Error @ In[4]:2:5\nx = 1"]], 4, blank(2))).toEqual([2]);
    const undefinedName = () => ["UndefVarError: `nope` not defined in `Main`\nSuggestion: check for spelling errors.", ""];
    expect(failingLines([undefinedName()], 5, "x = 1\nf() = nope\ny = nope # why\nnope")).toEqual([3]);
    expect(failingLines([undefinedName()], 5, "x = 1")).toEqual([]);
  });
  it("reads each clang error in the cell's own input, not warnings or an earlier cell's", () => {
    const tb = "Error: Compilation error! In file included from <<< inputs >>>:1:\ninput_line_2:1:9: error: from a template\ninput_line_4:2:9: error: use of undeclared identifier 'zz'\n    2 | int b = zz;\ninput_line_4:3:1: warning: unused\ninput_line_4:5:9: error: use of undeclared identifier 'yy'";
    expect(failingLines([[tb]], 3, blank(6))).toEqual([2, 5]);
    expect(failingLines([["Error: Compilation error! input_line_4:2:10: error: cannot initialize"]], 3, blank(3))).toEqual([2]);
  });
  it("reads where R couldn't parse the cell", () => {
    expect(failingLines([["Error in parse(text = input): <text>:2:6: unexpected ')'\n1: x <- 1\nTraceback:\n"]], 4, blank(2))).toEqual([2]);
  });
});

describe("markFrames", () => {
  it("splits out just the line N of this cell's frames", () => {
    const parts = [
      { text: "Cell", cls: "ansi-cyan" },
      { text: " In[12]", cls: "ansi-cyan" },
      { text: ", ", cls: null },
      { text: "line 3", cls: "ansi-cyan" },
      { text: "\n      1 x = 1", cls: null },
    ];
    const marked = markFrames(parts, 12, 5);
    const hit = marked.filter((p) => p.line !== undefined);
    expect(hit).toEqual([expect.objectContaining({ text: "line 3", cls: "ansi-cyan", line: 3 })]);
    expect(marked.map((p) => p.text).join("")).toBe(parts.map((p) => p.text).join(""));
  });
  it("leaves other cells' frames alone", () => {
    const parts = [{ text: "Cell In[3], line 2\nCell In[12], line 4", cls: null }];
    expect(markFrames(parts, 12, 5).filter((p) => p.line !== undefined).map((p) => p.line)).toEqual([4]);
    expect(markFrames(parts, 7, 5)).toEqual(parts);
  });
});
