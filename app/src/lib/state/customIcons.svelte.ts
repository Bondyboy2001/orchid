// Icons and colours chosen for files and folders in the tree (right-click →
// Change icon), per vault (vaultState.ts). They move along when what they
// belong to is renamed, moved or deleted.
import type { VaultEvent } from "../ipc";
import { readObject, writeJson, type KeyValueStore, type PathStore, vaultKey } from "../storage";
import { isIconColor, isPickerIcon, type IconColor, type PickerIconName } from "../icons/iconMeta";
import { movedEntries } from "../paths";

/** An icon in place of the usual one, a colour for it, or both. */
type Custom = { icon?: PickerIconName; color?: IconColor };

/** A saved entry: an icon's name (as saved before colours) or a `Custom`. */
function readCustom(saved: unknown): Custom | null {
  if (isPickerIcon(saved)) return { icon: saved };
  if (!saved || typeof saved !== "object") return null;
  const { icon, color } = saved as Record<string, unknown>;
  const custom: Custom = { ...(isPickerIcon(icon) && { icon }), ...(isIconColor(color) && { color }) };
  return custom.icon || custom.color ? custom : null;
}

export class CustomIcons implements PathStore {
  // Raw: every change replaces the whole object. A deep proxy would also keep
  // a signal for each path the tree ever asked about, and walk them all on
  // every vault event.
  #icons = $state.raw<Record<string, Custom>>({});
  #storage: KeyValueStore | null;
  #key: string;

  private constructor(storage: KeyValueStore | null, root: string) {
    this.#storage = storage;
    this.#key = vaultKey("icons", root);
  }

  /** This vault's icons; anything unreadable or unknown is left out. */
  static load(storage: KeyValueStore | null, root: string): CustomIcons {
    const icons = new CustomIcons(storage, root);
    icons.#icons = Object.fromEntries(
      Object.entries(readObject(storage, icons.#key)).flatMap(([path, entry]) => {
        const custom = readCustom(entry);
        return custom ? [[path, custom]] : [];
      }),
    );
    return icons;
  }

  get(path: string): PickerIconName | null {
    return this.#icons[path]?.icon ?? null;
  }

  color(path: string): IconColor | null {
    return this.#icons[path]?.color ?? null;
  }

  has(path: string): boolean {
    return path in this.#icons;
  }

  /** Give `path` an icon and a colour; null for either keeps the usual one. */
  set(path: string, icon: PickerIconName | null, color: IconColor | null = null) {
    const { [path]: _, ...rest } = this.#icons;
    const custom: Custom = { ...(icon && { icon }), ...(color && { color }) };
    this.#icons = icon || color ? { ...rest, [path]: custom } : rest;
    this.#save();
  }

  /** Keep up with renames, moves and deletions (a folder's contents too). */
  applyBatch(events: readonly VaultEvent[]) {
    const moved = movedEntries(Object.entries(this.#icons), events);
    if (!moved) return;
    this.#icons = Object.fromEntries(moved);
    this.#save();
  }

  #save() {
    writeJson(this.#storage, this.#key, this.#icons);
  }
}
