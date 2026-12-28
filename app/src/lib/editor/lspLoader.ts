// Tracks whether the language server client has been loaded so vault resets
// don't eagerly import the 59 KB `languageServer` chunk on startup.
import { lazy } from "../lazy";

const client = lazy(() => import("./languageServer"));
let asked = false;

export function loadLanguageServer() {
  asked = true;
  return client.load();
}

/** The client, once loaded. */
export const languageServer = () => client.value;

export function resetLoadedLanguageServers(): void {
  if (asked) void client.load().then((m) => m.resetLanguageServers(), () => {});
}
