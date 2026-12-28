import type { Text } from "@codemirror/state";

export function calloutPreview(doc: Text, line: number) {
  if (!/^\s*>\s*\[!(?:figure|table)\]/i.test(doc.line(line).text)) return null;
  const caption: string[] = [];
  let media = 0;
  for (let n = line + 1; n <= doc.lines; n++) {
    const match = /^\s*>\s*(.*)/.exec(doc.line(n).text);
    if (!match || match[1].startsWith("[!")) break;
    const part = match[1].trim();
    if (!part) continue;
    if (/^(?:!\[|\|)/.test(part)) media ||= n;
    else if (!part.startsWith("[Paste ")) caption.push(part);
  }
  return { media, caption: caption.join(" ") };
}
