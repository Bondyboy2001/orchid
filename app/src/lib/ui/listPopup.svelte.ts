import { tick } from "svelte";

/** A button that opens a list to choose from (`.current`, then a `button` a
 *  choice in `list`): the arrows move, Enter or a click chooses, Escape closes
 *  it (and only it) with focus back on the button, a press outside closes it. */
export class ListPopup {
  open = $state(false);
  selected = $state(0);
  root = $state.raw<HTMLElement>();
  list = $state.raw<HTMLElement>();
  /** Typed in to filter the list, so it keeps the focus. */
  input = $state.raw<HTMLInputElement>();

  async show(selected: number) {
    this.selected = Math.max(0, selected);
    this.open = true;
    await tick();
  }

  #items = () => [...(this.list?.querySelectorAll("button") ?? [])];

  /** Focus the selected choice (or the box to filter by), and show it.
   *  Without the focus scrolling, which would slide the whole window. */
  focus() {
    const item = this.#items()[this.selected];
    (this.input ?? item)?.focus({ preventScroll: true });
    if (!item || !this.list) return;
    const at = item.getBoundingClientRect();
    const view = this.list.getBoundingClientRect();
    if (at.top < view.top) this.list.scrollTop -= view.top - at.top;
    else if (at.bottom > view.bottom) this.list.scrollTop += at.bottom - view.bottom;
  }

  close() {
    this.open = false;
    this.root?.querySelector<HTMLButtonElement>(".current")?.focus({ preventScroll: true });
  }

  onkeydown = (e: KeyboardEvent) => {
    if (!this.open) return;
    if (e.key === "Escape") {
      e.stopPropagation();
      this.close();
    } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      const count = this.#items().length;
      if (count) this.selected = (this.selected + (e.key === "ArrowDown" ? 1 : -1) + count) % count;
      this.focus();
    } else if (e.key === "Enter" && this.input && this.#items().length) {
      this.#items()[this.selected]?.click();
    } else return;
    e.preventDefault();
  };

  onpointerdown = (e: PointerEvent) => {
    if (this.open && !this.root?.contains(e.target as Node)) this.open = false;
  };
}
