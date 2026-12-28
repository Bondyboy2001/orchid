import { describe, expect, test } from "vitest";
import { argumentsFromSignature, knownParameterValues } from "./argumentValues";

describe("argumentsFromSignature", () => {
  test("parses positional, either, keyword, varargs, and varkw kinds", () => {
    expect(argumentsFromSignature(["a", "/", "b: int = 1", "*", "c: bool = False", "*args", "**kwargs"])).toEqual([
      { name: "a", kind: "positional", values: [], default: null },
      { name: "b", kind: "either", values: [], default: "1" },
      { name: "c", kind: "keyword", values: ["False", "True"], default: "False" },
      { name: "args", kind: "varargs", values: [], default: null },
      { name: "kwargs", kind: "varkw", values: [], default: null },
    ]);
  });

  test("extracts Literal, Optional/Union, Annotated, and bool values, promoting default", () => {
    const parsed = argumentsFromSignature([
      "how: Literal['left', 'right', 'inner'] = 'inner'",
      "mode: typing.Optional[typing.Literal['r', 'w']] = None",
      "flag: bool | None = True",
      "tagged: Annotated[Literal['fast', 'slow'], 'doc'] = 'slow'",
      "plain: str | None = None",
    ]);
    expect(parsed).toEqual([
      { name: "how", kind: "either", values: ['"inner"', '"left"', '"right"'], default: '"inner"' },
      { name: "mode", kind: "either", values: ["None", '"r"', '"w"'], default: "None" },
      { name: "flag", kind: "either", values: ["True", "False", "None"], default: "True" },
      { name: "tagged", kind: "either", values: ['"slow"', '"fast"'], default: '"slow"' },
      { name: "plain", kind: "either", values: [], default: "None" },
    ]);
  });

  test("splits defaults containing commas inside brackets or quotes cleanly", () => {
    const parsed = argumentsFromSignature([
      "items: tuple[int, int] = (1, 2)",
      "sep: str = ', '",
      "encoding: str | None = None",
    ]);
    expect(parsed).toEqual([
      { name: "items", kind: "either", values: [], default: null },
      { name: "sep", kind: "either", values: [], default: '", "' },
      { name: "encoding", kind: "either", values: [], default: "None" },
    ]);
  });
});

describe("knownParameterValues", () => {
  test("returns curated encodings and codec error handlers", () => {
    expect(knownParameterValues("encoding", { callee: "path.read_text", method: "read_text" })).toEqual([
      '"utf-8"',
      '"utf-8-sig"',
      '"ascii"',
      '"latin-1"',
      '"cp1252"',
      '"utf-16"',
      '"utf-32"',
    ]);
    expect(knownParameterValues("errors", { callee: "path.read_text", method: "read_text" })).toContain('"strict"');
    expect(knownParameterValues("errors", { callee: "custom.fn", method: "fn", allParams: ["data", "encoding"] })).toContain('"replace"');
    expect(knownParameterValues("errors", { callee: "report", method: "report" })).toEqual([]);
  });

  test("gates mode by open, ZipFile, and tarfile.open, never on chmod or mkdir", () => {
    expect(knownParameterValues("mode", { callee: "open", method: "open" })).toContain('"rb"');
    expect(knownParameterValues("mode", { callee: "zipfile.ZipFile", method: "ZipFile" })).toEqual(['"r"', '"w"', '"a"', '"x"']);
    expect(knownParameterValues("mode", { callee: "tarfile.open", method: "open" })).toContain('"r:gz"');
    expect(knownParameterValues("mode", { callee: "os.chmod", method: "chmod" })).toEqual([]);
    expect(knownParameterValues("mode", { callee: "path.mkdir", method: "mkdir" })).toEqual([]);
  });

  test("gates method, name/digestmod, and level while promoting non-None defaults", () => {
    expect(knownParameterValues("method", { callee: "requests.request", method: "request" })).toContain('"GET"');
    expect(knownParameterValues("method", { callee: "obj.fit", method: "fit" })).toEqual([]);
    expect(knownParameterValues("name", { callee: "hashlib.new", method: "new" })).toContain('"sha256"');
    expect(knownParameterValues("name", { callee: "Path", method: "Path" })).toEqual([]);
    expect(knownParameterValues("level", { callee: "logging.basicConfig", method: "basicConfig" })).toContain('"INFO"');
    expect(knownParameterValues("level", { callee: "game.level", method: "level" })).toEqual([]);
    expect(knownParameterValues("encoding", { callee: "open", method: "open", defaultVal: '"ascii"' })[0]).toBe('"ascii"');
    expect(knownParameterValues("newline", { callee: "open", method: "open", defaultVal: "None" })[0]).toBe('""');
  });
});
