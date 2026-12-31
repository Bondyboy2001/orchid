import { expect, test } from "vitest";
import { builtinSkillBody, requestedSkill, skillNames } from "./skills";

const skills = skillNames(["/skills/undo/SKILL.md", "/skills/review/SKILL.md", "/skills/summarize/SKILL.md"]);

test("skill names keep built-in commands reserved and include builtin descriptions", () => {
  expect(skills.map((s) => s.name)).toEqual(["review", "summarize"]);
  expect(skills[0].description).toMatch(/Read-only review/);
  expect(skills[1]).toEqual({ name: "summarize", path: "/skills/summarize/SKILL.md" });
  expect(requestedSkill("/review this", skills, [])?.name).toBe("review");
  expect(requestedSkill("/summarize this", skills, [])?.name).toBe("summarize");
  expect(builtinSkillBody("review")).toContain("strictly read-only");
});

test("review triggers on /review or explicit error-check requests, not explanations", () => {
  expect(requestedSkill("run /review on chapter 2.", skills, [])?.name).toBe("review");
  expect(requestedSkill("review this note for math, spelling and formatting errors", skills, ["Notes/Linear Algebra.md"])?.name).toBe("review");
  expect(requestedSkill("proofread this", skills, ["Notes/Linear Algebra.md"])?.name).toBe("review");
  expect(requestedSkill("check this file for typos and math mistakes", skills, ["Books/Book.md"])?.name).toBe("review");
  expect(requestedSkill("Review this note and explain why eq. 3 is wrong", skills, ["Notes/LA.md"])?.name).toBe("review");
  expect(requestedSkill("proofread this", skills, ["study.notebook"])).toBeUndefined();
  expect(requestedSkill("How do I review this note?", skills, ["Notes/Linear Algebra.md"])).toBeUndefined();
  expect(requestedSkill("Don't review this note for errors", skills, ["Notes/Linear Algebra.md"])).toBeUndefined();
});
