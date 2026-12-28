// The websites on screen in Orchid's panes, so ⌘F and ⌘G reach the
// one in the active tab (as `pdfPanes.ts` does for PDFs).
import { PathStacks } from "../state/pathStacks.svelte";

interface WebsiteHandle {
  /** Show the find field. */
  find(): void;
  /** Find the next (or previous) match of what's in it. */
  step(backwards: boolean): void;
  /** Show the page before (-1) or after (1) in the tab's own history;
   *  false if there's none. */
  go(dir: -1 | 1): boolean;
  /** Whether there's a page before (-1) or after (1); reactive. */
  can(dir: -1 | 1): boolean;
  /** The address of the page showing (for the copilot). */
  page(): string | null;
}

const handles = new PathStacks<WebsiteHandle>();

/** Track the site showing `path`; returns the function that stops. */
export const trackWebsite = (path: string, handle: WebsiteHandle) => handles.push(path, handle);

export const websiteFor = (path: string) => handles.top(path);
