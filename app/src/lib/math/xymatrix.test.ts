import { describe, expect, test } from "vitest";
import { readMatrix } from "./xymatrix";

const read = (tex: string) => readMatrix(`\\xymatrix${tex}`, "\\xymatrix".length);
const arrow = (tex: string) => read(`{A ${tex} & B & C \\\\ D & E & F}`).arrows[0];

describe("readMatrix", () => {
  test("a square: entries without their arrows, and where each arrow goes", () => {
    const { rows, arrows } = read("{\nX' \\ar[r]^{f'} \\ar[d]_g & X \\ar[d] \\\\\nZ' \\ar[r] & Z\n}");
    expect(rows.map((row) => row.map(({ tex }) => tex))).toEqual([
      ["X'", "X"],
      ["Z'", "Z"],
    ]);
    expect(arrows.map(({ from, to }) => [from.row, from.column, to.row, to.column])).toEqual([
      [0, 0, 0, 1],
      [0, 0, 1, 0],
      [0, 1, 1, 1],
      [1, 0, 1, 1],
    ]);
    expect(arrows[0].labels).toEqual([{ tex: "f'", side: "^", at: 0.5, edges: false }]);
    expect(arrows[1].labels[0]).toMatchObject({ tex: "g", side: "_" });
  });

  test("signs in braces or an environment are the entry's own, and a last \\\\ or comment adds nothing", () => {
    expect(read("{\\frac{a & b}{c \\\\ d} & \\begin{matrix} 1 & 2 \\\\ 3 & 4 \\end{matrix} \\\\ % & no\n C \\\\ }").rows.map((row) => row.length)).toEqual([2, 1]);
  });

  test("the shapes of arrows", () => {
    const shape = (style: string) => {
      const { tail, line, head, lines } = arrow(`\\ar${style}[r]`);
      return [tail, line, head, lines];
    };
    expect(shape("")).toEqual(["", "-", ">", 1]);
    expect(shape("@{=>}")).toEqual(["", "-", ">", 2]);
    expect(shape("@2")).toEqual(["", "-", ">", 2]);
    expect(shape("@{=}")).toEqual(["", "-", "", 2]);
    expect(shape("@{-->}")).toEqual(["", "--", ">", 1]);
    expect(shape("@{..>}")).toEqual(["", ".", ">", 1]);
    expect(shape("@{~>}")).toEqual(["", "~", ">", 1]);
    expect(shape("@{->>}")).toEqual(["", "-", ">>", 1]);
    expect(shape("@{>->}")).toEqual([">", "-", ">", 1]);
    expect(shape("@{|->}")).toEqual(["|", "-", ">", 1]);
    expect(shape("@{<-}")).toEqual(["<", "-", "", 1]);
    expect(shape("@{^{(}->}")).toEqual(["^(", "-", ">", 1]);
    expect(shape("@{_(->}")).toEqual(["_(", "-", ">", 1]);
    expect(shape("@{ (->}")).toEqual(["^(", "-", ">", 1]);
    expect(shape("@{}")).toEqual(["", "", "", 1]);
  });

  test("curves, shifts, loops, targets and the places of labels", () => {
    expect(arrow("\\ar@/^1pc/[rr]").bend).toBeCloseTo(1.2);
    expect(arrow("\\ar@/_/[rr]").bend).toBeLessThan(0);
    expect(arrow("\\ar@<-1ex>[r]").shift).toBeCloseTo(-0.43);
    expect(arrow("\\ar@(ul,dl)[]")).toMatchObject({ loop: ["ul", "dl"], to: { row: 0, column: 0 } });
    expect(arrow("\\ar@(ur,dr)^f").to).toEqual({ row: 0, column: 0 });
    expect(arrow("\\ar[1,2]").to).toEqual({ row: 1, column: 2 });
    expect(arrow('\\ar"2,3"').to).toEqual({ row: 1, column: 2 });
    expect(arrow("\\rto^f")).toMatchObject({ to: { row: 0, column: 1 }, labels: [{ tex: "f" }] });
    expect(arrow("\\ar[r]^-{f}_(.3)\\alpha|{h}").labels).toMatchObject([
      { tex: "f", edges: true },
      { tex: "\\alpha", at: 0.3, side: "_" },
      { tex: "h", side: "|" },
    ]);
    expect(arrow("\\ar[rrd]|!{[r];[d]}\\hole").labels[0].crossing).toEqual([
      { row: 0, column: 1 },
      { row: 1, column: 0 },
    ]);
  });

  test("corners: which way each comes, the entry it's level with, and the labels before and after it", () => {
    const { turns, labels, to } = arrow("\\ar `r[d] `/5pt d^l[r]^p [rd]_q");
    expect(turns).toEqual([
      { way: "r", out: "", cell: { row: 1, column: 0 }, radius: 1 },
      { way: "d", out: "l", cell: { row: 0, column: 1 }, radius: expect.closeTo(0.5) },
    ]);
    expect(to).toEqual({ row: 1, column: 1 });
    expect(labels).toMatchObject([{ tex: "p", turn: 1 }, { tex: "q" }]);
    expect(labels[1].turn).toBeUndefined();
  });

  test("2-cells: two arrows that bend apart, or one, or none, and the short one between them", () => {
    const [upper, lower, between] = read("{A \\rtwocell^F_G{\\ \\ t} & B}").arrows;
    expect(upper).toMatchObject({ to: { row: 0, column: 1 }, labels: [{ tex: "F", side: "^" }] });
    expect(lower).toMatchObject({ bend: -upper.bend, labels: [{ tex: "G", side: "_" }] });
    expect(between).toMatchObject({ cell: 0, head: ">", lines: 2, labels: [{ tex: "t" }] });
    const half = read("{A \\rruppertwocell^F{t} & & B}").arrows;
    expect(half).toHaveLength(2);
    expect(half[1].cell).toBeGreaterThan(0);
    const bare = read("{A \\rtwocell<\\omit>{<-2>\\varphi} & B}").arrows;
    expect(bare).toHaveLength(1);
    expect(bare[0]).toMatchObject({ labels: [{ tex: "\\varphi" }] });
    expect(bare[0].cell).toBeGreaterThan(0);
    expect(read("{A \\rtwocell^f_g{^t} & B}").arrows[2]).toMatchObject({ tail: "<", head: "" });
    expect(read("{A \\rtwocell^f_g{=t} & B}").arrows[2]).toMatchObject({ tail: "", head: "", lines: 2 });
  });

  test("the gaps", () => {
    expect(read("@C=1em@R=2pc{A}")).toMatchObject({ columnGap: 1, rowGap: 2.4 });
    expect(read("@R-1pc{A}").rowGap).toBeCloseTo(1.2);
    expect(read("@!C{A}")).toMatchObject({ evenColumns: true, evenRows: false });
  });

  test("what it can't read is said, with where", () => {
    expect(() => read("{A \\ar[r] }")).toThrow("out of the diagram");
    expect(() => read("{A \\ar@{@@}[r] & B}")).toThrow("Unknown arrow");
    expect(() => read("{A \\ar[r] & B")).toThrow("Missing '}'");
    expect(() => read("{A \\save & B}")).toThrow("\\save");
  });
});
