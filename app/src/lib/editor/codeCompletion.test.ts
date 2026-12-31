import { autocompletion, CompletionContext, type CompletionResult, completionStatus, currentCompletions, insertBracket, pickedCompletion, selectedCompletion, startCompletion } from "@codemirror/autocomplete";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { python } from "@codemirror/lang-python";
import { LanguageDescription, LanguageSupport, StreamLanguage } from "@codemirror/language";
import { r } from "@codemirror/legacy-modes/mode/r";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, describe, expect, test, vi } from "vitest";
import { type CodeCompleter, codeCompletion, codeCompletionSource, codeSignature, tabComplete } from "./codeCompletion";
import { signatureLine } from "./signatureLine";
import type { KernelArgument } from "@orchid/shared/gen/KernelArgument";
import type { KernelCompletions } from "@orchid/shared/gen/KernelCompletions";
import { obsidian } from "./syntax";
import { parsed, stubLayout } from "./testing";

stubLayout();

const views: EditorView[] = [];
afterEach(() => views.splice(0).forEach((v) => v.destroy()));

const codeLanguages = [
  LanguageDescription.of({ name: "python", alias: ["py"], support: python() }),
  LanguageDescription.of({ name: "R", support: new LanguageSupport(StreamLanguage.define(r)) }),
];

/** A kernel's answer: `matches` from `from`, `calls` saying which are
 *  functions, `variables` which the cells made (none: it can't say). */
const reply = (matches: string[], from: number, calls: (boolean | null)[] = [], variables?: string[]): KernelCompletions =>
  ({ matches, from, calls: matches.map((_, i) => calls[i] ?? null), variables: variables ? matches.map((m) => variables.includes(m)) : null, keys: matches.map(() => false) });

/** A kernel's answer to a subscript: `keys` are the dict's, `others` not. */
const keyReply = (keys: string[], from: number, others: string[] = []): KernelCompletions =>
  ({ ...reply([...keys, ...others], from), keys: [...keys.map(() => true), ...others.map(() => false)] });

/** The keys listed at `|` in `doc`, the kernel knowing `keys`. */
async function keysAt(doc: string, keys = ["alpha", "beta"], others: string[] = []) {
  const kernel = vi.fn(async (_l: string, _c: string, cursor: number) => keyReply(keys, cursor, others));
  return labels(await complete(editor(doc, completer({ kernel })), true));
}

/** Minimal `orchid-cells`-shaped stub for Python tests without the Rust backend. */
const mockAnalyze: NonNullable<CodeCompleter["analyze"]> = async (_lang, codes) =>
  codes.map((code) => {
    const defines = new Set<string>();
    for (const raw of code.split("\n")) {
      const line = raw.replace(/#.*/, "").trim();
      const assign = /^([A-Za-z_]\w*)\s*=(?!=)/.exec(line);
      if (assign) defines.add(assign[1]);
      const def = /^(?:async\s+)?(?:def|class)\s+([A-Za-z_]\w*)/.exec(line);
      if (def) defines.add(def[1]);
    }
    return { defines: [...defines], uses: [], imports: /\bimport\b/.test(code) };
  });

/** A completer with no kernel, or one answering with `kernel`. */
function completer(over: Partial<CodeCompleter> = {}): CodeCompleter {
  return { enabled: () => true, kernel: async () => null, analyze: mockAnalyze, ...over };
}

/** An editor showing `doc`, `|` marking the cursor. */
function editor(doc: string, c: CodeCompleter = completer()) {
  const cursor = doc.indexOf("|");
  const state = EditorState.create({
    doc: doc.replace("|", ""),
    selection: { anchor: cursor },
    extensions: [markdown({ base: markdownLanguage, codeLanguages, extensions: obsidian }), codeCompletion(c), autocompletion({ override: [codeCompletionSource] })],
  });
  const view = new EditorView({ state: parsed(state), parent: document.body });
  views.push(view);
  return view;
}

async function complete(view: EditorView, explicit = false) {
  const cx = new CompletionContext(view.state, view.state.selection.main.head, explicit, view);
  return (await codeCompletionSource(cx)) as CompletionResult | null;
}

const labels = (r: CompletionResult | null) => r?.options.map((o) => o.label) ?? null;

/** Choose option `label` as CodeMirror applies it. */
function choose(view: EditorView, r: CompletionResult, label: string) {
  const option = r.options.find((o) => o.label === label)!;
  const to = r.to ?? view.state.selection.main.head;
  if (typeof option.apply === "function") option.apply(view, option, r.from, to);
  else view.dispatch({ changes: { from: r.from, to, insert: option.apply ?? option.label }, selection: { anchor: r.from + (option.apply ?? option.label).length } });
}

/** The doc with `|` at the caret. */
function shown(view: EditorView) {
  const { head } = view.state.selection.main;
  const doc = view.state.doc.toString();
  return doc.slice(0, head) + "|" + doc.slice(head);
}

describe("dict key completion", () => {
  test("lists a dict's keys inside its quotes, either quote, closed or not", async () => {
    expect(await keysAt('```python\nd = {}\nd["|\n```')).toEqual(["alpha", "beta"]);
    expect(await keysAt('```python\nd = {}\nd[""|]\n```'.replace('""|', '"|"'))).toEqual(["alpha", "beta"]);
    expect(await keysAt("```python\nd = {}\nd['|\n```")).toEqual(["alpha", "beta"]);
    expect(await keysAt('```python\nd = {}\nprint(d["|\n```')).toEqual(["alpha", "beta"]);
    expect(await keysAt('```python\nd = {}\nprint(f"{d["|"]}")\n```')).toEqual(["alpha", "beta"]);
  });

  test("filters by what's typed of the key, and takes it whole", async () => {
    expect(await keysAt('```python\nd = {}\nd["al|"]\n```')).toEqual(["alpha"]);
    expect(await keysAt('```python\nd = {}\nd["first n|"]\n```', ["first name", "last name"])).toEqual(["first name"]);
    const kernel = vi.fn(async (_l: string, _c: string, cursor: number) => keyReply(["alpha"], cursor));
    const view = editor('```python\nd = {}\nd["al|"]\n```', completer({ kernel }));
    choose(view, (await complete(view, true))!, "alpha");
    expect(shown(view)).toBe('```python\nd = {}\nd["alpha|"]\n```');
  });

  test("opens as the quote is typed, closing itself, and narrows as the key is", async () => {
    const kernel = vi.fn(async (_l: string, _c: string, cursor: number) => keyReply(["first name", "last name"], cursor));
    const view = editor("```python\nd = {}\nd[|]\n```", completer({ kernel }));
    view.dispatch(view.state.update(insertBracket(view.state, '"')!, { userEvent: "input.type" }));
    expect(shown(view)).toBe('```python\nd = {}\nd["|"]\n```');
    await vi.waitFor(() => expect(currentCompletions(view.state).map((o) => o.label)).toEqual(["first name", "last name"]));
    const type = (insert: string) => {
      const at = view.state.selection.main.head;
      view.dispatch({ changes: { from: at, insert }, selection: { anchor: at + insert.length }, userEvent: "input.type" });
    };
    type("first");
    type(" ");
    type("n");
    await vi.waitFor(() => expect(currentCompletions(view.state).map((o) => o.label)).toEqual(["first name"]));
  });

  test("keys with spaces and private ones are kept; only keys are listed", async () => {
    expect(await keysAt('```python\nd = {}\nd["|\n```', ["first name", "_id"], ["print", "os.py"])).toEqual(["_id", "first name"]);
  });

  test("only for what the block itself assigns", async () => {
    const elsewhere = '```python\nd = {}\n```\n\n```python\nd["|\n```';
    expect(await keysAt(elsewhere)).toBeNull();
    expect(await keysAt('```python\nd = {}\n```\n\n```python\nprint(d)\nd["|\n```')).toBeNull();
    expect(await keysAt('```python\nd[0] = 1\nd["|\n```')).toBeNull();
    for (const assign of ["d = {}", "a, d = 1, {}", "d, a = {}, 1", "d: dict = {}", "a = d = {}", "for d in x:", "with x as d:"])
      expect(await keysAt(`\`\`\`python\n${assign}\nd["|\n\`\`\``)).toEqual(["alpha", "beta"]);
  });

  test("through nested subscripts and attributes, by the first name", async () => {
    expect(await keysAt('```python\nn = {}\nn["a"]["|\n```')).toEqual(["alpha", "beta"]);
    expect(await keysAt('```python\nn = {}\nn.x["|\n```')).toEqual(["alpha", "beta"]);
    expect(await keysAt('```python\nn["a"]["|\n```')).toBeNull();
  });

  test("not in other strings or comments, nor other languages", async () => {
    expect(await keysAt('```python\nd = {}\nx = "d[\'|"\n```')).toBeNull();
    expect(await keysAt('```python\nd = {}\n# d["|\n```')).toBeNull();
    expect(await keysAt('```python\nd = {}\nx = "|"\n```')).toBeNull();
    expect(await keysAt('```python\nd = {}\nd["a"|]\n```')).toBeNull();
    expect(await keysAt('```r\nd <- list()\nd["|\n```')).toBeNull();
  });
});

describe("magic completion", () => {
  test("shared directives in runnable cells, including after a label", async () => {
    expect(labels(await complete(editor("```rust\n// Panic\n%%|\n```")))).toEqual(["%%error", "%%package", "%%writefile"]);
    expect(labels(await complete(editor("```bash\n%%wr|\n```")))).toEqual(["%%writefile"]);
    expect(await complete(editor("```rust\nlet a = 1;\n%%|\n```"))).toBeNull();
    expect(await complete(editor("```text\n%%|\n```", completer({ runs: () => false })))).toBeNull();
  });

  test("a %%package cell offers the files it has yet to write", async () => {
    const cell = (at: string) => editor(`\`\`\`rust\n%%package p\n-- lib.rs --\npub mod a;\n-- a.rs --\nmod inner;\n${at}\n\`\`\``);
    expect(labels(await complete(cell("--|")))).toEqual(["-- a/inner.rs --", "-- main.rs --", "-- Cargo.toml --"]);
    const view = cell("-- m|");
    const r = await complete(view);
    choose(view, r!, "-- main.rs --");
    expect(shown(view)).toContain("mod inner;\n-- main.rs --|\n");
    expect(await complete(editor("```rust\nlet a = 1;\n--|\n```"))).toBeNull();
  });

  test("a cell's first line offers IPython's %% magics as it's typed, filling in the whole name", async () => {
    const view = editor("```python\n%%wr|\n```");
    const r = await complete(view);
    expect(labels(r)).toEqual(["%%writefile"]);
    choose(view, r!, "%%writefile");
    expect(shown(view)).toBe("```python\n%%writefile|\n```");
    expect(labels(await complete(editor("```python\n%%ti|\n```")))).toEqual(["%%time", "%%timeit"]);
    expect(labels(await complete(editor("```python\n# 8-15. Printing Models\n%%wr|\n```")))).toEqual(["%%writefile"]);
  });

  test("a lone % opens them at once: the first line has both kinds, later lines only % ones", async () => {
    const first = labels(await complete(editor("```python\n%|\n```")))!;
    expect(first).toContain("%%capture");
    expect(first).toContain("%pip");
    const later = labels(await complete(editor("```python\nx = 1\n%|\n```")))!;
    expect(later).toContain("%pip");
    expect(later.some((l) => l.startsWith("%%"))).toBe(false);
    expect(await complete(editor("```python\nx = 1\n%%ti|\n```"))).toBeNull();
  });

  test("only in Python, at a line's start, and not once typed in full", async () => {
    expect(await complete(editor("```r\n%%ti|\n```"))).toBeNull();
    expect(await complete(editor("%%ti|"))).toBeNull();
    expect(await complete(editor("```python\nx = 5 %ti|\n```"))).toBeNull();
    expect(await complete(editor("```python\n%%writefile|\n```"))).toBeNull();
  });

  test("a cell-magic first line also offers chained %% magics", async () => {
    const view = editor("```python\n%%error %%pyte|\n```");
    const r = await complete(view);
    expect(labels(r)).toEqual(["%%pytest"]);
    choose(view, r!, "%%pytest");
    expect(shown(view)).toBe("```python\n%%error %%pytest|\n```");
    expect(labels(await complete(editor("```python\n%%error AssertionError %%pyte|\n```")))).toEqual(["%%pytest"]);
    const chained = labels(await complete(editor("```python\n%%error %|\n```")))!;
    expect(chained).toContain("%%pytest");
    expect(chained.every((l) => l.startsWith("%%"))).toBe(true);
    expect(await complete(editor('```python\n%%bash echo "%%pyte|\n```'))).toBeNull();
    expect(await complete(editor("```python\nx = 1\n%%error %%pyte|\n```"))).toBeNull();
  });
});

describe("only what fits where the caret is", () => {
  const py = (code: string) => "```python\n" + code + "\n```";
  /** The list at `|` in Python `code`, the kernel answering `names` for the word. */
  async function listed(code: string, names: string[] = []) {
    const kernel = async (_l: string, c: string, cursor: number) => {
      const word = /[\p{L}\p{N}_]*$/u.exec(c.slice(0, cursor))![0];
      return reply(names.filter((n) => n.startsWith(word)), cursor - word.length);
    };
    return labels(await complete(editor(py(code), completer({ kernel })))) ?? [];
  }

  test("a bare word never takes a name written only after a `.`, or a call's keyword", async () => {
    expect(await listed("car.battery_size = 1\nplot(x, barwidth=2)\nbalance = 0\nba|")).toEqual(["balance"]);
    expect(await listed("x = 0x1F\nx1|")).toEqual([]);
    // A `def`'s own parameter is a name, default or not.
    expect(await listed("def make(size=3, shape=2):\n    print(si|")).toEqual(["size"]);
  });

  test("an object nothing knows: only what's written after that same object", async () => {
    expect(await listed("car.drive()\nshop.open_up()\nshop.|")).toEqual(["open_up"]);
    expect(await listed("a.car.drive()\ncar.stop()\na.car.|")).toEqual(["drive"]);
    expect(await listed("car.drive()\nmake().|")).toEqual([]);
  });

  test("importing a module offers modules alone", async () => {
    const modules = ["calendar", "car"];
    expect(await listed("capital = 1\nfrom ca|", modules)).toEqual(modules);
    expect(await listed("capital = 1\nimport os, ca|", modules)).toEqual(modules);
    expect(await listed("from car im|", ["imag"])).toEqual(["import"]);
    expect(await listed("x.Cat()\nfrom car import Ca|", ["Car"])).toEqual(["Car"]);
  });

  test("nothing while a parameter or loop variable is being named", async () => {
    const names = ["value", "values_of", "print", "property"];
    expect(await listed("def f(va|", names)).toEqual([]);
    expect(await listed("def f(a, *va|", names)).toEqual([]);
    expect(await listed("g = lambda va|", names)).toEqual([]);
    expect(await listed("for va|", names)).toEqual([]);
    expect(await listed("for k, va|", names)).toEqual([]);
    // A default or an annotation is a value, and `in` what's looped over.
    expect(await listed("def f(a=pr|", names)).toEqual(["print", "property"]);
    expect(await listed("def f(a: pr|", names)).toEqual(["print", "property"]);
    expect(await listed("for v in va|", names)).toEqual(["value", "values_of", "vars"]);
  });

  test("keywords that start a statement aren't offered inside one", async () => {
    expect(await listed("wh|")).toEqual(["while"]);
    expect(await listed("if x: ret|")).toEqual(["return"]);
    expect(await listed("async de|")).toContain("def");
    expect(await listed("while x:\n    pass\ny = wh|", ["while"])).toEqual([]);
    expect(await listed("print(ra|", ["raise", "range"])).toEqual(["range"]);
  });
});

describe("code completion", () => {
  test("only in a code block's code", async () => {
    expect(await complete(editor("so pri|"))).toBeNull();
    expect(await complete(editor("```pyth|\n```"))).toBeNull();
    expect(labels(await complete(editor("```python\npri|\n```")))).toContain("print");
  });

  test("offers the language's keywords and built-ins", async () => {
    expect(labels(await complete(editor("```python\nwh|\n```")))).toContain("while");
    expect(labels(await complete(editor("```r\nfunc|\n```")))).toContain("function");
    expect(labels(await complete(editor("```rust\nprintl|\n```")))).toContain("println!");
  });

  test("offers the names its own block writes, never another block's", async () => {
    const doc = "```python\ntotal_other = 1\n```\n\n```r\ntotal_r <- 2\n```\n\n```python\ntotal_count = 3\ntot|\n```";
    const found = labels(await complete(editor(doc)))!;
    expect(found).toContain("total_count");
    expect(found).not.toContain("total_other");
    expect(found).not.toContain("total_r");
  });

  test("after `from module import ` the module's names are listed at once, as an attribute's are, without brackets", async () => {
    const kernel = vi.fn(async (_l: string, _c: string, cursor: number) => reply(["make_pizza", "SIZES"], cursor, [true, null]));
    for (const line of ["from pizza import |", "from pizza import SIZES, |", "from pizza import (SIZES as s, |"]) {
      expect(labels(await complete(editor("```python\n" + line + "\n```", completer({ kernel })))), line).toEqual(["make_pizza", "SIZES"]);
    }
    const view = editor("```python\nfrom pizza import |\n```", completer({ kernel }));
    choose(view, (await complete(view))!, "make_pizza");
    expect(shown(view)).toContain("from pizza import make_pizza|\n");
    // Before `import`, that alone; nothing where a new name is written.
    expect(await complete(editor("```python\nfrom pizza import make_pizza as |\n```", completer({ kernel })))).toBeNull();
    expect(labels(await complete(editor("```python\nfrom pizza |\n```", completer({ kernel }))))).toEqual(["import"]);
  });

  test("the kernel's variables other cells made are left out; its builtins and imports stay", async () => {
    const kernel = vi.fn(async () => reply(["mutate", "my_frame", "my_total", "max"], 14, [], ["my_frame", "my_total"]));
    const doc = "```r\nlibrary(dplyr)\nmy_frame <- mutate(x)\n```\n\n```r\nmy_total <- 1\nm|\n```";
    const found = labels(await complete(editor(doc, completer({ kernel })), true))!;
    expect(found).toContain("mutate");
    expect(found).toContain("max");
    expect(found).toContain("my_total");
    expect(found).not.toContain("my_frame");
  });

  test("a kernel that can't say: what another block only uses stays (builtins, imports)", async () => {
    const kernel = vi.fn(async () => reply(["console", "count_other", "np"], 0));
    const doc = "```python\nimport numpy as np\ncount_other = np.max(1)\nconsole.log(1)\n```\n\n```python\nc|\n```";
    const found = labels(await complete(editor(doc, completer({ kernel })), true))!;
    expect(found).toContain("console");
    expect(found).not.toContain("count_other");
  });

  test("a kernel that can't say: what another block's strings and comments say isn't taken as written", async () => {
    const kernel = vi.fn(async () => reply(["total_noted", "total_quoted"], 0));
    const doc = "```python\n# total_noted = 3\nx = \"total_quoted = 1\"\n```\n\n```python\nt|\n```";
    expect(labels(await complete(editor(doc, completer({ kernel })), true))).toEqual(expect.arrayContaining(["total_noted", "total_quoted"]));
  });

  test("matches as typed, those starting so first, never scattered letters", async () => {
    const doc = "```python\ndata_frame = 1\nframe_count = 2\nframe|\n```";
    const found = labels(await complete(editor(doc)))!;
    expect(found.indexOf("frame_count")).toBeLessThan(found.indexOf("data_frame"));
    expect(labels(await complete(editor("```python\nprt|\n```"))) ?? []).not.toContain("print");
  });

  test("inside a name, only where one of its words starts", async () => {
    const doc = "```python\ncomprehension = 1\nDataFrame = 2\nmy_print = 3\npr|\n```";
    const found = labels(await complete(editor(doc)))!;
    expect(found).toContain("my_print");
    expect(found).not.toContain("comprehension");
    expect(labels(await complete(editor(doc.replace("pr|", "Fra|"))))).toContain("DataFrame");
  });

  test("a name is asked about as typed: the kernel looks for those starting so", async () => {
    const kernel = vi.fn(async () => reply(["printer"], 4));
    const r = await complete(editor("```python\nx = pri|\n```", completer({ kernel })));
    expect(kernel).toHaveBeenCalledWith("python", "x = pri", 7, true);
    expect(labels(r)).toContain("printer");
  });

  test("a name opens the list from its second letter; after `.` at once", async () => {
    expect(await complete(editor("```python\np|\n```"))).toBeNull();
    expect(labels(await complete(editor("```python\np|\n```"), true))).toContain("print");
    const kernel = vi.fn(async () => reply(["head", "groupby"], 3));
    expect(labels(await complete(editor("```python\ndf.|\n```", completer({ kernel })))))
      .toEqual(["groupby", "head"]);
  });

  test("after `.`, once the object's names are known, not what the block writes after other objects", async () => {
    const doc = "```python\nmy_leaf.get_name()\nmy_leaf.battery.describe()\nmy_leaf.battery.|\n```";
    const kernel = async (_l: string, _c: string, cursor: number) => reply(["describe", "size"], cursor);
    expect(labels(await complete(editor(doc, completer({ kernel }))))).toEqual(["describe", "size"]);
    expect(labels(await complete(editor(doc, completer({ server: async () => ({ names: ["describe", "size"], calls: new Map(), variables: null }) }))))).toEqual(["describe", "size"]);
    // Nothing knows the object: what's written after it is all there is.
    expect(labels(await complete(editor(doc)))).toEqual(["describe"]);
  });

  test("not in strings or comments", async () => {
    expect(await complete(editor("```python\nx = 'pri|'\n```"))).toBeNull();
    expect(await complete(editor("```python\n# pri|\n```"))).toBeNull();
    expect(await complete(editor("```r\n# pri|\n```"))).toBeNull();
    expect(await complete(editor("```python\nx = \"\"\"\nsome pri|\n\"\"\"\n```"))).toBeNull();
  });

  test("inside an f-string's `{…}`, but not its format spec or a string within", async () => {
    expect(labels(await complete(editor("```python\nprice = 1\nx = f\"cost {pri|}\"\n```")))).toContain("price");
    expect(labels(await complete(editor("```python\nprice = 1\nx = f\"cost {pri|\"\n```")))).toContain("price");
    expect(labels(await complete(editor("```python\nprice = 1\nx = f\"\"\"\n{pri|}\n\"\"\"\n```")))).toContain("price");
    expect(labels(await complete(editor("```python\nx = f\"{x:abc|}\"\n```")))).toBeNull();
    expect(labels(await complete(editor("```python\nprice = 1\nx = f\"{d['pri|']}\"\n```")))).toBeNull();
  });

  test("never offers words from the block's strings or comments", async () => {
    const py = labels(await complete(editor("```python\nfootball_team = 1\nprint(f\"a football {football_team} {d['footer']}\")\n# footnote\nfoo|\n```")));
    expect(py).toContain("football_team");
    expect(py).not.toContain("football");
    expect(py).not.toContain("footnote");
    expect(py).not.toContain("footer");
    const r = labels(await complete(editor("```r\nfootball_team <- 1\nprint(\"a football\") # footnote\nfoo|\n```")));
    expect(r).toContain("football_team");
    expect(r).not.toContain("football");
    expect(r).not.toContain("footnote");
  });

  test("asks the kernel with the word left out, then filters what it gives", async () => {
    const kernel = vi.fn(async () => reply(["groupby", "head", "agg"], 3));
    const r = await complete(editor("```python\ndf.gr|\nmore\n```", completer({ kernel })));
    expect(kernel).toHaveBeenCalledWith("python", "df.\nmore", 3, false);
    expect(labels(r)).toEqual(["groupby"]);
    expect(r!.from).toBe("```python\ndf.".length);
  });

  test("counts the kernel's places in UTF-16 units, as the editor does", async () => {
    const kernel = vi.fn(async () => reply(["upper"], 3));
    const r = await complete(editor("```python\n𝑥.u|\n```", completer({ kernel })));
    expect(kernel).toHaveBeenCalledWith("python", "𝑥.", 3, false);
    expect(labels(r)).toEqual(["upper"]);
    expect(r!.from).toBe("```python\n𝑥.".length);
  });

  test("what the kernel repeats before the word is dropped (R's `df$col`)", async () => {
    const kernel = vi.fn(async () => reply(["df$height", "df$weight"], 0));
    const r = await complete(editor("```r\ndf$we|\n```", completer({ kernel })));
    expect(labels(r)).toEqual(["weight"]);
    expect(r!.from).toBe("```r\ndf$".length);
  });

  test("the kernel's names come before the keywords, the block's before both", async () => {
    const kernel = vi.fn(async () => reply(["printer", "print"], 12));
    const doc = "```python\nprinted = 1\npri|\n```";
    const found = labels(await complete(editor(doc, completer({ kernel }))))!;
    expect(found.slice(0, 3)).toEqual(["printed", "print", "printer"]);
    expect(found.filter((l) => l === "print")).toHaveLength(1);
  });

  test("private names only once `_` is typed", async () => {
    const kernel = vi.fn(async () => reply(["_secret", "__init__", "shape"], 3));
    expect(labels(await complete(editor("```python\ndf.|\n```", completer({ kernel }))))).toEqual(["shape"]);
    expect(labels(await complete(editor("```python\ndf._|\n```", completer({ kernel }))))).toEqual(["__init__", "_secret"]);
  });

  test("a word typed in full with nothing longer offers nothing", async () => {
    expect(await complete(editor("```python\nwhile|\n```"))).toBeNull();
  });

  test("typing a name's second letter opens the list, sooner than CodeMirror's pause", async () => {
    const view = editor("```python\np|\n```");
    const at = view.state.selection.main.head;
    vi.useFakeTimers();
    try {
      view.dispatch({ changes: { from: at, insert: "r" }, selection: { anchor: at + 1 }, userEvent: "input.type" });
      await vi.advanceTimersByTimeAsync(90);
      expect(selectedCompletion(view.state)?.label).toBe("print");
    } finally {
      vi.useRealTimers();
    }
  });

  test("a slow kernel doesn't hold the list up; its names show when they come", async () => {
    let answer!: (r: KernelCompletions) => void;
    const kernel = vi.fn(() => new Promise<KernelCompletions | null>((r) => (answer = r)));
    const doc = "```python\nprinted = 1\npri|\n```";
    const view = editor(doc, completer({ kernel }));
    expect(labels(await complete(view))).toContain("printed");
    answer(reply(["printer"], 12));
    await new Promise((r) => setTimeout(r));
    expect(labels(await complete(view))).toContain("printer");
    expect(kernel).toHaveBeenCalledTimes(1);
  });

  test("a kernel's late names open the list even when nothing written matched", async () => {
    let answer!: (r: KernelCompletions) => void;
    const kernel = vi.fn(() => new Promise<KernelCompletions | null>((r) => (answer = r)));
    const view = editor("```python\ndf.|\n```", completer({ kernel }));
    expect(await complete(view)).toBeNull();
    answer(reply(["groupby"], 3));
    await vi.waitFor(() => expect(selectedCompletion(view.state)?.label).toBe("groupby"));
  });

  test("a function comes with its brackets, the caret inside when it takes arguments", async () => {
    const kernel = vi.fn(async () => reply(["title", "grow", "width"], 8, [false, true, null]));
    const c = completer({ kernel });
    const doc = "```python\n\"hello\".|\n```";
    for (const [name, after] of [["title", "\"hello\".title()|"], ["grow", "\"hello\".grow(|)"], ["width", "\"hello\".width|"]]) {
      const view = editor(doc, c);
      choose(view, (await complete(view))!, name);
      expect(shown(view)).toBe(`\`\`\`python\n${after}\n\`\`\``);
    }
  });

  test("the language's own functions come with brackets too", async () => {
    const view = editor("```python\npri|\n```");
    choose(view, (await complete(view))!, "print");
    expect(shown(view)).toBe("```python\nprint(|)\n```");
    const rust = editor("```rust\nprintl|\n```");
    choose(rust, (await complete(rust))!, "println!");
    expect(shown(rust)).toBe("```rust\nprintln!(|)\n```");
  });

  test("no brackets where there's one already, or in an import", async () => {
    const kernel = vi.fn(async () => reply(["title"], 8, [false]));
    const view = editor("```python\n\"hello\".|()\n```", completer({ kernel }));
    choose(view, (await complete(view))!, "title");
    expect(shown(view)).toBe("```python\n\"hello\".title|()\n```");
    const module = vi.fn(async () => reply(["getcwd"], 15, [false]));
    const importing = editor("```python\nfrom os import get|\n```", completer({ kernel: module }));
    choose(importing, (await complete(importing))!, "getcwd");
    expect(shown(importing)).toBe("```python\nfrom os import getcwd|\n```");
  });

  test("typing on in a word filters the same list, asking nothing more", async () => {
    const kernel = vi.fn(async () => reply(["groupby", "head"], 3));
    const view = editor("```python\ndf.|\n```", completer({ kernel }));
    startCompletion(view);
    await vi.waitFor(() => expect(currentCompletions(view.state).map((o) => o.label)).toEqual(["groupby", "head"]));
    view.dispatch({ changes: { from: view.state.selection.main.head, insert: "gr" }, selection: { anchor: view.state.selection.main.head + 2 }, userEvent: "input.type" });
    expect(currentCompletions(view.state).map((o) => o.label)).toEqual(["groupby"]);
    expect(kernel).toHaveBeenCalledTimes(1);
  });

  test("off in Settings: nothing", async () => {
    expect(await complete(editor("```python\npri|\n```", completer({ enabled: () => false })))).toBeNull();
  });
});

describe("Tab", () => {
  test("after a word in code, opens the list", () => {
    const view = editor("```python\npri|\n```");
    expect(tabComplete(view)).toBe(true);
    expect(completionStatus(view.state)).toBe("pending");
  });

  test("takes the highlighted name even the moment the list opens", async () => {
    const view = editor("```python\nframe_count = 1\nfra|\n```");
    startCompletion(view);
    await vi.waitFor(() => expect(selectedCompletion(view.state)?.label).toBe("frame_count"));
    expect(tabComplete(view)).toBe(true);
    await vi.waitFor(() => expect(view.state.doc.toString()).toBe("```python\nframe_count = 1\nframe_count\n```"));
  });

  test("at a line's start, after a space or outside code, is left to indent", () => {
    expect(tabComplete(editor("```python\n|x\n```"))).toBe(false);
    expect(tabComplete(editor("```python\nx = |\n```"))).toBe(false);
    expect(tabComplete(editor("- item|"))).toBe(false);
  });

  test("off in Settings: indents", () => {
    expect(tabComplete(editor("```python\npri|\n```", completer({ enabled: () => false })))).toBe(false);
  });
});

describe("argument completion", () => {
  const merge: KernelArgument[] = [
    { name: "right", kind: "either", values: [], default: null },
    { name: "how", kind: "either", values: ['"inner"', '"left"', '"right"', '"outer"'], default: '"inner"' },
    { name: "sort", kind: "either", values: ["False", "True"], default: "False" },
    { name: "validate", kind: "keyword", values: [], default: "None" },
  ];
  const takes = (args: KernelArgument[] | null = merge) => vi.fn(async (_l: string, _callee: string) => args);

  test("after a keyword's `=` its values open, the default first, written as code", async () => {
    const args = takes();
    const view = editor("```python\ndf.merge(other, how=|)\n```", completer({ arguments: args }));
    const r = (await complete(view))!;
    expect(r.options.map((o) => o.displayLabel)).toEqual(['"inner"', '"left"', '"right"', '"outer"']);
    expect(args).toHaveBeenCalledWith("python", "df.merge");
    choose(view, r, "left");
    expect(shown(view)).toBe('```python\ndf.merge(other, how="left"|)\n```');
    expect(labels(await complete(editor("```python\ndf.merge(sort=|\n```", completer({ arguments: takes() }))))).toEqual(["False", "True"]);
  });

  test("in the value's quotes, the strings' text, narrowed as typed", async () => {
    const view = editor('```python\ndf.merge(how="ou|")\n```', completer({ arguments: takes() }));
    const r = (await complete(view))!;
    expect(labels(r)).toEqual(["outer"]);
    choose(view, r, "outer");
    expect(shown(view)).toBe('```python\ndf.merge(how="outer|")\n```');
    expect(labels(await complete(editor("```python\ndf.merge(how='|')\n```", completer({ arguments: takes() }))))).toEqual(["inner", "left", "right", "outer"]);
    expect(labels(await complete(editor('```python\ndf.merge(sort="|")\n```', completer({ arguments: takes() }))))).toBeNull();
  });

  test("a positional argument's place gives its parameter", async () => {
    expect(labels(await complete(editor("```python\ndf.merge(other, '|')\n```", completer({ arguments: takes() }))))).toEqual(["inner", "left", "right", "outer"]);
    expect(labels(await complete(editor("```python\ndf.merge(right=x, '|')\n```", completer({ arguments: takes() }))))).toBeNull();
  });

  test("keywords not yet given come first as a name is typed, in their order", async () => {
    const view = editor("```python\ndf.merge(other, how='left', so|)\n```", completer({ arguments: takes() }));
    const r = (await complete(view))!;
    expect(labels(r)?.[0]).toBe("sort=");
    choose(view, r, "sort=");
    expect(shown(view)).toBe("```python\ndf.merge(other, how='left', sort=|)\n```");
    const all = labels(await complete(editor("```python\ndf.merge(how=1, |)\n```", completer({ arguments: takes() })), true));
    expect(all).toEqual(["right=", "sort=", "validate="]);
  });

  test("keywords are not duplicated when the kernel also suggests `name=`", async () => {
    const kernel = vi.fn(async (_l: string, _c: string, cursor: number) => reply(["sort="], cursor - 2));
    const doc = "```python\ndf.merge(other, so|)\n```";
    const r = (await complete(editor(doc, completer({ arguments: takes(), kernel }))))!;
    expect(labels(r)?.filter((l) => l === "sort=")).toEqual(["sort="]);
    expect(r.options.find((o) => o.label === "sort=")?.type).toBe("property");
    const fallback = (await complete(editor(doc, completer({ kernel }))))!;
    expect(fallback.options.find((o) => o.label === "sort=")?.type).toBe("property");
  });

  test("a parameter's name is offered once, as `name=`, unless it's also a variable", async () => {
    const shirt: KernelArgument[] = [
      { name: "size", kind: "either", values: ['"large"'], default: '"large"' },
      { name: "text", kind: "either", values: [], default: '"I love Python"' },
    ];
    const doc = '```python\ndef make_shirt(size="large", text="I love Python"):\n    print(f"{size} {text}")\n\nmake_shirt(siz|)\n```';
    expect(labels(await complete(editor(doc, completer({ arguments: takes(shirt) }))))).toEqual(["size="]);
    const kernel = vi.fn(async (_l: string, _c: string, cursor: number) => reply(["size"], cursor - 3));
    expect(labels(await complete(editor(doc, completer({ arguments: takes(shirt), kernel }))))).toEqual(["size=", "size"]);
  });

  test("only inside a call's own brackets, for a dotted name", async () => {
    const args = takes();
    for (const doc of [
      "```python\ndf.merge([how=|])\n```",
      "```python\nf(x).merge(how=|)\n```",
      "```python\nx = 1 + how=|\n```",
      "```python\ndef merge(how=|):\n```",
      "```python\nif (how=|)\n```",
    ]) expect(labels(await complete(editor(doc, completer({ arguments: args }))))).toBeNull();
    expect(args).not.toHaveBeenCalled();
  });

  test("nothing from a kernel that can't say", async () => {
    expect(labels(await complete(editor("```python\ndf.merge(how=|)\n```", completer({ arguments: takes(null) }))))).toBeNull();
  });
});

describe("language server names in code blocks", () => {
  /** A completer whose server answers `names` (`calls` the functions), and
   *  records the file and offset it was asked about. */
  function served(names: string[], calls: [string, boolean][] = [], over: Partial<CodeCompleter> = {}) {
    const asked: { language: string; text: string; offset: number }[] = [];
    const server = vi.fn(async (language: string, text: string, offset: number) => {
      asked.push({ language, text, offset });
      return { names, calls: new Map(calls), variables: null };
    });
    return { c: completer({ server, ...over }), asked };
  }

  test("Lean code blocks keep function names bare", async () => {
    const { c } = served(["worker"], [["worker", true]]);
    const view = editor("```lean\n#check wor|\n```", c);
    choose(view, (await complete(view))!, "worker");
    expect(shown(view)).toContain("#check worker|");
  });

  test("a server property stays bare even if another object calls that name", async () => {
    const { c } = served(["size"]);
    const view = editor("```python\na.size()\nb.si|\n```", c);
    choose(view, (await complete(view))!, "size");
    expect(shown(view)).toContain("b.size|");
  });

  test("join the list after the kernel's, matched as typed", async () => {
    const { c } = served(["path", "pathsep", "getpid"]);
    const kernel = vi.fn(async (_l: string, _c: string, cursor: number) => reply(["pass"], cursor - 2));
    const r = await complete(editor("```python\nimport os\nos.pa|\n```", { ...c, kernel }));
    expect(labels(r)).toEqual(["path", "pathsep"]);
    const p = await complete(editor("```python\npa|\n```", { ...c, kernel }));
    expect(labels(p)?.slice(0, 3)).toEqual(["pass", "path", "pathsep"]);
  });

  test("read the note's earlier blocks of the language, down to this one", async () => {
    const { c, asked } = served(["sqrt"]);
    await complete(editor("```python\nimport math\n```\n\n```r\nx <- 1\n```\n\n```python\nmath.sq|\nprint(1)\n```\n\n```python\nlater = 1\n```", c));
    const { language, text, offset } = asked[0]!;
    expect(language).toBe("python");
    expect(text).toBe("import math\nmath.\nprint(1)\n");
    expect(text.slice(0, offset)).toBe("import math\nmath.");
  });

  test("leave out the other blocks' variables, but keep their functions and classes", async () => {
    const { c } = served(["total", "total_area", "TotalBox", "tuple", "type"], [["total_area", true]]);
    const doc = [
      "```python",
      "total = 1",
      "def total_area(): pass",
      "class TotalBox: pass",
      "```",
      "",
      "```python",
      "t|",
      "```",
    ].join("\n");
    const r = await complete(editor(doc, c), true);
    expect(labels(r)).not.toContain("total");
    expect(labels(r)).toContain("total_area");
    expect(labels(r)).toContain("TotalBox");
    expect(labels(r)).toContain("tuple");
  });

  test("a function comes with its brackets, the caret inside if it takes arguments", async () => {
    const { c } = served(["sqrt", "pi"], [["sqrt", true]]);
    const view = editor("```python\nimport math\nmath.sq|\n```", c);
    const r = (await complete(view))!;
    choose(view, r, "sqrt");
    expect(shown(view)).toContain("math.sqrt(|)");
  });

});

describe("kinds and matches in code blocks", () => {
  test("names say their kind (for their icon), and where what's typed is in them", async () => {
    const kernel = vi.fn(async (_l: string, _c: string, cursor: number) => reply(["print", "printer", "sprint_total"], cursor - 2, [true, null, null]));
    const r = (await complete(editor("```python\npr|\n```", completer({ kernel }))))!;
    const kinds = Object.fromEntries(r.options.map((o) => [o.label, o.type]));
    expect(kinds.print).toBe("function");
    expect(kinds.printer).toBe("variable");
    expect(r.getMatch?.(r.options.find((o) => o.label === "print")!)).toEqual([0, 2]);
    const attr = (await complete(editor("```python\nimport os\nos.pa|\n```", completer({ kernel: async (_l, _c, cursor) => reply(["path", "pardir"], cursor, [null, null]) }))))!;
    expect(attr.options.find((o) => o.label === "path")?.type).toBe("property");
    const kw = (await complete(editor("```python\nwhi|\n```")))!;
    expect(kw.options.find((o) => o.label === "while")?.type).toBe("keyword");
  });
});

describe("what a call takes, in code blocks", () => {
  test("the kernel's parameters show above the call, a keyword's picked out by its name", async () => {
    const args: KernelArgument[] = [
      { name: "right", kind: "either", values: [], default: null },
      { name: "how", kind: "either", values: ['"inner"', '"left"'], default: '"inner"' },
      { name: "args", kind: "varargs", values: [], default: null },
    ];
    const asked: string[] = [];
    const doc = "```python\npd.merge(a, how=)\n```";
    const state = EditorState.create({
      doc,
      selection: { anchor: doc.indexOf("how=") + 4 },
      extensions: [
        markdown({ base: markdownLanguage, codeLanguages, extensions: obsidian }),
        codeCompletion(completer({ arguments: async (_l, callee) => (asked.push(callee), args) })),
        signatureLine(codeSignature),
      ],
    });
    const view = new EditorView({ state: parsed(state), parent: document.body });
    views.push(view);
    view.dispatch({ selection: { anchor: doc.indexOf("how=") + 4 } });
    const line = () => view.dom.querySelector(".cm-signature");
    await vi.waitFor(() => expect(line()?.textContent).toBe('merge(right, how="inner", *args)'));
    expect(asked).toEqual(["pd.merge"]);
    expect(line()?.querySelector(".cm-signature-active")?.textContent).toBe('how="inner"');
  });
});

describe("the note's own functions, with no kernel or server", () => {
  const PET = '```python\ndef describe_pet(pet_name, animal_type="dog"):\n    print(pet_name)\n```\n\n';

  test("a function an earlier block defines is offered, with its brackets", async () => {
    const view = editor(PET + "```python\ndes|\n```");
    const r = (await complete(view))!;
    expect(labels(r)).toContain("describe_pet");
    expect(r.options.find((o) => o.label === "describe_pet")?.type).toBe("function");
    choose(view, r, "describe_pet");
    expect(shown(view)).toContain("describe_pet(|)");
  });

  test("one taking nothing gets the caret after its brackets; the latest definition counts", async () => {
    const doc = "```python\ndef greet(name):\n    pass\n```\n\n```python\ndef greet():\n    pass\n```\n\n```python\ngre|\n```";
    const view = editor(doc);
    choose(view, (await complete(view))!, "greet");
    expect(shown(view)).toContain("greet()|");
  });

  test("a %%error block's functions are meant to fail: not offered", async () => {
    const doc = '```python\n%%error\ndef describe_pet(pet_name):\n    pass\n```\n\n```python\ndes|\n```';
    expect(labels(await complete(editor(doc))) ?? []).not.toContain("describe_pet");
  });

  test("what it takes shows above the call", async () => {
    const doc = PET + "```python\ndescribe_pet()\n```";
    const at = doc.lastIndexOf("describe_pet(") + "describe_pet(".length;
    const state = EditorState.create({
      doc,
      selection: { anchor: at },
      extensions: [markdown({ base: markdownLanguage, codeLanguages, extensions: obsidian }), codeCompletion(completer()), signatureLine(codeSignature)],
    });
    const view = new EditorView({ state: parsed(state), parent: document.body });
    views.push(view);
    view.dispatch({ selection: { anchor: at } });
    await vi.waitFor(() => expect(view.dom.querySelector(".cm-signature")?.textContent).toBe('describe_pet(pet_name, animal_type="dog")'));
  });

  test("a class is offered with its brackets, even once typed in full, and shows __init__ params", async () => {
    const die = [
      "```python",
      "class Die:",
      "    def __init__(self, sides=6):",
      "        self.sides = sides",
      "",
      "    def roll_die(self):",
      '        print(f"The die rolled: {randint(1, self.sides)}")',
      "",
      "die1 = Die|",
      "```",
    ].join("\n");
    const view = editor(die);
    const r = (await complete(view))!;
    expect(labels(r)).toContain("Die");
    expect(r.options.find((o) => o.label === "Die")?.type).toBe("class");
    choose(view, r, "Die");
    expect(shown(view)).toContain("die1 = Die(|)");

    // No brackets if `(` already follows or in a subclass header.
    expect(await complete(editor(die.replace("die1 = Die|", "die1 = Die|()")))).toBeNull();
    expect(await complete(editor(die.replace("die1 = Die|", "class Loaded(Die|):")))).toBeNull();

    // A class with no __init__ args puts the caret after the brackets.
    const empty = editor("```python\nclass Empty:\n    pass\n\nx = Emp|\n```");
    choose(empty, (await complete(empty))!, "Empty");
    expect(shown(empty)).toContain("x = Empty()|");

    // Signature line shows __init__ parameters without `self`.
    const sigDoc = die.replace("die1 = Die|", "die1 = Die()");
    const at = sigDoc.lastIndexOf("Die(") + "Die(".length;
    const state = EditorState.create({
      doc: sigDoc,
      selection: { anchor: at },
      extensions: [markdown({ base: markdownLanguage, codeLanguages, extensions: obsidian }), codeCompletion(completer()), signatureLine(codeSignature)],
    });
    const sigView = new EditorView({ state: parsed(state), parent: document.body });
    views.push(sigView);
    sigView.dispatch({ selection: { anchor: at } });
    await vi.waitFor(() => expect(sigView.dom.querySelector(".cm-signature")?.textContent).toBe("Die(sides=6)"));
  });
});

describe("what the language server reads", () => {
  test("not a %%error block (an endless loop or syntax error there hides everything after it)", async () => {
    const asked: string[] = [];
    const server = vi.fn(async (_l: string, text: string) => (asked.push(text), null));
    const doc = "```python\nx = 1\n```\n\n```python\n%%error\nwhile True:\n    pass\n```\n\n```python\nx.|\n```";
    await complete(editor(doc, completer({ server })));
    expect(asked[0]).toBe("x = 1\nx.\n");
  });

  test("a Python block that may stop (raise, sys.exit, a while loop) goes under an if, so what follows stays reachable", async () => {
    const asked: string[] = [];
    const server = vi.fn(async (_l: string, text: string) => (asked.push(text), null));
    const doc = "```python\nraise ValueError()\n```\n\n```python\nimport sys\n\nsys.exit()\n```\n\n```python\nx = 1\n```\n\n```python\nx.|\n```";
    await complete(editor(doc, completer({ server })));
    expect(asked[0]).toBe('if __name__ == "__main__":\n    raise ValueError()\n    pass\nif __name__ == "__main__":\n    import sys\n\n    sys.exit()\n    pass\nx = 1\nx.\n');
  });

  /** A server that takes what follows an unwrapped `if True: raise` as unreachable, as ty does. */
  const unreachable = vi.fn(async (_l: string, text: string): Promise<[number, number][]> => {
    const lines = text.split("\n");
    const at = lines.findIndex((l, i) => l === "if True:" && lines[i + 1] === "    raise ValueError()");
    return at < 0 ? [] : [[at + 2, lines.length - 2]];
  });

  test("the server says which blocks stop: one the patterns miss goes under an if", async () => {
    const asked: string[] = [];
    const server = vi.fn(async (_l: string, text: string) => (asked.push(text), null));
    const doc = "```python\nif True:\n    raise ValueError()\n```\n\n```python\nx = 1\n```\n\n```python\nx.|\n```";
    const view = editor(doc, completer({ server, unreachable }));
    await complete(view);
    expect(asked[0]).toBe("if True:\n    raise ValueError()\nx = 1\nx.\n");
    await vi.waitFor(() => expect(unreachable).toHaveBeenLastCalledWith("python", expect.stringContaining('if __name__ == "__main__":\n    if True:')));
    await new Promise((r) => setTimeout(r));
    await complete(editor(doc.replace("x.|", "x.|\nprint(x)"), completer({ server, unreachable })));
    expect(asked.at(-1)).toBe('if __name__ == "__main__":\n    if True:\n        raise ValueError()\n    pass\nx = 1\nx.\nprint(x)\n');
  });

  test("and one the patterns guess but that finishes stays as it is", async () => {
    const asked: string[] = [];
    const server = vi.fn(async (_l: string, text: string) => (asked.push(text), null));
    const doc = "```python\nn = 0\nwhile n < 3:\n    n += 1\n```\n\n```python\nn.|\n```";
    await complete(editor(doc, completer({ server, unreachable })));
    expect(asked[0]).toContain('if __name__ == "__main__":');
    await vi.waitFor(() => expect(unreachable).toHaveBeenLastCalledWith("python", "n = 0\nwhile n < 3:\n    n += 1\npass\n"));
    await new Promise((r) => setTimeout(r));
    await complete(editor(doc.replace("n.|", "n.|\nprint(n)"), completer({ server, unreachable })));
    expect(asked.at(-1)).toBe("n = 0\nwhile n < 3:\n    n += 1\nn.\nprint(n)\n");
  });
});

describe("plain strings", () => {
  test("a string that isn't an argument with known values lists nothing, typed into or on Tab", async () => {
    expect(labels(await complete(editor("```python\ndef f(city, country=\"|\"):\n```"), true))).toBeNull();
    expect(labels(await complete(editor("```python\nx = \"ci|\"\n```")))).toBeNull();
  });
});

describe("calls the block writes", () => {
  test("an attribute the block calls gets its brackets with no kernel, in an f-string too", async () => {
    const view = editor('```python\nprint(f"{city.title()} is in {country.tit|}")\n```');
    const r = (await complete(view))!;
    choose(view, r, "title");
    expect(shown(view)).toBe('```python\nprint(f"{city.title()} is in {country.title()|}")\n```');
  });

  test("R's `$` calls count, and a call with arguments puts the caret inside", async () => {
    const view = editor("```r\nm$fit(x)\nm$fi|\n```");
    const r = (await complete(view))!;
    choose(view, r, "fit");
    expect(shown(view)).toBe("```r\nm$fit(x)\nm$fit(|)\n```");
  });

  test("single-quoted Python literal values do not crash valueOptions", async () => {
    const args = vi.fn(async () => [{ name: "how", kind: "either", default: "'inner'", values: ["'inner'", "'outer'"] }]);
    const view = editor("```python\ndf.merge(how=|\n```", completer({ arguments: args }));
    const r = (await complete(view))!;
    expect(labels(r)).toEqual(["inner", "outer"]);
    const quoted = editor("```python\ndf.merge(how='in|'\n```", completer({ arguments: args }));
    expect(labels(await complete(quoted))).toEqual(["inner"]);
  });

  test("Python classes omit brackets in except and isinstance in code blocks", async () => {
    const kernel = vi.fn(async (_l: string, _c: string, cursor: number) => reply(["ZeroDivisionError"], cursor - "ZeroDivisionEr".length, [true]));
    const ex = editor("```python\nexcept ZeroDivisionEr|\n```", completer({ kernel }));
    const r1 = (await complete(ex))!;
    choose(ex, r1, "ZeroDivisionError");
    expect(shown(ex)).toBe("```python\nexcept ZeroDivisionError|\n```");

    const inst = editor("```python\nisinstance(e, ZeroDivisionEr|\n```", completer({ kernel }));
    const r2 = (await complete(inst))!;
    choose(inst, r2, "ZeroDivisionError");
    expect(shown(inst)).toBe("```python\nisinstance(e, ZeroDivisionError|\n```");

    const full = editor("```python\nexcept ZeroDivisionError|\n```", completer({ kernel }));
    expect(await complete(full)).toBeNull();
  });

  test("signatureLine ignores except (...) and skips / markers in parameter highlight", async () => {
    const sigSrc = vi.fn(async () => ({ name: "f", params: ["a", "/", "b"] }));
    const doc = "```python\ndef f(a, /, b): pass\nexcept (ValueError, ): pass\nf(1, 2)\n```";
    const exceptAt = doc.indexOf("except (") + "except (".length;
    const fAt = doc.indexOf("f(1, ") + "f(1, ".length;
    const state = EditorState.create({
      doc,
      selection: { anchor: exceptAt },
      extensions: [markdown({ base: markdownLanguage, codeLanguages, extensions: obsidian }), signatureLine(sigSrc)],
    });
    const view = new EditorView({ state: parsed(state), parent: document.body });
    views.push(view);
    view.dispatch({ selection: { anchor: exceptAt } });
    expect(sigSrc).not.toHaveBeenCalled();

    view.dispatch({ selection: { anchor: fAt } });
    await vi.waitFor(() => expect(view.dom.querySelector(".cm-signature-active")?.textContent).toBe("b"));
  });
});

describe("known parameter values and signature fallbacks", () => {
  const typeText = (view: EditorView, insert: string) => {
    const at = view.state.selection.main.head;
    view.dispatch({ changes: { from: at, insert }, selection: { anchor: at + insert.length }, userEvent: "input.type" });
  };

  test("path.read_text(encoding=) offers encodings without kernel or LSP, and inserts quoted value", async () => {
    const view = editor("```python\npath.read_text(encoding=|)\n```");
    const r = (await complete(view))!;
    expect(r.options.map((o) => o.displayLabel)).toEqual([
      '"utf-8"',
      '"utf-8-sig"',
      '"ascii"',
      '"latin-1"',
      '"cp1252"',
      '"utf-16"',
      '"utf-32"',
    ]);
    choose(view, r, "utf-8");
    expect(shown(view)).toBe('```python\npath.read_text(encoding="utf-8"|)\n```');
  });

  test("path.read_text(encoding = ) preserves spaces around = while opening and narrowing", async () => {
    const view = editor("```python\npath.read_text(encoding |)\n```");
    typeText(view, "=");
    await vi.waitFor(() => expect(currentCompletions(view.state).map((o) => o.displayLabel)).toContain('"utf-8"'));
    typeText(view, " ");
    await vi.waitFor(() => expect(currentCompletions(view.state).map((o) => o.displayLabel)).toContain('"utf-8"'));
    typeText(view, "u");
    await vi.waitFor(() => expect(currentCompletions(view.state).map((o) => o.displayLabel)).toEqual(['"utf-8"', '"utf-8-sig"', '"utf-16"', '"utf-32"']));
    expect(tabComplete(view)).toBe(true);
    await vi.waitFor(() => expect(shown(view)).toBe('```python\npath.read_text(encoding = "utf-8"|)\n```'));
  });

  test("typing quote after encoding= transitions cleanly to unquoted options inside quotes", async () => {
    const view = editor("```python\npath.read_text(encoding|)\n```");
    typeText(view, "=");
    await vi.waitFor(() => expect(currentCompletions(view.state).map((o) => o.displayLabel)).toContain('"utf-8"'));
    typeText(view, '"');
    await vi.waitFor(() => expect(currentCompletions(view.state).map((o) => o.label)).toEqual([
      "utf-8",
      "utf-8-sig",
      "ascii",
      "latin-1",
      "cp1252",
      "utf-16",
      "utf-32",
    ]));
    expect(currentCompletions(view.state)[0]?.displayLabel).toBeUndefined();
  });

  test("chained call Path('a.txt').read_text(encoding=) offers encodings without calling kernel arguments", async () => {
    const args = vi.fn(async () => null);
    const view = editor('```python\nPath("a.txt").read_text(encoding=|)\n```', completer({ arguments: args }));
    const r = (await complete(view))!;
    expect(r.options.map((o) => o.displayLabel)).toContain('"utf-8"');
    expect(args).not.toHaveBeenCalled();
  });

  test("open(mode=) and read_text(errors=) offer options while os.chmod(mode=) and report(errors=) do not", async () => {
    expect(labels(await complete(editor('```python\nopen("f", mode=|)\n```')))).toContain("rb");
    expect(labels(await complete(editor('```python\nos.chmod("f", mode=|)\n```')))).toBeNull();
    expect(labels(await complete(editor('```python\npath.read_text(errors=|)\n```')))).toContain("strict");
    expect(labels(await complete(editor('```python\nreport(errors=|)\n```')))).toBeNull();
  });

  test("explicit kernel values take precedence over curated fallback values", async () => {
    const args = vi.fn(async (): Promise<KernelArgument[]> => [
      { name: "encoding", kind: "either", values: ['"custom-enc"'], default: '"custom-enc"' },
    ]);
    const r = (await complete(editor("```python\npath.read_text(encoding=|)\n```", completer({ arguments: args }))))!;
    expect(r.options.map((o) => o.displayLabel)).toEqual(['"custom-enc"']);
  });

  test("LSP signature fallback works when kernel returns null, including positional slots", async () => {
    const signature = vi.fn(async () => ({
      name: "read_text",
      params: ["encoding: str | None = None", "errors: str | None = None", "newline: str | None = None"],
    }));
    const pos = await complete(editor('```python\npath.read_text("|")\n```', completer({ signature })));
    expect(labels(pos)).toContain("utf-8");

    const sigLit = vi.fn(async () => ({
      name: "merge",
      params: ["how: Literal['left', 'right'] = 'right'", "sort: bool = False"],
    }));
    const kw = (await complete(editor("```python\ndf.merge(how=|)\n```", completer({ signature: sigLit }))))!;
    expect(kw.options.map((o) => o.displayLabel)).toEqual(['"right"', '"left"']);
    const flag = (await complete(editor("```python\ndf.merge(sort=|)\n```", completer({ signature: sigLit }))))!;
    expect(labels(flag)).toEqual(["False", "True"]);
  });

  test("local def with Literal and bool annotations works with no kernel or LSP", async () => {
    const doc = [
      "```python",
      "def plot(style: Literal['solid', 'dashed'] = 'dashed', grid: bool = True):",
      "    pass",
      "",
      "plot(style=|)",
      "```",
    ].join("\n");
    const r = (await complete(editor(doc)))!;
    expect(r.options.map((o) => o.displayLabel)).toEqual(['"dashed"', '"solid"']);
    const grid = (await complete(editor(doc.replace("plot(style=|)", "plot(grid=|)"))))!;
    expect(labels(grid)).toEqual(["True", "False"]);
  });

  test("accepting encoding= from keyword autocomplete auto-opens encoding value options", async () => {
    const signature = vi.fn(async () => ({
      name: "read_text",
      params: ["encoding: str | None = None", "errors: str | None = None"],
    }));
    const view = editor("```python\npath.read_text(enc|)\n```", completer({ signature }));
    const r = (await complete(view))!;
    expect(labels(r)).toEqual(["encoding="]);
    choose(view, r, "encoding=");
    expect(shown(view)).toBe("```python\npath.read_text(encoding=|)\n```");
    await vi.waitFor(() => expect(currentCompletions(view.state).map((o) => o.displayLabel)).toContain('"utf-8"'));
  });
});

test("kernel and server see the Rust body without the label or directive", async () => {
  const server = vi.fn(async (_lang: string, _code: string, _offset: number) => null);
  const kernel = vi.fn(async (_lang: string, _code: string, _offset: number) => null);
  const view = editor("```rust\n// expected\n%%error\nlet n = 3;\nn.ab|\n```", completer({ server, kernel }));
  await complete(view);
  for (const ask of [kernel, server]) {
    expect(ask).toHaveBeenCalled();
    const [, code, offset] = ask.mock.calls[0];
    expect(code.startsWith("let n = 3;\nn.")).toBe(true);
    expect(code.slice(0, offset)).toBe(code.trimEnd());
  }
});

describe("list order", () => {
  const known = (names: string[]) => async () => ({ names, calls: new Map<string, boolean>(), variables: null });
  const kernelOf = (names: string[]) => async (_l: string, _c: string, cursor: number) => reply(names, cursor);

  test("a Rust list after . keeps the server's order, not the kernel's A to Z", async () => {
    const c = completer({ kernel: kernelOf(["abs", "count_ones", "zip"]), server: known(["zip", "abs"]) });
    expect(labels(await complete(editor("```rust\nnumber.|\n```", c)))).toEqual(["zip", "abs"]);
  });

  test("a Python list after . keeps the kernel's order", async () => {
    const c = completer({ kernel: kernelOf(["abs", "zip"]), server: known(["zip", "abs"]) });
    expect(labels(await complete(editor("```python\nframe.|\n```", c)))).toEqual(["abs", "zip"]);
  });

  test("a block's plain names come nearest the caret first, however often written", async () => {
    const doc = "```python\ntotal_old = 1\nprint(total_old)\nprint(total_old)\n\n\n\n\n\n\n\n\n\n\n\n\ntotal_new = 2\nprint(to|\n```";
    expect(labels(await complete(editor(doc)))).toEqual(["total_new", "total_old"]);
  });

  test("a name typed in full comes before a longer one that's nearer", async () => {
    const doc = "```python\ndata = 1\ndata_clean = 2\ny = data|\n```";
    expect(labels(await complete(editor(doc)))).toEqual(["data", "data_clean"]);
  });

  test("a name the block doesn't write doesn't jump the server's order when typed in full", async () => {
    const c = completer({ server: known(["len", "le"]) });
    expect(labels(await complete(editor("```rust\nsize.le|\n```", c)))).toEqual(["len", "le"]);
  });

  test("a name picked from the list comes first next time", async () => {
    const c = completer({ server: known(["pick_alpha", "pick_omega"]) });
    const view = editor("```rust\nnumber.pi|\n```", c);
    const first = (await complete(view))!;
    expect(labels(first)).toEqual(["pick_alpha", "pick_omega"]);
    const option = first.options[1]!;
    view.dispatch({ changes: { from: first.from, to: view.state.selection.main.head, insert: option.label }, annotations: pickedCompletion.of(option) });
    expect(labels(await complete(editor("```rust\nother.pi|\n```", c)))).toEqual(["pick_omega", "pick_alpha"]);
  });
});

describe("only what fits", () => {
  const from = (names: string[], more: object = {}) => async () => ({ names, calls: new Map<string, boolean>(), variables: null, ...more });
  const rust = (...codes: string[]) => codes.map((code) => "```rust\n" + code + "\n```").join("\n\n");
  /** What the server reads for the last block. */
  async function read(...codes: string[]) {
    const server = vi.fn(async (_l: string, _text: string, _at: number) => null);
    await complete(editor(rust(...codes), completer({ server })));
    return server.mock.calls[0]![1];
  }

  test("an earlier Rust program is read when this block uses what it defines, and what that uses", async () => {
    const text = await read("struct Bone;\nfn main() {}", "struct Cat;\nfn main() {}", "struct Dog(Bone);\nfn main() {}", "let d = Dog(Bone);\nd.|");
    expect(text).toContain("struct Dog(Bone);");
    expect(text).toContain("struct Bone;");
    expect(text).not.toContain("struct Cat;");
  });

  test("of two programs defining a name, the later is read; none if this block defines it", async () => {
    const text = await read("struct Dog(u8);\nfn main() {}", "struct Dog(i64);\nfn main() {}", "let d = Dog(1);\nd.|");
    expect(text).toContain("struct Dog(i64);");
    expect(text).not.toContain("struct Dog(u8);");
    expect(await read("struct Dog(u8);\nfn main() {}", "struct Dog;\nlet d = Dog;\nd.|")).not.toContain("struct Dog(u8);");
  });

  test("Rust blocks without a main are helpers, always read", async () => {
    expect(await read("fn helper() {}", "let a = 1;\na.|")).toContain("fn helper() {}");
  });

  test("once a Rust server answers, its names alone are listed: not the static ones nor the kernel's", async () => {
    const kernel = async (_l: string, _c: string, cursor: number) => reply(["Hasty"], cursor - 2);
    const c = completer({ kernel, server: from(["Handle"]) });
    expect(labels(await complete(editor(rust("Ha|"), c)))).toEqual(["Handle"]);
    // With no answer, the language's own words still are.
    expect(labels(await complete(editor(rust("Ha|"))))).toEqual(["HashMap", "HashSet"]);
  });

  test("an operator's methods wait for a letter, then come last", async () => {
    const c = completer({ server: from(["le", "len", "push"], { minor: new Set(["le"]) }) });
    expect(labels(await complete(editor(rust("v.|"), c)))).toEqual(["len", "push"]);
    expect(labels(await complete(editor(rust("v.le|"), c)))).toEqual(["len", "le"]);
  });

  test("a match inside a name waits for a third letter while others start so", async () => {
    const c = completer({ server: from(["push", "try_push"]) });
    expect(labels(await complete(editor(rust("v.pu|"), c)))).toEqual(["push"]);
    expect(labels(await complete(editor(rust("v.pus|"), c)))).toEqual(["push", "try_push"]);
    const only = completer({ server: from(["try_push"]) });
    expect(labels(await complete(editor(rust("v.pu|"), only)))).toEqual(["try_push"]);
  });

  test("a Rust block's own names out of scope come after those in it", async () => {
    const c = completer({ server: from(["count", "const"]) });
    expect(labels(await complete(editor(rust("struct A { colour: u8 }\nlet count = 1;\nco|"), c)))).toEqual(["count", "const", "colour"]);
  });

  test("a macro the block has called is listed once, as the macro", async () => {
    const c = completer({ server: from(["assert!", "assert_eq!"]) });
    expect(labels(await complete(editor(rust("assert_eq!(1, 1);\nas|"), c)))).toEqual(["assert_eq!", "assert!"]);
  });

  test("the names earlier Rust blocks use in most of them come first", async () => {
    const c = completer({ server: from(["expect", "unwrap", "map"]) });
    expect(labels(await complete(editor(rust("a.unwrap();\nfn main() {}", "b.unwrap();\nb.map();\nfn main() {}", "v.|"), c)))).toEqual(["unwrap", "map", "expect"]);
  });

  test("`move` and `pub` are offered though rust-analyzer leaves them out", async () => {
    const c = completer({ server: from(["module", "public"]) });
    expect(labels(await complete(editor(rust("mo|"), c)))).toEqual(["module", "move"]);
    expect(labels(await complete(editor(rust("pu|"), c)))).toEqual(["public", "pub"]);
  });

  test("a type to import is offered last, from its third letter, and brings its use line", async () => {
    const c = completer({ server: from(["Hashed"], { imports: new Map([["HashMap", "std::collections::HashMap"]]) }) });
    expect(labels(await complete(editor(rust("Ha|"), c)))).toEqual(["Hashed"]);
    expect(labels(await complete(editor(rust("has|"), c)))).toEqual(["Hashed"]);
    const view = editor(rust("// Count\nuse std::fmt;\nfn main() {\n    let m = Has|\n}"), c);
    const r = (await complete(view))!;
    expect(labels(r)).toEqual(["Hashed", "HashMap"]);
    choose(view, r, "HashMap");
    expect(shown(view)).toBe(rust("// Count\nuse std::fmt;\nuse std::collections::HashMap;\nfn main() {\n    let m = HashMap|\n}"));
    const first = editor(rust("// Count\nlet m = Has|"), c);
    choose(first, (await complete(first))!, "HashMap");
    expect(shown(first)).toBe(rust("// Count\nuse std::collections::HashMap;\nlet m = HashMap|"));
  });
});

describe("where only a few Rust names fit, before a letter is typed", () => {
  const rust = (code: string) => "```rust\n" + code + "\n```";
  const answers = (names: string[], over = {}) => async () => ({ names, calls: new Map<string, boolean>(), variables: null, ...over });
  const type = (view: EditorView, insert: string, userEvent = "input.type") => {
    const { head } = view.state.selection.main;
    view.dispatch({ changes: { from: head, insert }, selection: { anchor: head + insert.length }, userEvent });
  };
  const list = (view: EditorView) => currentCompletions(view.state).map((o) => o.label);

  test("a derive lists its traits with no server, those the note derives first", async () => {
    const view = editor(rust("#[derive(Hash)]\nstruct A;") + "\n\n" + rust("#[derive(|)]"));
    const r = (await complete(view))!;
    expect(labels(r)).toEqual(["Hash", "Debug", "Clone", "Copy", "PartialEq", "Eq", "Default", "PartialOrd", "Ord"]);
    choose(view, r, "Eq");
    expect(shown(view)).toContain("#[derive(PartialEq, Eq|)]");
    expect(labels(await complete(editor(rust("#[derive(Debug, P|)]"))))).toEqual(["PartialEq", "PartialOrd"]);
  });

  test("the list opens as the bracket, a comma's space or a new line is typed", async () => {
    const view = editor(rust("#[derive|"));
    type(view, "(");
    await vi.waitFor(() => expect(list(view)).toContain("Debug"));
    type(view, "Debug");
    type(view, ", ");
    await vi.waitFor(() => expect(list(view)[0]).toBe("Clone"));
    const arms = editor(rust("match s {|\n}"), completer({ server: answers(["Shape::Sq"], { only: true }) }));
    type(arms, "\n    ", "input");
    await vi.waitFor(() => expect(list(arms)).toEqual(["Shape::Sq"]));
  });

  test("only what the server says fits, the rest once a letter is typed", async () => {
    const server = answers(["count", "crate_name"], { waits: new Set(["crate_name"]), kinds: new Map([["count", "variable"]]) });
    const doc = (typed: string) => rust(`let near = 1;\narea(${typed}|)`);
    expect(labels(await complete(editor(doc(""), completer({ server }))))).toEqual(["count"]);
    expect(labels(await complete(editor(doc("c"), completer({ server }))))).toEqual(expect.arrayContaining(["count", "crate_name"]));
    expect(await complete(editor(doc("")))).toBeNull();
  });

  test("nothing opens on an ordinary new line or space", async () => {
    const c = completer({ server: answers(["count"]) });
    for (const code of ["let a = |", "if a {\n    |\n}", "|"]) expect(await complete(editor(rust(code + "\nx"), c))).toBeNull();
  });
});

describe("where only a few Python names fit, before a letter is typed", () => {
  const py = (code: string) => "```python\n" + code + "\n```";
  const type = (view: EditorView, insert: string) => {
    const { head } = view.state.selection.main;
    view.dispatch({ changes: { from: head, insert }, selection: { anchor: head + insert.length }, userEvent: "input.type" });
  };
  const list = (view: EditorView) => currentCompletions(view.state).map((o) => o.label);
  const param = (name: string, kind: KernelArgument["kind"], over: Partial<KernelArgument> = {}): KernelArgument => ({ name, kind, default: null, values: [], ...over });

  test("exceptions open after `except `, other blocks' own among them, and all names join by the second letter", async () => {
    const view = editor(py("class Bad(Exception): pass") + "\n\n" + py("try:\n    pass\nexcept|"));
    type(view, " ");
    await vi.waitFor(() => expect(list(view).slice(0, 2)).toEqual(["Bad", "ValueError"]));
    type(view, "K");
    await vi.waitFor(() => expect(list(view)).toEqual(["KeyError", "KeyboardInterrupt"]));
    const kernel = async (_l: string, _c: string, cursor: number) => reply(["socket"], cursor - 2);
    expect(labels(await complete(editor(py("try:\n    pass\nexcept so|"), completer({ kernel }))))).toContain("socket");
  });

  test("a raised one comes with its brackets", async () => {
    const view = editor(py("raise |"));
    choose(view, (await complete(view))!, "ValueError");
    expect(shown(view)).toBe(py("raise ValueError(|)"));
  });

  test("modules open after `import `, those the note imports first; `import` after a module, then its names", async () => {
    const server = vi.fn(async (_l: string, text: string) => ({ names: /import \n/.test(text) && text.includes("from") ? ["cos"] : ["abc", "builtins", "math"], calls: new Map<string, boolean>(), variables: null }));
    expect(labels(await complete(editor(py("import math") + "\n\n" + py("import |"), completer({ server }))))).toEqual(["math", "abc"]);
    const view = editor(py("from math |"), completer({ server }));
    const r = (await complete(view))!;
    view.dispatch({ changes: { from: r.from, insert: "import " }, selection: { anchor: r.from + 7 }, annotations: pickedCompletion.of(r.options[0]!) });
    await vi.waitFor(() => expect(list(view)).toEqual(["cos"]));
  });

  test("a call's keywords open after its needed arguments, not before, nor in `print`", async () => {
    const takes: Record<string, KernelArgument[]> = {
      merge: [param("right", "either"), param("how", "either", { default: '"inner"', values: ['"inner"', '"left"'] })],
      print: [param("args", "varargs"), param("sep", "keyword", { default: '" "' })],
      flag: [param("on", "either", { values: ["True", "False"] })],
    };
    const c = completer({ arguments: async (_l, callee) => takes[callee] ?? null });
    const at = async (code: string) => labels(await complete(editor(py(code), c)));
    expect(await at("merge(|)")).toBeNull();
    expect(await at("merge(b, |)")).toEqual(["inner", "left", "how="]);
    expect(await at("merge(b,|)")).not.toContain("how=");
    expect(await at("merge('a, b', how='left', |)")).toBeNull();
    expect(await at("print(|)")).toBeNull();
    expect(await at("print(a, |)")).toBeNull();
    expect(await at("flag(|)")).toEqual(["True", "False"]);
    // Tab still lists them all.
    const view = editor(py("merge(|)"), c);
    tabComplete(view);
    await vi.waitFor(() => expect(list(view)).toEqual(["right=", "how="]));
  });
});

describe("where only a few Julia names fit, before a letter is typed", () => {
  const jl = (code: string) => "```julia\n" + code + "\n```";
  const type = (view: EditorView, insert: string) => {
    const { head } = view.state.selection.main;
    view.dispatch({ changes: { from: head, insert }, selection: { anchor: head + insert.length }, userEvent: "input.type" });
  };
  const list = (view: EditorView) => currentCompletions(view.state).map((o) => o.label);

  test("types open after `::`, other blocks' own among them, and all names join by the second letter", async () => {
    const view = editor(jl("struct Dog end") + "\n\n" + jl("f(x:|)"));
    type(view, ":");
    await vi.waitFor(() => expect(list(view).slice(0, 2)).toEqual(["Dog", "Int"]));
    type(view, "V");
    await vi.waitFor(() => expect(list(view).slice(0, 2)).toEqual(["Vector", "Val"]));
    const kernel = async (_l: string, _c: string, cursor: number) => reply(["DataFrame"], cursor - 2);
    expect(labels(await complete(editor(jl("f(x::Da|)"), completer({ kernel }))))).toContain("DataFrame");
  });

  test("a call's keywords, then a chosen one's values", async () => {
    const view = editor(jl("sort(v;|)"));
    type(view, " ");
    await vi.waitFor(() => expect(list(view)).toContain("rev="));
    const r = (await complete(view))!;
    view.dispatch({ changes: { from: r.from, insert: "rev=" }, selection: { anchor: r.from + 4 }, annotations: pickedCompletion.of(r.options.find((o) => o.label === "rev=")!) });
    await vi.waitFor(() => expect(list(view)).toEqual(["true", "false"]));
  });

  test("modules: the note's, Julia's and the kernel's; a macro's letters find macros alone", async () => {
    const kernel = vi.fn(async (_l: string, code: string, cursor: number) => (code.includes("@") ? reply(["@time", "@timed"], cursor - 3) : reply(["CSV", "Zlib_jll"], cursor)));
    const found = labels(await complete(editor(jl("using Dates") + "\n\n" + jl("using |"), completer({ kernel }))))!;
    expect(found.slice(0, 2)).toEqual(["Dates", "Statistics"]);
    expect(found).toContain("CSV");
    expect(found).not.toContain("Zlib_jll");
    expect(labels(await complete(editor(jl("time_it = 1\n@ti|"), completer({ kernel }))))).toEqual(["time", "timed", "timev"]);
  });

  test("a thrown one comes with its brackets", async () => {
    const view = editor(jl("throw(|)"));
    choose(view, (await complete(view))!, "ArgumentError");
    expect(shown(view)).toBe(jl("throw(ArgumentError(|))"));
  });
});

describe("where only a few R names fit, before a letter is typed", () => {
  const r = (code: string) => "```r\n" + code + "\n```";
  const list = (view: EditorView) => currentCompletions(view.state).map((o) => o.label);
  const type = (view: EditorView, text: string) => {
    const at = view.state.selection.main.head;
    view.dispatch({ changes: { from: at, insert: text }, selection: { anchor: at + text.length }, userEvent: "input.type" });
  };

  test("a call's arguments, then a taken one's values; at the second letter the kernel's names join", async () => {
    const kernel = async (_l: string, _c: string, cursor: number) => reply(["na.omit", "na.rm = "], cursor - 2);
    const view = editor(r("cor(x, y,|)"), completer({ kernel }));
    type(view, " ");
    await vi.waitFor(() => expect(list(view)).toEqual(["use=", "method="]));
    choose(view, (await complete(view))!, "method=");
    expect(shown(view)).toBe(r("cor(x, y, method = |)"));
    expect(labels(await complete(view))).toEqual(["pearson", "kendall", "spearman"]);
    choose(view, (await complete(view))!, "kendall");
    expect(shown(view)).toBe(r("cor(x, y, method = \"kendall\"|)"));
    expect(labels(await complete(editor(r("mean(x, na|)"), completer({ kernel }))))!.slice(0, 2)).toEqual(["na.rm=", "na.omit"]);
  });

  test("in quotes: the choices bare, and packages", async () => {
    const view = editor(r("cor(x, y, method = \"|\")"));
    choose(view, (await complete(view))!, "spearman");
    expect(shown(view)).toBe(r("cor(x, y, method = \"spearman|\")"));
    expect(labels(await complete(editor(r("library(\"dpl|\")"))))).toEqual(["dplyr"]);
    expect(await complete(editor(r("mean(x, na.rm = \"|\")")))).toBeNull();
    expect(await complete(editor(r("paste(\"a|\")")))).toBeNull();
  });

  test("a function only the kernel knows: its arguments, but not by themselves where any value may come", async () => {
    const takes = (...matches: string[]) => completer({ kernel: async (_l: string, _c: string, cursor: number) => reply(matches, cursor) });
    const at = async (c: CodeCompleter) => labels(await complete(editor(r("rlm(x, |)"), c)));
    expect(await at(takes("x = ", "psi = ", "acc = "))).toEqual(["psi=", "acc="]);
    expect(await at(takes("x = ", "psi = ", "`...`"))).toBeNull();
  });

  test("packages: the note's, well-known ones and the kernel's", async () => {
    const kernel = async (_l: string, _c: string, cursor: number) => reply(["mypkg", "package = "], cursor);
    const found = labels(await complete(editor(r("library(car)") + "\n\n" + r("library(|)"), completer({ kernel }))))!;
    expect(found.slice(0, 2)).toEqual(["car", "tidyverse"]);
    expect(found).toContain("mypkg");
    expect(found.join()).not.toContain("=");
  });

  test("a pipe's verbs come with brackets; Tab with nothing to list is left to indent", async () => {
    const view = editor(r("library(dplyr)\ndf %>% |"));
    choose(view, (await complete(view))!, "filter");
    expect(shown(view)).toBe(r("library(dplyr)\ndf %>% filter(|)"));
    expect(tabComplete(editor(r("paste(a, |)")))).toBe(false);
  });
});
