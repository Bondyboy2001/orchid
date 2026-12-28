import { describe, expect, test } from "vitest";
import { TERMINAL_PATH, isTerminal } from "../paths";
import { showBeside } from "../test-utils";
import { tabBeside, Workspace } from "./workspace.svelte";

const paths = (w: Workspace) => w.panes.map((p) => p.tabs.map((t) => t.path));
const canGoBack = (w: Workspace) => (w.activeTab?.back.length ?? 0) > 0;
const canGoForward = (w: Workspace) => (w.activeTab?.forward.length ?? 0) > 0;

describe("Workspace", () => {
  test("open replaces the active tab; newTab adds; reopening activates", () => {
    const w = new Workspace();
    w.open("a.md");
    w.open("b.md");
    expect(paths(w)).toEqual([["b.md"]]);
    w.open("c.md", { newTab: true });
    expect(paths(w)).toEqual([["b.md", "c.md"]]);
    w.open("b.md");
    expect(w.activePath).toBe("b.md");
    expect(paths(w)).toEqual([["b.md", "c.md"]]);
  });

  test("a PDF goes to its green highlight only when just opened in its tab, not when back from the last session or gone back to", () => {
    const w = new Workspace();
    w.open("a.pdf");
    const tab = w.activeTab!;
    expect(tab.highlight).toBe(true);
    w.highlighted(tab);
    w.open("b.md");
    w.back();
    expect(tab.path).toBe("a.pdf");
    expect(tab.highlight).toBeUndefined();
    expect(Workspace.restore(w.snapshot(), () => true).activeTab!.highlight).toBeUndefined();
  });

  test("openAt puts a tab at a place in a given pane and makes that pane active", () => {
    const w = new Workspace();
    w.open("a.md");
    w.open("b.md", { newTab: true });
    showBeside(w);
    const [left, right] = w.panes;
    w.openAt(left.id, "c.md", 1);
    expect(paths(w)).toEqual([["a.md", "c.md", "b.md"], ["b.md"]]);
    expect(w.activePane).toBe(left.id);
    expect(w.activePath).toBe("c.md");
    // Already open there: activated where it is, not added again.
    w.openAt(left.id, "a.md", 3);
    expect(paths(w)[0]).toEqual(["a.md", "c.md", "b.md"]);
    expect(w.activePath).toBe("a.md");
    // Past the end goes last; the other pane gets it too.
    w.openAt(right.id, "d.md", 99);
    expect(paths(w)).toEqual([["a.md", "c.md", "b.md"], ["b.md", "d.md"]]);
    expect(w.activePane).toBe(right.id);
  });

  test("arrange puts a pane's tabs and its empty tab in a dragged order, the empty one staying active", () => {
    const w = new Workspace();
    w.open("a.md");
    w.open("b.md", { newTab: true });
    w.newTab();
    const pane = w.panes[0];
    const [a, b] = pane.tabs.map((t) => t.id);
    expect(pane.newTabAt).toBe(2);
    w.arrange(pane.id, [null, b, a]);
    expect(paths(w)).toEqual([["b.md", "a.md"]]);
    expect(pane.newTabAt).toBe(0);
    expect(pane.active).toBeNull();
    // An order that misses a tab changes nothing.
    w.arrange(pane.id, [a, null]);
    expect(paths(w)).toEqual([["b.md", "a.md"]]);
  });

  test("moveNewTabBeside moves the empty tab to a new pane at a side; a pane left with nothing goes", () => {
    const w = new Workspace();
    w.open("a.md");
    w.newTab();
    const first = w.panes[0];
    // Split from the empty tab: an empty pane. All it has can't go beside itself.
    showBeside(w);
    const second = w.panes[1];
    w.closeNewTab(first.id);
    expect(paths(w)).toEqual([["a.md"], []]);
    w.moveNewTabBeside(second.id, second.id, "right");
    expect(w.panes).toHaveLength(2);
    // An empty pane's own tab moves to the left of the first: its pane goes.
    w.moveNewTabBeside(second.id, first.id, "left");
    expect(paths(w)).toEqual([[], ["a.md"]]);
    expect(w.panes[1].id).toBe(first.id);
    expect(w.panes.reduce((sum, p) => sum + p.size, 0)).toBeCloseTo(1);
    expect(w.activePane).toBe(w.panes[0].id);
    // A ⌘T tab moves off its pane, which keeps its note.
    w.focusPane(first.id);
    w.newTab();
    w.moveNewTabBeside(first.id, first.id, "right");
    expect(paths(w)).toEqual([[], ["a.md"], []]);
    expect(first.newTabAt).toBeNull();
  });

  test("moveNewTab moves the empty tab to another pane's bar; a pane left with nothing goes", () => {
    const w = new Workspace();
    w.open("a.md");
    showBeside(w);
    const [left, right] = w.panes;
    w.focusPane(left.id);
    w.newTab();
    w.moveNewTab(left.id, right.id, 0);
    expect(left.newTabAt).toBeNull();
    expect(left.active).toBe(left.tabs[0].id);
    expect(right.newTabAt).toBe(0);
    expect(right.active).toBeNull();
    expect(w.activePane).toBe(right.id);
    // Moving it back out of a pane that only had it closes that pane.
    w.close(right.tabs[0].id);
    expect(w.panes).toHaveLength(2);
    w.moveNewTab(right.id, left.id, 1);
    expect(w.panes.map((p) => p.id)).toEqual([left.id]);
    expect(left.size).toBe(1);
    expect(left.newTabAt).toBe(1);
  });

  test("splitNewTab moves the empty tab into a new pane beside; a pane with nothing else keeps one", () => {
    const w = new Workspace();
    w.open("a.md");
    w.newTab();
    const left = w.panes[0];
    w.splitNewTab(left.id, "right");
    expect(paths(w)).toEqual([["a.md"], []]);
    expect(left.newTabAt).toBeNull();
    expect(left.active).toBe(left.tabs[0].id);
    expect(w.activePane).toBe(w.panes[1].id);
    expect(w.panes.map((p) => p.size)).toEqual([0.5, 0.5]);
    // From a pane that only has it: both show an empty tab.
    w.splitNewTab(w.panes[1].id, "left");
    expect(paths(w)).toEqual([["a.md"], [], []]);
    expect(w.activePane).toBe(w.panes[1].id);
  });

  test("moveTab reorders within a pane, or moves a tab to another", () => {
    const w = new Workspace();
    w.open("a.md");
    w.open("b.md", { newTab: true });
    w.open("c.md", { newTab: true });
    const [left] = w.panes;
    const id = (path: string) => w.panes.flatMap((p) => p.tabs).find((t) => t.path === path)!.id;
    // Indices count the tabs before the move: "a" to just before "c".
    w.moveTab(id("a.md"), left.id, 2);
    expect(paths(w)).toEqual([["b.md", "a.md", "c.md"]]);
    expect(w.activePath).toBe("a.md");
    w.moveTab(id("c.md"), left.id, 0);
    expect(paths(w)).toEqual([["c.md", "b.md", "a.md"]]);
    // Into another pane: it leaves this one.
    showBeside(w);
    const right = w.panes[1];
    expect(paths(w)).toEqual([["c.md", "b.md", "a.md"], ["c.md"]]);
    w.moveTab(id("b.md"), right.id, 0);
    expect(paths(w)).toEqual([["c.md", "a.md"], ["b.md", "c.md"]]);
    expect(w.activePane).toBe(right.id);
    expect(w.activePath).toBe("b.md");
    // A pane already showing the note: its tab is activated, the dragged one closes.
    w.moveTab(w.panes[0].tabs[0].id, right.id, 2);
    expect(paths(w)).toEqual([["a.md"], ["b.md", "c.md"]]);
    expect(w.activePath).toBe("c.md");
    // A pane's last tab moved out: that pane goes.
    w.moveTab(w.panes[0].tabs[0].id, right.id, 0);
    expect(paths(w)).toEqual([["a.md", "b.md", "c.md"]]);
  });

  test("splitOpen moves a file's tab to a new pane on either side, never showing it twice; splitMove moves a tab there", () => {
    const w = new Workspace();
    w.open("a.md");
    w.open("b.md", { newTab: true });
    const first = w.panes[0].id;
    w.splitOpen("a.md", first, "right");
    expect(paths(w)).toEqual([["b.md"], ["a.md"]]);
    expect(w.activePath).toBe("a.md");
    expect(w.activePane).toBe(w.panes[1].id);
    // A file not open in the pane opens beside it.
    w.splitOpen("c.md", first, "left");
    expect(paths(w)).toEqual([["c.md"], ["b.md"], ["a.md"]]);
    // Moving: the tab leaves its pane for the new one; a pane emptied by it goes.
    const tab = (path: string, pane: number) => w.panes[pane].tabs.find((t) => t.path === path)!.id;
    w.splitMove(tab("c.md", 0), w.panes[2].id, "right");
    expect(paths(w)).toEqual([["b.md"], ["a.md"], ["c.md"]]);
    expect(w.activePane).toBe(w.panes[2].id);
    // A pane's only tab split beside itself moves, leaving an empty tab.
    const last = w.panes[2];
    w.splitMove(last.tabs[0].id, last.id, "left");
    expect(paths(w)).toEqual([["b.md"], ["a.md"], ["c.md"], []]);
    expect([last.newTabAt, last.active]).toEqual([0, null]);
    expect(w.activePath).toBe("c.md");
  });

  test("splitActive (⌘\\) moves the active tab right; from the empty tab, that moves", () => {
    const w = new Workspace();
    w.open("a.md");
    w.open("b.md", { newTab: true });
    w.splitActive();
    expect(paths(w)).toEqual([["a.md"], ["b.md"]]);
    expect(w.activePath).toBe("b.md");
    w.newTab();
    w.splitActive();
    expect(paths(w)).toEqual([["a.md"], ["b.md"], []]);
  });

  test("panes share their width: a split halves its pane's share; resizing moves it between two; it's saved", () => {
    const w = new Workspace();
    w.open("a.md");
    showBeside(w);
    expect(w.panes.map((p) => p.size)).toEqual([0.5, 0.5]);
    w.splitOpen("b.md", w.panes[1].id, "right");
    expect(w.panes.map((p) => p.size)).toEqual([0.5, 0.25, 0.25]);
    w.resizePanes(w.panes[0].id, w.panes[1].id, 0.8);
    const [x, y, z] = w.panes.map((p) => p.size);
    expect([x, y, z].map((n) => Math.round(n * 1000) / 1000)).toEqual([0.6, 0.15, 0.25]);
    const again = Workspace.restore(w.snapshot(), () => true);
    expect(again.panes.map((p) => p.size)).toEqual(w.panes.map((p) => p.size));
    // A save from before sizes, or a damaged one, shares evenly.
    const old = Workspace.restore({ panes: [{ tabs: ["a.md"], active: 0 }, { tabs: ["a.md"], active: 0, size: -3 }], activePane: 0 }, () => true);
    expect(old.panes.map((p) => p.size)).toEqual([0.5, 0.5]);
  });

  test("a closed pane's width goes to the pane that takes its place, so the panes still fill the window", () => {
    const w = new Workspace();
    w.open("a.md");
    showBeside(w);
    w.close(w.panes[1].tabs[0].id);
    expect(w.panes.map((p) => p.size)).toEqual([1]);

    showBeside(w);
    w.splitOpen("b.md", w.panes[1].id, "right");
    expect(w.panes.map((p) => p.size)).toEqual([0.5, 0.25, 0.25]);
    w.close(w.panes[1].tabs[0].id);
    expect(w.panes.map((p) => p.size)).toEqual([0.5, 0.5]);
    // The last one's goes to the one before it.
    w.close(w.panes[1].tabs[0].id);
    expect(w.panes.map((p) => p.size)).toEqual([1]);
  });

  test("restored panes fill the window, though a pane whose notes are gone is left out", () => {
    const snapshot = { panes: [{ tabs: ["a.md"], active: 0, size: 0.5 }, { tabs: ["gone.md"], active: 0, size: 0.5 }], activePane: 0 };
    expect(Workspace.restore(snapshot, (p) => p === "a.md").panes.map((p) => p.size)).toEqual([1]);
    // As saved with only half the window by the time a pane closed without passing its width on.
    const half = Workspace.restore({ panes: [{ tabs: ["a.md"], active: 0, size: 0.5 }], activePane: 0 }, () => true);
    expect(half.panes.map((p) => p.size)).toEqual([1]);
  });

  test("close activates a neighbour and drops empty extra panes", () => {
    const w = new Workspace();
    w.open("a.md");
    w.open("b.md", { newTab: true });
    w.open("c.md", { newTab: true });
    w.activate(w.panes[0].tabs[1].id);
    w.close(w.panes[0].tabs[1].id);
    expect(w.activePath).toBe("c.md");
    showBeside(w);
    expect(paths(w)).toEqual([["a.md", "c.md"], ["c.md"]]);
    expect(w.activePane).toBe(w.panes[1].id);
    w.close(w.panes[1].tabs[0].id);
    expect(paths(w)).toEqual([["a.md", "c.md"]]);
    w.close(w.panes[0].tabs[0].id);
    w.close(w.panes[0].tabs[0].id);
    expect(paths(w)).toEqual([[]]);
    expect(w.activePath).toBeNull();
  });

  test("renames and deletions follow tabs, including folders", () => {
    const w = new Workspace();
    w.open("f/a.md");
    w.open("f/b.md", { newTab: true });
    w.open("g.md", { newTab: true });
    w.renamed("f", "h");
    expect(paths(w)).toEqual([["h/a.md", "h/b.md", "g.md"]]);
    w.removed("h");
    expect(paths(w)).toEqual([["g.md"]]);
  });

  test("open paths are listed once", () => {
    const w = new Workspace();
    w.open("a.md");
    showBeside(w);
    w.open("b.md", { newTab: true });
    expect(w.openPaths).toEqual(["a.md", "b.md"]);
  });

  test("retained paths: every tab's note and its history, in every pane, once", () => {
    const w = new Workspace();
    w.open("a.md");
    w.open("b.md");
    w.open("c.md");
    w.back(); // showing b, a behind, c ahead
    showBeside(w);
    w.open("d.md");
    expect(w.retainedPaths.sort()).toEqual(["a.md", "b.md", "c.md", "d.md"]);
    w.activate(w.panes[0].tabs[0].id);
    w.open("e.md"); // a new step drops c, ahead of b
    expect(w.retainedPaths.sort()).toEqual(["a.md", "b.md", "d.md", "e.md"]);
  });

  test("history is bounded, stepping back and forth included", () => {
    const w = new Workspace();
    for (let i = 0; i < 80; i++) w.open(`${i}.md`);
    expect(w.activeTab!.back).toHaveLength(50);
    expect(w.retainedPaths).not.toContain("0.md");
    while (w.back());
    expect(w.activeTab!.forward).toHaveLength(50);
    expect(w.retainedPaths).toHaveLength(51);
  });

  test("going back or forward to a note another tab shows switches to that tab (one tab per note)", () => {
    const w = new Workspace();
    w.open("a.md");
    w.open("b.md"); // tab 1: a -> b
    w.open("a.md", { newTab: true }); // tab 2 shows a
    w.activate(w.pane.tabs[0].id);
    expect(w.back()).toBe("a.md");
    expect(w.pane.tabs.map((t) => t.path)).toEqual(["b.md", "a.md"]); // no second tab on a
    expect(w.activeTab).toBe(w.pane.tabs[1]);
    // The first tab's own history is untouched: back from it still leads to a.
    expect(w.pane.tabs[0].back).toEqual(["a.md"]);
    w.close(w.pane.tabs[1].id);
    expect(w.back()).toBe("a.md");
    expect(w.forward()).toBe("b.md");
    w.open("b.md", { newTab: true }); // shown already: activates tab 1
    w.open("c.md", { newTab: true });
    w.activate(w.pane.tabs[0].id);
    w.back(); // tab 1 back to a
    w.open("c.md"); // tab 2 has it: activates it
    w.activate(w.pane.tabs[0].id);
    expect(w.forward()).toBe("b.md");
    expect(w.pane.tabs.map((t) => t.path)).toEqual(["b.md", "c.md"]);
  });

  test("back and forward retrace what a tab showed, like a browser", () => {
    const w = new Workspace();
    w.open("a.md");
    w.open("b.md");
    w.open("c.md");
    expect(canGoBack(w)).toBe(true);
    expect(canGoForward(w)).toBe(false);
    expect(w.back()).toBe("b.md");
    expect(w.back()).toBe("a.md");
    expect(w.back()).toBeNull(); // nothing further back
    expect(w.activePath).toBe("a.md");
    expect(w.forward()).toBe("b.md");
    expect(canGoForward(w)).toBe(true);
    w.open("d.md"); // a new step drops the forward entries
    expect(canGoForward(w)).toBe(false);
    expect(w.back()).toBe("b.md");
    expect(w.back()).toBe("a.md");
    expect(paths(w)).toEqual([["a.md"]]);
  });

  test("history is per tab; switching tabs or revealing in the shown note adds no step", () => {
    const w = new Workspace();
    w.open("a.md");
    w.open("b.md");
    w.open("c.md", { newTab: true });
    expect(canGoBack(w)).toBe(false); // a new tab starts with no history
    w.open("b.md"); // switches to the first tab
    w.open("b.md", { line: 2 }); // already showing it: no new step
    expect(w.back()).toBe("a.md");
    expect(canGoBack(w)).toBe(false);
  });

  test("a note opened from a link in a new tab goes back to the linking tab, and forward again", () => {
    const w = new Workspace();
    w.open("a.md");
    w.open("b.md", { newTab: true, from: "a.md" });
    expect(w.activePath).toBe("b.md");
    expect(canGoBack(w)).toBe(true);
    expect(w.back()).toBe("a.md");
    expect(paths(w)).toEqual([["a.md", "b.md"]]); // switched tabs, nothing replaced
    expect(canGoForward(w)).toBe(true);
    expect(w.forward()).toBe("b.md");
    expect(w.activePath).toBe("b.md");
    // Round trips don't pile up entries.
    w.back();
    w.forward();
    expect(w.pane.tabs[0].forward).toEqual(["b.md"]);
    expect(w.pane.tabs[1].back).toEqual(["a.md"]);
  });

  test("renames rewrite history; deletions drop it", () => {
    const w = new Workspace();
    w.open("f/a.md");
    w.open("b.md");
    w.open("f/c.md");
    expect(w.back()).toBe("b.md");
    w.renamed("f", "g");
    expect(w.forward()).toBe("g/c.md");
    expect(w.back()).toBe("b.md");
    expect(w.back()).toBe("g/a.md");
    w.forward();
    w.forget("g/c.md");
    expect(canGoForward(w)).toBe(false);
    // a, b, gone, b: once "gone" goes, the two b steps are one.
    w.open("gone.md");
    w.open("b.md");
    w.forget("gone.md");
    expect(w.back()).toBe("g/a.md");
    w.removed("g/a.md");
    expect(paths(w)).toEqual([[]]);
  });

  test("a new tab is empty until a note opens in it, then sits after the old active tab", () => {
    const w = new Workspace();
    w.open("a.md");
    w.open("b.md", { newTab: true });
    w.activate(w.panes[0].tabs[0].id);
    w.newTab();
    expect(w.pane.active).toBeNull();
    expect(w.activePath).toBeNull();
    expect(w.pane.newTabAt).toBe(1);
    w.open("c.md");
    expect(paths(w)).toEqual([["a.md", "c.md", "b.md"]]);
    expect(w.activePath).toBe("c.md");
    expect(w.pane.newTabAt).toBeNull();
  });

  test("closing a new tab goes back to the tab beside it", () => {
    const w = new Workspace();
    w.open("a.md");
    w.open("b.md", { newTab: true });
    w.newTab();
    w.closeNewTab();
    expect(w.activePath).toBe("b.md");
    expect(w.pane.newTabAt).toBeNull();
  });

  test("the new tab stays open while another tab shows, and is filled only while it shows", () => {
    const w = new Workspace();
    w.open("a.md");
    w.newTab();
    const pane = w.pane;
    w.activate(pane.tabs[0].id);
    expect(pane.newTabAt).toBe(1);
    expect(w.activePath).toBe("a.md");
    // Opening over the active tab, or a note already open, leaves it be.
    w.open("b.md");
    expect(paths(w)).toEqual([["b.md"]]);
    expect(pane.newTabAt).toBe(1);
    // A new tab beside the active one goes before it.
    w.open("c.md", { newTab: true });
    expect(paths(w)).toEqual([["b.md", "c.md"]]);
    expect(pane.newTabAt).toBe(2);
    // Shown again (⌘T, or clicked), the next note fills it.
    w.newTab();
    expect(pane.newTabAt).toBe(2);
    expect(w.activeTab).toBeNull();
    w.activate(pane.tabs[0].id);
    w.showNewTab(pane.id);
    expect(w.activeTab).toBeNull();
    w.open("d.md");
    expect(paths(w)).toEqual([["b.md", "c.md", "d.md"]]);
    expect(pane.newTabAt).toBeNull();
    expect(w.activePath).toBe("d.md");
  });

  test("closing the new tab while another shows keeps that one showing; tabs dropped before it push it along", () => {
    const w = new Workspace();
    w.open("a.md");
    w.open("b.md", { newTab: true });
    w.newTab();
    const pane = w.pane;
    w.activate(pane.tabs[0].id);
    w.openAt(pane.id, "c.md", 0);
    expect(paths(w)).toEqual([["c.md", "a.md", "b.md"]]);
    expect(pane.newTabAt).toBe(3);
    w.moveTab(pane.tabs[0].id, pane.id, 3);
    expect(paths(w)).toEqual([["a.md", "b.md", "c.md"]]);
    expect(pane.newTabAt).toBe(2);
    w.activate(pane.tabs[0].id);
    w.closeNewTab(pane.id);
    expect(pane.newTabAt).toBeNull();
    expect(w.activePath).toBe("a.md");
  });

  test("each tab keeps its own view (editing, reading or raw), also when it shows another note", () => {
    const w = new Workspace();
    w.open("a.md");
    expect(w.activeTab?.mode).toBe("edit");
    w.setMode("read");
    w.open("b.md");
    expect(w.activeTab?.mode).toBe("read");
    w.open("c.md", { newTab: true });
    expect(w.activeTab?.mode).toBe("edit");
    showBeside(w);
    expect(w.activeTab?.mode).toBe("edit");
  });

  test("new tabs use the default view", () => {
    let mode: "edit" | "read" | "raw" = "read";
    const w = new Workspace(() => mode);
    w.open("a.md");
    expect(w.activeTab?.mode).toBe("read");
    mode = "raw";
    w.open("b.md", { newTab: true });
    expect(w.activeTab?.mode).toBe("raw");
  });

  test("toggling reading view goes back to the editing view the tab had", () => {
    const w = new Workspace();
    w.open("a.md");
    w.toggleMode("read");
    expect(w.activeTab?.mode).toBe("read");
    w.toggleMode("read");
    expect(w.activeTab?.mode).toBe("edit");
    w.toggleMode("raw");
    expect(w.activeTab?.mode).toBe("raw");
    w.toggleMode("read");
    w.toggleMode("read");
    expect(w.activeTab?.mode).toBe("raw");
    w.toggleMode("raw");
    expect(w.activeTab?.mode).toBe("edit");
  });

  test("views are saved with the tabs; older saves restore with the default view", () => {
    const w = new Workspace();
    w.open("a.md");
    w.setMode("raw");
    w.open("b.md", { newTab: true });
    w.setMode("read");
    w.open("gone.md", { newTab: true });
    const back = Workspace.restore(w.snapshot(), (p) => p !== "gone.md");
    expect(back.panes[0].tabs.map((t) => [t.path, t.mode])).toEqual([["a.md", "raw"], ["b.md", "read"]]);
    const old = Workspace.restore({ panes: [{ tabs: ["a.md"], active: 0 }], activePane: 0 }, () => true, () => "read");
    expect(old.activeTab?.mode).toBe("read");
    const bad = Workspace.restore({ panes: [{ tabs: ["a.md"], active: 0, modes: ["nonsense" as "edit"] }], activePane: 0 }, () => true);
    expect(bad.activeTab?.mode).toBe("edit");
  });

  test("a locked note shows reading view, unsplit, and its view can't change until it's unlocked", () => {
    const locked = new Set<string>();
    const w = new Workspace(() => "edit", (p) => locked.has(p));
    w.open("a.md");
    w.setMode("raw");
    w.toggleSplit();
    locked.add("a.md");
    const tab = w.activeTab!;
    expect([w.viewOf(tab), w.splitOf(tab)]).toEqual(["read", false]);
    w.setMode("edit");
    w.toggleMode("raw");
    w.toggleSplit();
    expect([w.viewOf(tab), w.splitOf(tab)]).toEqual(["read", false]);
    // Unlocked, it's back as it was.
    locked.delete("a.md");
    expect([w.viewOf(tab), w.splitOf(tab)]).toEqual(["raw", true]);
  });

  test("split view and the editing view reading view returns to are saved with the tabs", () => {
    const w = new Workspace();
    w.open("a.md");
    w.toggleSplit();
    w.open("b.md", { newTab: true });
    w.setMode("raw");
    w.setMode("read");
    w.open("c.md", { newTab: true });
    w.setMode("raw");
    w.toggleSplit();
    const back = Workspace.restore(JSON.parse(JSON.stringify(w.snapshot())), () => true);
    expect(back.panes[0].tabs.map((t) => [t.path, t.mode, t.editMode, !!t.split])).toEqual([
      ["a.md", "edit", "edit", true],
      ["b.md", "read", "raw", false],
      ["c.md", "raw", "raw", true],
    ]);
    // A save from before splits were kept, or a split with reading view, opens unsplit.
    const odd = Workspace.restore({ panes: [{ tabs: ["a.md", "b.md"], active: 0, modes: ["edit", "read"], splits: [false, true] }], activePane: 0 }, () => true);
    expect(odd.panes[0].tabs.map((t) => !!t.split)).toEqual([false, false]);
  });
});


describe("the terminal tab", () => {
  test("splitMove puts the terminal alone in a new pane on the requested side", () => {
    const w = new Workspace();
    w.open("a.md");
    w.toggleTerminal();
    const id = w.activeTab!.id;
    w.splitMove(id, w.panes[0].id, "left");
    expect(paths(w)).toEqual([[TERMINAL_PATH], ["a.md"]]);
    w.splitMove(w.panes[1].tabs[0].id, w.panes[0].id, "right");
    expect(paths(w)).toEqual([[TERMINAL_PATH], ["a.md"]]);
  });
  test("toggling opens it in a new tab, then goes back to the tab before it", () => {
    const w = new Workspace();
    w.open("a.md");
    w.toggleTerminal();
    expect(paths(w)).toEqual([["a.md", TERMINAL_PATH]]);
    expect(w.activePath).toBe(TERMINAL_PATH);
    w.toggleTerminal();
    expect(w.activePath).toBe("a.md");
    expect(paths(w)).toEqual([["a.md", TERMINAL_PATH]]);
  });
  test("toggling brings an open terminal to the front instead of opening a second", () => {
    const w = new Workspace();
    w.open("a.md");
    w.toggleTerminal();
    w.open("b.md", { newTab: true });
    w.toggleTerminal();
    expect(w.activePath).toBe(TERMINAL_PATH);
    expect(paths(w).flat().filter(isTerminal)).toHaveLength(1);
  });
  test("opening a file from the terminal never replaces it", () => {
    const w = new Workspace();
    w.toggleTerminal();
    w.open("a.md");
    expect(paths(w)).toEqual([[TERMINAL_PATH, "a.md"]]);
  });
  test("filePath is the file the terminal was opened beside", () => {
    const w = new Workspace();
    w.open("notes/a.md");
    w.toggleTerminal();
    expect(w.filePath).toBe("notes/a.md");
    w.close(w.panes[0].tabs[0].id);
    expect(w.filePath).toBeNull();
  });
  test("toggling back with the earlier tab closed stays on the terminal", () => {
    const w = new Workspace();
    w.open("a.md");
    w.toggleTerminal();
    w.close(w.panes[0].tabs[0].id);
    w.toggleTerminal();
    expect(w.activePath).toBe(TERMINAL_PATH);
  });
  test("it survives a snapshot when the caller says it exists", () => {
    const w = new Workspace();
    w.open("a.md");
    w.toggleTerminal();
    const back = Workspace.restore(w.snapshot(), (p) => isTerminal(p) || p === "a.md");
    expect(paths(back)).toEqual([["a.md", TERMINAL_PATH]]);
  });
  test("renames and removals of files leave it alone", () => {
    const w = new Workspace();
    w.toggleTerminal();
    w.renamed(TERMINAL_PATH, "x.md");
    w.removed(TERMINAL_PATH);
    expect(paths(w)).toEqual([[TERMINAL_PATH]]);
  });
  test("a link followed from it keeps it out of history, and it has none of its own", () => {
    const w = new Workspace();
    w.toggleTerminal();
    w.open("a.md", { newTab: true, from: TERMINAL_PATH });
    expect(w.activeTab?.back).toEqual([]);
    w.activate(w.panes[0].tabs[0].id);
    expect(w.back()).toBeNull();
  });

  describe("following a link to a file showing in another pane", () => {
    const setup = () => {
      const w = new Workspace();
      w.open("book.pdf");
      w.open("nb.notebook", { newTab: true });
      w.splitMove(w.activeTab!.id, w.activePane, "right");
      return w;
    };

    test("tabBeside finds the other pane's tab, its showing one first", () => {
      const w = setup();
      const pane = w.panes.find((p) => p.tabs.some((t) => t.path === "book.pdf"))!;
      expect(tabBeside(w.panes, w.activePane, "book.pdf")?.pane).toBe(pane);
      expect(tabBeside(w.panes, w.activePane, "nb.notebook")).toBeNull();
      expect(tabBeside(w.panes, w.activePane, "other.md")).toBeNull();
    });

    test("reuse shows the page there and leaves the active pane alone", () => {
      const w = setup();
      const active = w.activePane;
      w.open("book.pdf", { page: 7, reuse: true });
      expect(w.activePane).toBe(active);
      expect(w.activePath).toBe("nb.notebook");
      expect(paths(w).flat().filter((p) => p === "book.pdf")).toHaveLength(1);
      const pdf = w.panes.flatMap((p) => p.tabs).find((t) => t.path === "book.pdf")!;
      expect(pdf.page).toBe(7);
    });

    test("reuse of a file shown nowhere opens a new tab instead of replacing the active one", () => {
      const w = setup();
      w.open("other.md", { reuse: true });
      expect(paths(w).flat().sort()).toEqual(["book.pdf", "nb.notebook", "other.md"]);
      expect(w.activePath).toBe("other.md");
    });

    test("without reuse a file open elsewhere replaces the active tab", () => {
      const w = setup();
      w.open("book.pdf");
      expect(w.activePath).toBe("book.pdf");
    });
  });
});
