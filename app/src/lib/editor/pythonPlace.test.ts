import { describe, expect, test } from "vitest";
import { moduleUses, pythonFits, pythonPlace } from "./pythonPlace";

describe("where only a few Python names fit", () => {
  test.each([
    ["except ", "except"], ["try:\n    pass\nexcept (", "except"], ["except (ValueError, ", "except"], ["    raise ", "raise"],
    ["@", "decorator"], ["class A:\n    @", "decorator"], ["x: ", "type"], ["self.x: ", "type"], ["def f(a: ", "type"], ["def f(a: int = 1, b: ", "type"],
    ["def f(\n    a: ", "type"], ["def f() -> ", "type"], ["def f(\n    a: int,\n) -> ", "type"], ["x: list[", "type"], ["x: dict[str, ", "type"],
    ["class A(", "base"], ["class A(B, ", "base"], ["isinstance(x, ", "check"], ["isinstance(x, (int, ", "check"],
  ])("%s", (code, kind) => expect(pythonPlace(code)?.kind ?? null).toBe(kind));

  test.each([
    "", "x = ", "else: ", "try: ", "a @ ", "{'a': ", "x[1: ", "lambda x: ", "print(", "f(a, ", "def f(", "isinstance(", "(", "data[", "x = [", "if x: ", "for i in x: ",
    "# except ", "'except ", "\"\"\"\nraise ", "except (ValueError,", "x = {\n    a: ", "raise ValueError(", "def f(a: int, ",
  ])("nowhere special: %s", (code) => expect(pythonPlace(code)).toBeNull());
});

describe("what fits there", () => {
  const fits = (code: string, before = "") => pythonFits(pythonPlace(code)!, before + code).map((fit) => fit.label);

  test("exceptions: the note's own and imported ones, then Python's", () => {
    const code = "from json import JSONDecodeError, dumps\nclass Dog: pass\nclass Bad(ValueError): pass\nclass Worse(Bad): pass\n";
    expect(fits("except ", code).slice(0, 4)).toEqual(["Worse", "Bad", "JSONDecodeError", "ValueError"]);
    expect(fits("except ", code)).not.toContain("Dog");
    expect(fits("except (ValueError, ")).not.toContain("ValueError");
  });

  test("types: the note's classes and what it imports, those it annotates with most first", () => {
    const code = "import pandas as pd\nfrom pathlib import Path\nMAX = 1\nclass Dog: pass\ndef a(x: int, y: int) -> Path: ...\n";
    expect(fits("x: ", code).slice(0, 5)).toEqual(["int", "Path", "Dog", "pd.DataFrame", "pd.Series"]);
    expect(fits("isinstance(x, ")).not.toContain("None");
  });

  test("decorators: a method's in a class, else the note's own and imported ones", () => {
    const code = "import functools\nfrom dataclasses import dataclass, field\ndef timed(f):\n    def g(): return f()\n    return g\ndef plain(x):\n    return x\n";
    expect(fits("@", code)).toEqual(["timed", "dataclass", "functools.cache", "functools.lru_cache", "functools.wraps", "functools.total_ordering", "functools.singledispatch"]);
    expect(fits("class A:\n    x = 1\n\n    @")).toEqual(["property", "staticmethod", "classmethod"]);
    expect(fits("@")).toEqual([]);
  });

  test("a module's names already written in such a place", () => {
    const code = "import torch\nimport urllib.error\nx: torch.device\nz = data.y\ntry: pass\nexcept (urllib.error.URLError, KeyError): pass\n";
    expect(fits("x: ", code)[0]).toBe("torch.device");
    expect(fits("except ", code)[0]).toBe("urllib.error.URLError");
  });

  test("a long file is read at once, and a class's method is known however far its `class` is", () => {
    const long = "class A:\n" + Array.from({ length: 3000 }, (_, i) => `    def m${i}(self):\n        x = ${i}\n\n`).join("");
    const started = performance.now();
    expect(fits(long + "    @").slice(0, 1)).toEqual(["property"]);
    expect(performance.now() - started).toBeLessThan(500);
  });

  test("a class's bases; modules by how often they're imported", () => {
    expect(fits("class Pup(", "class Dog: pass\nclass Pup(): pass\n").slice(0, 2)).toEqual(["Dog", "Exception"]);
    expect([...moduleUses("import os, numpy as np\nfrom os.path import join\n")]).toEqual([["os", 2], ["numpy", 1]]);
  });
});
