import { isLean, isMarkdown, isNotebook, isParquet, isPdf, isSource, isTabular, isTypeset, showsWebsite } from "../paths";
import type { IconName } from "../icons/icons";

interface Starter {
  icon: IconName;
  label: string;
  prompt: string;
}

const SUMMARISE: Starter = { icon: "align-left", label: "Summarise", prompt: "Summarise this." };
const QUIZ: Starter = { icon: "graduation-cap", label: "Quiz me", prompt: "Quiz me on this, one question at a time, and tell me how I did after each answer." };
const PROOFREAD: Starter = { icon: "spell-check", label: "Proofread", prompt: "Proofread this: fix spelling, grammar and typos only, leaving the wording and style as they are." };
const EXPLAIN_PAGE: Starter = { icon: "book-open", label: "Explain this page", prompt: "Explain the page I'm on." };

const CHECK_EXERCISE: Starter = {
  icon: "check",
  label: "Check this exercise",
  prompt: "Compare the cell at my caret with the matching exercise in the book beside it: does it solve what the exercise asks, and where does it go wrong?",
};
const FIND_MISTAKES: Starter = { icon: "bug", label: "Find mistakes", prompt: "Find mistakes in this notebook's code and maths." };

/** The starters for the file at `path` (none for the Terminal or no file);
 *  `pdfBeside`: a PDF shows in another pane, the book a notebook works through. */
export function startersFor(path: string | null, pdfBeside = false): Starter[] {
  if (!path) return [];
  if (isPdf(path)) return [SUMMARISE, EXPLAIN_PAGE, QUIZ];
  if (showsWebsite(path)) return [SUMMARISE, EXPLAIN_PAGE];
  if (isTypeset(path)) return [{ icon: "circle-alert", label: "Fix the errors", prompt: "Fix the errors in this file." }, PROOFREAD, SUMMARISE];
  if (isNotebook(path)) {
    if (pdfBeside) return [EXPLAIN_PAGE, CHECK_EXERCISE, FIND_MISTAKES];
    return [
      { icon: "book-open", label: "Explain", prompt: "Explain what this notebook does." },
      FIND_MISTAKES,
    ];
  }
  if (isMarkdown(path)) {
    return [PROOFREAD, SUMMARISE, QUIZ, { icon: "search", label: "Find related notes", prompt: "Find notes in my vault related to this one." }];
  }
  if (isTabular(path) || isParquet(path)) return [{ icon: "table", label: "Describe the data", prompt: "Describe this data: its columns, size and anything odd in it." }];
  if (isLean(path)) {
    return [
      { icon: "circle-alert", label: "Fix errors", prompt: "Fix the Lean errors in this file and verify with lean_check." },
      { icon: "check", label: "Complete sorrys", prompt: "Complete the unfinished proofs (sorry) in this file and verify with lean_check." },
      { icon: "book-open", label: "Explain proof", prompt: "Explain how the proof at my cursor works in plain mathematical English." },
      { icon: "sparkles", label: "Simplify proof", prompt: "Simplify or shorten the proof at my cursor while keeping it valid in Lean." },
    ];
  }
  if (isSource(path)) {
    return [
      { icon: "book-open", label: "Explain", prompt: "Explain what this code does." },
      { icon: "bug", label: "Find bugs", prompt: "Find bugs in this code." },
    ];
  }
  return [];
}
