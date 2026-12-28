import { fenceReader, frontmatterEnd } from "../noteText";
import { scanText } from "../wasm/textWasm";

/** Replace the first unlinked occurrence of `term` on a single Markdown line,
 *  skipping wikilinks `[[...]]`, inline code `` `...` ``, markdown links `[...](...)`,
 *  and URLs. */
function replaceMentionInLine(line: string, term: string): string {
  const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const lead = /^\w/.test(term) ? "\\b" : "(?<!\\w)";
  const trail = /\w$/.test(term) ? "\\b" : "(?!\\w)";
  const re = new RegExp(`${lead}(${escaped})${trail}`, "i");
  // Partition the line into protected spans (code, links, URLs) and plain prose.
  const skip = /`[^`]*`|\[\[[^\]]*\]\]|!?\[[^\]]*\]\([^)]*\)|https?:\/\/\S+/g;
  let at = 0;
  for (const m of line.matchAll(skip)) {
    const idx = m.index ?? 0;
    if (idx > at) {
      const seg = line.slice(at, idx);
      const hit = re.exec(seg);
      if (hit) {
        const matched = hit[1];
        const link = matched === term ? `[[${term}]]` : `[[${term}|${matched}]]`;
        return line.slice(0, at + hit.index) + link + line.slice(at + hit.index + matched.length);
      }
    }
    at = idx + m[0].length;
  }
  if (at < line.length) {
    const seg = line.slice(at);
    const hit = re.exec(seg);
    if (hit) {
      const matched = hit[1];
      const link = matched === term ? `[[${term}]]` : `[[${term}|${matched}]]`;
      return line.slice(0, at + hit.index) + link + line.slice(at + hit.index + matched.length);
    }
  }
  return line;
}

function replaceCandidate(text: string, term: string, spans: Uint32Array): string {
  for (let i = 0; i < spans.length; i += 2) {
    const from = spans[i], to = spans[i + 1];
    const line = text.slice(from, to);
    const updated = replaceMentionInLine(line, term);
    if (updated !== line) return text.slice(0, from) + updated + text.slice(to);
  }
  return text;
}

/** Apply `replaceMentionInLine` at `lineNo` (1-based), or the first eligible
 *  prose line outside YAML frontmatter and fenced code blocks if shifted. */
export function linkMentionInText(text: string, lineNo: number, term: string): string {
  if (text.length >= 4096 && term && !term.includes("\0")) {
    const input = term + "\0" + text;
    const target = scanText(input, "mentions_wasm", lineNo);
    if (target) {
      const updated = replaceCandidate(text, term, target);
      if (updated !== text) return updated;
      return replaceCandidate(text, term, scanText(input, "mentions_wasm")!);
    }
  }
  const lines = text.split("\n");
  const skipLine = new Uint8Array(lines.length);
  const body = text.slice(0, frontmatterEnd(text)).split("\n").length - 1;
  const fenced = fenceReader();
  for (let i = 0; i < lines.length; i++) skipLine[i] = Number(i < body || fenced(lines[i]));
  const targetIdx = lineNo - 1;
  if (targetIdx >= 0 && targetIdx < lines.length && !skipLine[targetIdx]) {
    const updated = replaceMentionInLine(lines[targetIdx], term);
    if (updated !== lines[targetIdx]) {
      lines[targetIdx] = updated;
      return lines.join("\n");
    }
  }
  for (let k = 0; k < lines.length; k++) {
    if (skipLine[k]) continue;
    const updated = replaceMentionInLine(lines[k], term);
    if (updated !== lines[k]) {
      lines[k] = updated;
      return lines.join("\n");
    }
  }
  return text;
}
