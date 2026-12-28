// Web addresses as typed, and the website link files (`.url`) that keep one.
// A link file is an internet shortcut, so Finder and Windows open it too:
//
//   [InternetShortcut]
//   URL=https://example.com/watch/1
import type { LiveWeb } from "../ipc/backend";
import { withScheme } from "../paths";

const SEARCH = "https://www.google.com/search?q=";

/** The web address typed as `raw`, or null if it isn't one. */
export function webUrl(raw: string): string | null {
  try {
    return new URL(withScheme(raw.trim())).href;
  } catch {
    return null;
  }
}

/** Where text typed in an address bar goes: the address it is, or else a
 *  Google search for it. Null if it says http(s) but isn't an address. */
export function addressOrSearch(raw: string): string | null {
  const typed = raw.trim();
  const url = webUrl(typed);
  if (/^https?:\/\//i.test(typed)) return url;
  if (url) {
    const { hostname, port, username } = new URL(url);
    // A name ending as sites' do, or this computer, a bare number address, or a port. (`3.14` parses as one too.)
    const named = /\.[a-z][a-z\d-]*\.?$/i.test(hostname) || url.startsWith("http:") || port !== "";
    if (named && !username && !/\s/.test(typed)) return url;
  }
  return SEARCH + encodeURIComponent(typed);
}

/** How long a connection is counted on to stay open unused. */
const CONNECTED_MS = 20_000;
let connectedAt = -Infinity;

/** While `typed` would be searched for, have a connection to Google ready
 *  (~70 ms sooner). Nothing typed is sent. */
export function connectAhead(web: LiveWeb | undefined, typed: string) {
  if (!web || !typed.trim() || performance.now() - connectedAt < CONNECTED_MS || !addressOrSearch(typed)?.startsWith(SEARCH)) return;
  connectedAt = performance.now();
  web.connect(SEARCH);
}

/** A link file's text for `url`. */
export const linkFileText = (url: string) => `[InternetShortcut]\r\nURL=${url}\r\n`;

/** The web address in a link file's `text`; null if there's none (only
 *  http(s) counts: a shortcut can also name a local file or an app). */
export function linkFileUrl(text: string): string | null {
  const url = /^[ \t]*URL[ \t]*=(.*)$/im.exec(text)?.[1].trim() ?? "";
  return /^https?:\/\//i.test(url) ? webUrl(url) : null;
}
