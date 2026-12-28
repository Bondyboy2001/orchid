// What a cell's output says and offers, for both that draw it: the component
// (CellOutput.svelte) and the editor's plain DOM for finished text (cells.ts).
import type { AnsiPart } from "../ipc";
import { runTime } from "../notebook/run";
import type { Cell } from "./notebooks.svelte";
import { CSI_RE } from "./streamText";

interface OutputHead {
  text: string;
  time: string | null;
  tone: "ok" | "bad" | "plain";
}

/** The head: how long a run that ended took, green or red as it went, or
 *  what is happening (or happened) instead and for how long, by `now`. */
export function outputHead(cell: Cell, now: number): OutputHead {
  const soFar = () => runTime(Math.max(0, now - cell.started));
  const took = cell.millis === null ? null : runTime(cell.millis);
  if (cell.installing?.length) {
    return { text: `installing ${cell.installing.join(", ")}…`, time: cell.status === "running" ? soFar() : null, tone: "plain" };
  }
  switch (cell.status) {
    case "queued": return { text: "queued", time: null, tone: "plain" };
    case "running": return { text: "running", time: soFar(), tone: "plain" };
    case "asking": return { text: "waiting for input", time: null, tone: "plain" };
    case "ok": return { text: took ?? "", time: null, tone: "ok" };
    case "error": return { text: took ?? "", time: null, tone: "bad" };
    case "stopped": return { text: "stopped", time: took, tone: "plain" };
    case "died": return { text: "session ended", time: null, tone: "bad" };
    case "failed": return { text: "couldn't run", time: null, tone: "bad" };
  }
}

export const canCopyOutput = (cell: Cell) => !!cell.error || cell.printed || cell.outputs.some((o) => o.type === "error" || o.type === "markup");

export const hasFailed = (cell: Cell) => cell.status === "error" || cell.outputs.some((o) => o.type === "error");

/** A value's text as its parts, without colour codes or the blank lines around it. */
export function trimmedPlain(text: string): AnsiPart[] {
  const clean = text.replace(CSI_RE, "").replace(/^(?:[^\S\n]*\n)+/, "").replace(/(?:\n[^\S\n]*)+$/, "");
  return clean ? [{ text: clean, cls: null }] : [];
}
