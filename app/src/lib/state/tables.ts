// The tables on screen (CSV, TSV, Parquet), so ⌘F and ⌘G reach the one in
// the active tab.
import { PathStacks } from "./pathStacks.svelte";

interface TableHandle {
  /** Open the find bar, or go back to it. */
  find(): void;
  step(previous: boolean): void;
}

const handles = new PathStacks<TableHandle>();

/** Track the table showing `path`; returns the function that stops. */
export const trackTable = (path: string, handle: TableHandle, active: boolean) => handles.push(path, handle, active);
export const tableFor = (path: string) => handles.top(path);
