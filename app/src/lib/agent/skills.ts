import { hasNotebookPath } from "../paths";
import review from "./skills/review/SKILL.md?raw";

const builtinSkills: Record<string, string> = { review };
const FRONTMATTER_RE = /^---\r?\n([\s\S]*?)\r?\n---/;
const DESCRIPTION_RE = /^description:\s*(.+)$/m;
const SKILL_NAME_RE = /\/([a-z0-9][a-z0-9_-]*)\/SKILL\.md$/i;
const SLASH_CMD_RE = /(?:^|\s)\/([\w-]+)(?=[\s.,!?;:)\]]|$)/g;
const QUESTION_RE = /^\s*(?:(?:can|could|would)\s+you\s+)?(?:please\s+)?(?:how|why|explain)\b/i;
const REVIEW_NEGATED_RE = /\b(?:don['’]t|never|avoid|not|without)\s+(?:(?:please|ever|automatically|the|a|this)\s+)*(?:review(?:ing)?|proofread(?:ing)?|spell[\s-]?check(?:ing)?|check(?:ing)?)\b/gi;
const REVIEW_VERB_RE = /\b(?:proofread|spell[\s-]?check)\b/i;
const REVIEW_TARGET_RE = /\breview\b.*\b(?:file|note|doc(?:ument)?|chapter|section|textbook|book|errors?|typos?|math|spelling|formatting)\b/i;
const REVIEW_CHECK_RE = /\bcheck\b.*\b(?:errors?|typos?|mistakes?|math|spelling|formatting)\b/i;

/** A built-in skill's prompt body. */
export function builtinSkillBody(name: string): string | undefined {
  return builtinSkills[name];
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
  for (const match of message.matchAll(SLASH_CMD_RE)) {
    const hit = skills.find((s) => s.name === match[1].toLowerCase());
    if (hit) return hit;
  }
  if (QUESTION_RE.test(message)) return;
  const reviewIntent = message.replace(REVIEW_NEGATED_RE, "");
  const wantsReview = REVIEW_VERB_RE.test(reviewIntent)
    || REVIEW_TARGET_RE.test(reviewIntent)
    || REVIEW_CHECK_RE.test(reviewIntent);
  if (wantsReview && !hasNotebookPath(message) && !paths.some(hasNotebookPath)) {
    return skills.find((s) => s.name === "review");
  }
}
