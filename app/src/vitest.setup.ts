// CodeMirror parses for at most 20 ms when a state is made or changed, then
// leaves the rest to a background parse. On a busy machine (a GC pause, the
// other test workers) that time can run out on a short note, and a test
// reading the tree right after an edit then fails now and then. In tests a
// timed parse runs to its end instead; how far it parses (the first 3,000
// characters of a new state) is unchanged.
import { ParseContext } from "@codemirror/language";

type Work = (until: number | (() => boolean), upto?: number) => boolean;
const proto = ParseContext.prototype as unknown as { work: Work };
const work = proto.work;
if (typeof work !== "function") throw new Error("CodeMirror's ParseContext.work moved: update src/vitest.setup.ts");
proto.work = function (this: unknown, until, upto) {
  return work.call(this, typeof until === "number" ? () => false : until, upto);
};
