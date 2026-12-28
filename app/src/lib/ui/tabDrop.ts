// Where a drag over a pane's tab bar would put a tab: files dragged from the
// tree open there, tabs dragged along it move there. Pane.svelte marks each
// tab bar (`data-tab-drop`, the pane's id) and its tabs (`data-tab-index`).

interface TabPlace {
  pane: number;
  index: number;
}

/** The place under (x, y), if it's over a tab bar: before the first tab
 *  whose middle is right of the pointer. */
export function tabPlaceAt(x: number, y: number): TabPlace | null {
  const bar = document.elementFromPoint(x, y)?.closest<HTMLElement>("[data-tab-drop]");
  if (!bar) return null;
  const tabs = [...bar.querySelectorAll<HTMLElement>("[data-tab-index]")];
  const index = tabs.filter((t) => {
    const box = t.getBoundingClientRect();
    return box.left + box.width / 2 < x;
  }).length;
  return { pane: Number(bar.dataset.tabDrop), index };
}

export const samePlace = (a: TabPlace | null, b: TabPlace | null) => a?.pane === b?.pane && a?.index === b?.index;
