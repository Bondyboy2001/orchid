/** Does the latest thing asked of it: at once, but in a burst (an arrow key
 *  held down, the pointer swept over a list) only once that stops. */
export class Burst {
  #timer: ReturnType<typeof setTimeout> | undefined;
  #last = -Infinity;

  /** Asks less than `gap` ms apart are one burst. */
  constructor(readonly gap: number) {}

  run(action: () => void) {
    this.cancel();
    const now = performance.now();
    const alone = now - this.#last >= this.gap;
    this.#last = now;
    if (alone) action();
    else this.#timer = setTimeout(action, this.gap);
  }

  cancel() {
    clearTimeout(this.#timer);
  }
}
