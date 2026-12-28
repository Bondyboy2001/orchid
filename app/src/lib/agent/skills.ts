import { hasNotebookPath, isMarkdownBook } from "../paths";
import review from "./skills/review/SKILL.md?raw";
import modeRules from "./skills/textbook/mode-rules.json";
import textbookBenchmark from "./skills/textbook/BENCHMARK.md?raw";
import textbookRepair from "./skills/textbook/REPAIR.md?raw";
import textbook from "./skills/textbook/SKILL.md?raw";

const builtinSkills: Record<string, string> = { textbook, review };
const TEXTBOOK_MODE_RE = Object.fromEntries(
  Object.entries(modeRules).map(([rule, pattern]) => [rule, new RegExp(pattern, "i")]),
) as Record<keyof typeof modeRules, RegExp>;
const textbookMode = (rule: keyof typeof modeRules, message: string) => TEXTBOOK_MODE_RE[rule].test(message);
const FRONTMATTER_RE = /^---\r?\n([\s\S]*?)\r?\n---/;
const DESCRIPTION_RE = /^description:\s*(.+)$/m;
const SKILL_NAME_RE = /\/([a-z0-9][a-z0-9_-]*)\/SKILL\.md$/i;
const BOOK_LINK_RE = /(?:^|[\s[("])((?:[^\s[\]()"]*\/)?(?:text)?books\/[^\n\]]+?\.md\b|[^\s[\]()"]+\.md\b)(\.\w+)?/gi;
const SLASH_CMD_RE = /(?:^|\s)\/([\w-]+)(?=[\s.,!?;:)\]]|$)/g;
const QUESTION_RE = /^\s*(?:(?:can|could|would)\s+you\s+)?(?:please\s+)?(?:how|why|explain)\b/i;
const TEXTBOOK_NEGATED_RE = /\b(?:don['’]t|never|avoid|not|without)\s+(?:(?:please|ever|automatically|the|a|this|textbook|book|ocr)\s+)*(?:clean(?:ing)?(?:\s*up)?|fix(?:ing)?|audit(?:ing)?|compar(?:e|ing)|check(?:ing)?|verif(?:y|ying)|repair(?:ing)?|us(?:e|ing) (?:the )?textbook skill)\b/gi;
const TEXTBOOK_USE_RE = /\buse (?:the )?textbook skill\b/i;
const TEXTBOOK_ACTION_RE = /\b(?:audit|clean\s*up|repair|fix)\b.*\b(?:textbook|book|ocr|converted|aster)\b/i;
const TEXTBOOK_NOUN_ACTION_RE = /\b(?:textbook|book|ocr)\b.*\b(?:cleanup|clean\s*up|audit|repair|fix(?:es|ing)?)\b/i;
const TEXTBOOK_COMPARE_RE = /\b(?:compare|check|verify)\b.*\b(?:pdf|textbook|book)\b.*\b(?:pdf|textbook|book)\b|\bpdf\s+comparison\b/i;
const REVIEW_NEGATED_RE = /\b(?:don['’]t|never|avoid|not|without)\s+(?:(?:please|ever|automatically|the|a|this)\s+)*(?:review(?:ing)?|proofread(?:ing)?|spell[\s-]?check(?:ing)?|check(?:ing)?)\b/gi;
const REVIEW_VERB_RE = /\b(?:proofread|spell[\s-]?check)\b/i;
const REVIEW_TARGET_RE = /\breview\b.*\b(?:file|note|doc(?:ument)?|chapter|section|textbook|book|errors?|typos?|math|spelling|formatting)\b/i;
const REVIEW_CHECK_RE = /\bcheck\b.*\b(?:errors?|typos?|mistakes?|math|spelling|formatting)\b/i;

/** Return a built-in skill's prompt body, appending mode-specific supplements on demand. */
export function builtinSkillBody(name: string, message = ""): string | undefined {
  const base = builtinSkills[name];
  if (!base) return undefined;
  if (name === "textbook") {
    const parts = [base.trimEnd()];
    const benchmark = textbookMode("benchmark", message);
    const noManual = textbookMode("limited", message)
      || textbookMode("automaticOnly", message)
      || textbookMode("noWrite", message)
      || (textbookMode("inspect", message) && !textbookMode("repair", message))
      || (textbookMode("oneShot", message) && benchmark);
    if (!noManual) parts.push(textbookRepair.trim());
    if (benchmark) parts.push(textbookBenchmark.trim());
    return parts.join("\n\n");
  }
  return base;
}

export interface Skill {
  name: string;
  description?: string;
  path?: string;
}

function parseDescription(markdown: string): string | undefined {
  const fm = FRONTMATTER_RE.exec(markdown)?.[1];
  if (!fm) return undefined;
  const line = DESCRIPTION_RE.exec(fm)?.[1]?.trim();
  if (!line) return undefined;
  return line.replace(/^["']|["']$/g, "");
}

export function skillNames(paths: string[]): Skill[] {
  const skills: Skill[] = Object.entries(builtinSkills).map(([name, body]) => {
    const description = parseDescription(body);
    return description ? { name, description } : { name };
  });
  const taken = new Set(["new", "history", "undo", ...Object.keys(builtinSkills)]);
  for (const path of paths) {
    const name = SKILL_NAME_RE.exec(path)?.[1].toLowerCase();
    if (!name || taken.has(name)) continue;
    taken.add(name);
    skills.push({ name, path });
  }
  return skills;
}

export function requestedSkill(message: string, skills: Skill[], paths: string[]) {
  let eligible: boolean | undefined;
  const isEligibleTextbook = () => {
    if (eligible !== undefined) return eligible;
    if (hasNotebookPath(message) || paths.some(hasNotebookPath)) return (eligible = false);
    let explicit = false;
    for (const [, path, extraExtension] of message.matchAll(BOOK_LINK_RE)) {
      if (extraExtension || !isMarkdownBook(path)) return (eligible = false);
      explicit = true;
    }
    return (eligible = explicit || paths.some(isMarkdownBook));
  };

  for (const match of message.matchAll(SLASH_CMD_RE)) {
    const hit = skills.find((s) => s.name === match[1].toLowerCase());
    if (hit) return hit.name === "textbook" && !isEligibleTextbook() ? undefined : hit;
  }
  if (QUESTION_RE.test(message)) return;
  const intent = message.replace(TEXTBOOK_NEGATED_RE, "");
  const cleanup = TEXTBOOK_USE_RE.test(intent)
    || TEXTBOOK_ACTION_RE.test(intent)
    || TEXTBOOK_NOUN_ACTION_RE.test(intent)
    || TEXTBOOK_COMPARE_RE.test(intent);
  if (cleanup && isEligibleTextbook()) {
    return skills.find((s) => s.name === "textbook");
  }
  const reviewIntent = message.replace(REVIEW_NEGATED_RE, "");
  const wantsReview = REVIEW_VERB_RE.test(reviewIntent)
    || REVIEW_TARGET_RE.test(reviewIntent)
    || REVIEW_CHECK_RE.test(reviewIntent);
  if (wantsReview && !hasNotebookPath(message) && !paths.some(hasNotebookPath)) {
    return skills.find((s) => s.name === "review");
  }
}
