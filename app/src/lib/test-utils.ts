// Shared helpers for unit tests.
import { Orchid } from "./app.svelte";
import type { Copilot } from "./state/copilot.svelte";
import type { LiveWeb } from "./ipc/backend";
import { MockBackend } from "./ipc/mock";
import type { KeyValueStore } from "./storage";
import type { Workspace } from "./state/workspace.svelte";

/** A `KeyValueStore` in memory; `data` shows what was saved. */
export function memoryStorage(): KeyValueStore & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return { data, getItem: (k) => data.get(k) ?? null, setItem: (k, v) => void data.set(k, v) };
}

/** An app with `files` open as vault "/mock/V" (in-memory storage unless given). */
export async function openApp(
  files: Record<string, string>,
  {
    storage = memoryStorage(),
    now,
    pdfText = async (path: string) => `[Page 1]\nThe text of ${path}.`,
  }: { storage?: KeyValueStore; now?: () => Date; pdfText?: (path: string) => Promise<string> } = {},
) {
  const backend = new MockBackend(files);
  const app = new Orchid(backend, { storage, now, pdfText });
  await app.openVault("/mock/V");
  await app.loadCopilot();
  return { backend, app: app as Orchid & { copilot: Copilot }, storage };
}

/** Live websites that do nothing, but for `parts`. */
export function fakeLiveWeb(parts: Partial<LiveWeb>): LiveWeb {
  return {
    open: async () => "live-web-1",
    warm() {},
    connect() {},
    bounds() {},
    visible() {},
    zoom() {},
    navigate: async () => {},
    go() {},
    reload() {},
    focus() {},
    blur() {},
    find: async () => ({ current: 0, total: 0 }),
    clip: async () => ({ title: "", markdown: "", url: "" }),
    close() {},
    answer() {},
    onState: async () => () => {},
    onAsk: async () => () => {},
    onSaved: async () => () => {},
    ...parts,
  };
}

/** Answer the next question `app.confirm` asks (`ok` or not) once it is
 *  showing; gives its title and message. */
export async function answerConfirm(app: Orchid, ok: boolean): Promise<string> {
  // Microtasks only, so it works under fake timers too.
  for (let i = 0; i < 1000 && !app.ui.confirm; i++) await Promise.resolve();
  const question = app.ui.confirm;
  if (!question) throw new Error("no question was asked");
  app.answerConfirm(ok);
  return [question.title, ...(question.items ?? []), question.message ?? ""].join(" ");
}

/** The active note shown again in a new pane on the right, which becomes
 *  active (the app's splits move a tab instead). */
export function showBeside(w: Workspace) {
  const path = w.activePath;
  w.splitNewTab(w.activePane, "right");
  if (path) w.open(path);
}
