import type { Backend } from "./backend";
import type { MockBackend } from "./mock";
import { TauriBackend } from "./tauri";

export * from "./backend";

declare const __TAURI_BUILD__: boolean;

declare global {
  interface Window {
    __TAURI_INTERNALS__?: unknown;
    /** Present only in the browser (no Tauri): lets UI tests drive the mock vault. */
    __orchidMock?: MockBackend;
  }
}

/** The real backend inside Tauri synchronously, or null in a plain browser. */
export function createSyncBackend(): Backend | null {
  return window.__TAURI_INTERNALS__ ? new TauriBackend() : null;
}

/** The real backend inside Tauri; a seeded in-memory vault in a plain browser
 *  (loaded on demand, so the app itself doesn't ship the mock or demo notes). */
export async function createBackend(): Promise<Backend> {
  if ((typeof __TAURI_BUILD__ !== "undefined" && __TAURI_BUILD__) || window.__TAURI_INTERNALS__) {
    return new TauriBackend();
  }
  const [{ MockBackend }, { DEMO_VAULT }] = await Promise.all([import("./mock"), import("./demo")]);
  // `?bigVault=N` adds N generated notes and replays a first index as events
  // (UI tests use it to exercise indexing on a vault that isn't indexed yet).
  const big = Number(new URLSearchParams(window.location.search).get("bigVault") ?? 0);
  const files = { ...DEMO_VAULT };
  for (let i = 0; i < big; i++) files[`Generated ${Math.floor(i / 100)}/Note ${i}.md`] = `Generated note ${i}`;
  const mock = new MockBackend(files);
  if (big) mock.firstIndex = { batch: 200, everyMs: 30 };
  window.__orchidMock = mock;
  return mock;
}
