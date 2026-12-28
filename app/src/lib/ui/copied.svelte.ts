// Every copy button's feedback, so they all behave alike: the copy icon, then
// a green tick in its place for a moment after a copy (label
// "Copied"). A clipboard that can't be used leaves the button as it was.

export const COPIED_MS = 1200;

export class Copied<K = boolean> {
  value = $state<K | null>(null);
  #timer: ReturnType<typeof setTimeout> | undefined;

  get on(): boolean {
    return this.value !== null;
  }

  is(key: K): boolean {
    return this.value === key;
  }

  /** Run `write` (which puts something on the clipboard), then mark `key` copied. */
  async copy(write: () => unknown, key: K = true as K, ms = COPIED_MS): Promise<void> {
    try {
      await write();
    } catch {
      return;
    }
    this.value = key;
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => {
      if (this.value === key) this.value = null;
    }, ms);
  }

  clear(): void {
    clearTimeout(this.#timer);
    this.value = null;
  }
}

/** Put `text` on the clipboard (rejects if there is none to use). */
export const writeClipboard = (text: string) => navigator.clipboard.writeText(text);
