// The languages a `.language` file can be for: its name says which ("Spanish",
// or "español").

/** Those macOS (and Linux, where Orchid does it) translates and the detector tells apart first, then more it only tells apart. */
const CODES = [
  "es", "fr", "de", "it", "pt", "ja", "ko", "zh", "ru", "nl", "pl", "tr", "uk", "ar", "hi", "id", "th", "vi",
  "sv", "da", "no", "fi", "el", "cs", "hu", "ro", "he", "bg", "ca", "hr", "sr", "sk", "sl", "lt", "lv", "et", "fa", "ur", "bn", "ta", "cy", "la", "eo", "af", "en",
] as const;

export interface Language {
  code: string;
  name: string;
}

const inEnglish = new Intl.DisplayNames(["en"], { type: "language" });

/** Every language, by its English name; `reader`'s own is left out. */
export const languagesFor = (reader: string): Language[] => CODES.filter((code) => code !== reader).map((code) => ({ code, name: inEnglish.of(code) ?? code }));

/** The English name of the language `code` ("Spanish"). */
export const englishName = (code: string): string => inEnglish.of(code) ?? code;

const plain = (name: string) => name.normalize("NFC").toLowerCase();

let codes: Map<string, string> | undefined;

/** The language called `name`, in English or in itself; one named in a longer
 *  name ("Spanish verbs") counts. Null for no language known here. */
export function codeOf(name: string): string | null {
  codes ??= new Map([
    ...CODES.map((code): [string, string] => [plain(new Intl.DisplayNames([code], { type: "language" }).of(code) ?? code), code]),
    ...CODES.map((code): [string, string] => [plain(inEnglish.of(code) ?? code), code]),
    ["mandarin", "zh"],
  ]);
  const whole = plain(name.trim());
  const found = codes.get(whole);
  if (found) return found;
  for (const word of whole.split(/[^\p{L}\p{M}]+/u)) {
    const code = codes.get(word);
    if (code) return code;
  }
  return null;
}

/** The reader's own language, which words are translated to: the computer's,
 *  or English when that's the one being learned. */
export function readerLanguage(learning?: string): string {
  const own = (globalThis.navigator?.language ?? "en").split("-")[0]!;
  return own === learning ? "en" : own;
}
