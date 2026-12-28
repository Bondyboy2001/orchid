// Where an embedded file loads from: its target resolved as the core
// resolves links, then an asset URL. The editor's embeds find files
// this way, sharing one cache.
import type { Backend } from "./ipc";

/** URLs found already, by note and target: an image redrawn (the cursor
 *  leaving its line) shows at once. Emptied when files come, go or are
 *  renamed (`filesVersion`), and when it grows large. */
const known = { filesVersion: -1, urls: new Map<string, string>() };
const MAX_KNOWN = 1000;

function urlsAt(filesVersion: number): Map<string, string> {
  if (known.filesVersion !== filesVersion) {
    known.filesVersion = filesVersion;
    known.urls.clear();
  }
  return known.urls;
}

const keyOf = (from: string, target: string, markdown: boolean) => `${markdown ? "markdown" : "wiki"}\0${from}\0${target}`;

/** The URL found already for `target` embedded in note `from` (`markdown`
 *  for `![](…)`), while files are as they were (`filesVersion`). */
export function knownEmbedUrl(from: string, target: string, markdown: boolean, filesVersion: number | undefined): string | undefined {
  return filesVersion === undefined ? undefined : urlsAt(filesVersion).get(keyOf(from, target, markdown));
}

/** The URL `target` embedded in note `from` loads from, or null if it
 *  names no file. Kept for `knownEmbedUrl` unless files changed meanwhile
 *  (it may resolve elsewhere now). */
export async function embedUrl(
  backend: Backend, from: string, target: string, markdown: boolean, filesVersion: () => number | undefined,
): Promise<string | null> {
  const version = filesVersion();
  const path = (await backend.resolveLink(from, target, markdown))?.path;
  const url = path ? backend.assetUrl(path) : null;
  if (url && version !== undefined && version === filesVersion()) {
    const urls = urlsAt(version);
    if (urls.size >= MAX_KNOWN) urls.clear();
    urls.set(keyOf(from, target, markdown), url);
  }
  return url;
}
