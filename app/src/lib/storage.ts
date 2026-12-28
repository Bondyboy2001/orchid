// Small values kept between launches (open tabs, per-vault settings):
// the WebView's localStorage in the app, an in-memory map in tests.

import type { StateScope, VaultEvent } from "./ipc";

export interface KeyValueStore {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

/** Something remembered by path for a vault: it keeps up as files are
 *  renamed, moved and deleted, saving at most once a batch. */
export interface PathStore {
  applyBatch(events: readonly VaultEvent[]): void;
}

/** localStorage, or null where it isn't available. */
export function defaultStorage(): KeyValueStore | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

/** The object kept as JSON under `key`; empty when missing or unreadable. */
export function readObject(storage: KeyValueStore | null, key: string): Record<string, unknown> {
  try {
    const saved: unknown = JSON.parse(storage?.getItem(key) ?? "{}");
    return saved && typeof saved === "object" ? (saved as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** Keep `value` as JSON under `key`. If storage is full or unavailable it
 *  just isn't remembered. */
export function writeJson(storage: KeyValueStore | null, key: string, value: unknown) {
  try {
    storage?.setItem(key, JSON.stringify(value));
  } catch {
    // Not remembered.
  }
}

/** What is remembered for each vault, and where its file is (`vaultState.ts`):
 *  with the vault, for every machine, or on this machine alone. */
export const VAULT_STATE = {
  settings: "vault",
  icons: "vault",
  locked: "vault",
  "pdf-places": "vault",
  "text-places": "vault",
  workspace: "machine",
  "web-tabs": "machine",
  "recent-files": "machine",
  "lean-english": "machine",
  expanded: "machine",
  "copilot-chat": "machine",
} as const satisfies Record<string, StateScope>;
export type VaultStateName = keyof typeof VAULT_STATE;

/** The storage key of the vault at `root`'s `name`. */
export const vaultKey = (name: VaultStateName, root: string) =>
  name === "copilot-chat" ? `orchid.copilot.chat.${root}` : `orchid:${name}:${root}`;

export const copilotChatKey = (root: string, tabKey?: string) =>
  tabKey ? `${vaultKey("copilot-chat", root)}:${tabKey}` : vaultKey("copilot-chat", root);
