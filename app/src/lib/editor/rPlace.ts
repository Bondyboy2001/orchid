// Where in R only a few names fit (in `library(`, among a call's arguments,
// after its `method =`, a ggplot's `+`…): there the list opens before a letter
// is typed. What fits is read from the code: what R's functions take
// (rArguments.ts), the note's own functions and data frames, and the
// packages it loads.
import { closing, codeBefore, counted, type Fit, mostUsed, openBracket, spaces } from "./placeText";
import { R_ARGUMENTS } from "./rArguments";
import { splitTop } from "./signatureLine";

export interface RPlace {
  kind: "package" | "argument" | "value" | "verb" | "layer";
  /** The function an `argument` or `value` is for. */
  of: string;
  /** The argument a `value` is for. */
  argument: string;
  /** The arguments already given by name. */
  given: readonly string[];
  /** How many are given by their place, a pipe's own among them. */
  placed: number;
}

const STRING_OR_COMMENT = /#.*|\b[rR](["'])(-*)\([^]*?(?:\)\2\1|$)|"(?:\\[^]|[^"\\])*(?:"|$)|'(?:\\[^]|[^'\\])*(?:'|$)|`[^`\n]*`?/g;
const blanked = (code: string) => code.replace(STRING_OR_COMMENT, spaces);
/** What can come just before such a place. */
const MAY_LEAD = /(?:[(,=+]|\|>|%>%)\s*$/;
const PIPED = /(?:\|>|%>%)\s*$/;
const CALLEE = /(?:^|[^\w.])((?:[\w.]+:::?)?[A-Za-z.][\w.]*)\s*$/;
/** Brackets after these take no arguments by name, or any. */
const NOT_CALLED = new Set("if for while function return switch c list".split(" "));
const LOADS = new Set("library require requireNamespace loadNamespace".split(" "));
/** These take nothing but arguments by name: listed right after their `(`. */
const ALL_NAMED = new Set("theme labs guides par element_text element_line element_rect".split(" "));

/** Whether the `+` that `code` ends in adds to a plot. */
function addsToPlot(code: string): boolean {
  let flat = code;
  for (let was = ""; was !== flat; ) {
    was = flat;
    flat = flat.replace(/\((?:[^()]|\(\))+\)/g, "()");
  }
  const first = /(?:^|[^\w.+\s])\s*([\w.:]+)(\(\))?(?:\s*\+\s*[\w.:]+(?:\(\))?)*\s*\+\s*$/.exec(flat);
  if (!first) return false;
  const start = first[1]!;
  return first[2] ? /^(?:ggplot2::)?(?:ggplot|qplot|autoplot)$/.test(start) : new RegExp(`(?:^|[^\\w.])${start.replaceAll(".", "\\.")}\\s*(?:<-|=)\\s*(?:ggplot2::)?ggplot\\(`).test(code);
}

/** The place a word starting at the end of `before` is in; null where
 *  anything may go. */
export function rPlace(before: string): RPlace | null {
  const code = codeBefore(before, MAY_LEAD, blanked);
  if (code === null) return null;
  const place = (kind: RPlace["kind"], more: Partial<RPlace> = {}): RPlace => ({ kind, of: "", argument: "", given: [], placed: 0, ...more });
  if (PIPED.test(code)) return /\s$/.test(code) ? place("verb") : null;
  if (/\+\s*$/.test(code)) return /\s$/.test(code) && addsToPlot(code) ? place("layer") : null;

  const open = openBracket(code);
  if (code[open] !== "(") return null;
  const head = code.slice(0, open);
  const of = CALLEE.exec(head.slice(-200))?.[1]?.replace(/^.*:/, "");
  if (!of || NOT_CALLED.has(of)) return null;
  const inside = code.slice(open + 1);
  const parts = splitTop(inside);
  const last = parts.pop()!;
  if (LOADS.has(of) && !inside.trim()) return place("package");
  const argument = /^\s*([\w.]+)\s*=\s*$/.exec(last)?.[1];
  if (argument) return place("value", { of, argument });
  if (last.trim()) return null;
  // Straight after a comma nothing opens: Enter there is for a new line.
  if (parts.length ? !/,\s+$/.test(inside) : !ALL_NAMED.has(of)) return null;
  const given = parts.map((part) => /^\s*([\w.]+)\s*=(?!=)/.exec(part)?.[1] ?? "").filter(Boolean);
  const piped = PIPED.test(head.replace(/[\w.:]+\s*$/, ""));
  return place("argument", { of, given, placed: parts.length - given.length + Number(piped) });
}

interface Parameter {
  name: string;
  /** Whether a call may leave it out. */
  optional: boolean;
  /** What it may be, as written: a flag's, likeliest first, or one of some strings'. */
  values: readonly string[];
}

const TRUE_FIRST = ["TRUE", "FALSE"];
const FALSE_FIRST = ["FALSE", "TRUE"];
const quoted = (text: string) => JSON.stringify(text);

let listed: Map<string, string> | null = null;

/** What one of R's own functions takes; null if it isn't listed. */
function known(name: string): Parameter[] | null {
  listed ??= new Map(R_ARGUMENTS.trim().split("\n").map((line) => [line.slice(0, line.indexOf(" ")), line.slice(line.indexOf(" ") + 1)]));
  const line = listed.get(name);
  if (!line) return null;
  return line.split(" ").map((part) => {
    const [name, value] = part.split(":") as [string, string?];
    // One is named to change it: the other value comes first.
    const values = !value ? [] : value === "T" ? FALSE_FIRST : value === "F" ? TRUE_FIRST : value.split("/").map((v) => (v.endsWith("()") ? v : quoted(v.replaceAll("_", " "))));
    return { name, optional: value !== undefined, values };
  });
}

/** What the note's own `name` takes, from `code` (`source`, blanked). */
function written(name: string, code: string, source: string): Parameter[] | null {
  const defined = new RegExp(`(?:^|[^\\w.])${name.replaceAll(".", "\\.")}\\s*(?:<-|=)\\s*(?:function\\s*|\\\\)\\(`, "g");
  let from = -1;
  for (const m of code.matchAll(defined)) from = m.index + m[0].length;
  if (from < 0) return null;
  const out: Parameter[] = [];
  const end = closing(code, from);
  let at = from;
  for (const part of splitTop(code.slice(from, end < 0 ? code.length : end))) {
    const m = /^\s*([\w.]+)\s*(=?)/.exec(part);
    if (m) out.push({ name: m[1]!, optional: !!m[2], values: m[2] ? valuesOf(source.slice(at + m[0].length, at + part.length).trim()) : [] });
    at += part.length + 1;
  }
  return out;
}

/** What an argument written with `text` for its default may be. */
function valuesOf(text: string): readonly string[] {
  if (/^(?:TRUE|T)$/.test(text)) return FALSE_FIRST;
  if (/^(?:FALSE|F)$/.test(text)) return TRUE_FIRST;
  const choices = /^c\(([^()]*)\)$/.exec(text)?.[1]!.split(",").map((part) => /^\s*(["'])([^"'\\]*)\1\s*$/.exec(part)?.[2]);
  return choices && choices.length > 1 && choices.every((choice) => choice !== undefined) ? choices.map(quoted) : [];
}

const words = (text: string) => text.split(" ");
const PACKAGES = words(
  "tidyverse dplyr ggplot2 tidyr readr stringr purrr tibble lubridate forcats data.table readxl janitor broom scales patchwork cowplot ggrepel knitr rmarkdown shiny jsonlite httr2 rvest DBI "
  + "caret tidymodels randomForest xgboost glmnet lme4 nlme mgcv survival MASS car boot forecast zoo xts sf leaflet plotly gt palmerpenguins gapminder nycflights13 testthat devtools here glue parallel stats4 splines grid",
);
const VERBS = words(
  "filter mutate select group_by summarise arrange count left_join pivot_longer pivot_wider ungroup rename distinct slice_max slice_min slice_head slice_sample pull drop_na relocate transmute inner_join full_join anti_join "
  + "bind_rows separate unite unnest nest replace_na fill rowwise tally head ggplot",
);
const VERBS_FROM = /^(?:tidyverse|dplyr|tidyr)$/;
const LAYERS = words(
  "geom_point geom_line geom_bar geom_col geom_histogram geom_boxplot geom_smooth geom_density geom_text geom_tile geom_violin geom_jitter geom_area geom_errorbar geom_ribbon geom_hline geom_vline geom_abline geom_segment geom_label "
  + "labs theme_minimal theme_bw theme_classic theme facet_wrap facet_grid scale_x_continuous scale_y_continuous scale_x_log10 scale_y_log10 scale_colour_manual scale_fill_manual scale_colour_brewer scale_fill_brewer scale_colour_viridis_d scale_fill_viridis_d "
  + "coord_flip coord_cartesian coord_polar stat_summary stat_function annotate guides ggtitle xlab ylab xlim ylim",
);
const DATASETS = words("mtcars iris airquality ToothGrowth ChickWeight PlantGrowth faithful cars women");
const FUNCTIONS = words("mean sum length median max min sd var range unique nchar class toupper paste");
/** What some arguments may be whatever the function. */
const VALUES: Record<string, readonly string[]> = {
  "na.rm": TRUE_FIRST, stringsAsFactors: TRUE_FIRST, "legend.position": words("none left right bottom top").map(quoted),
};
/** The same of one function's. */
const VALUES_OF: Record<string, readonly string[]> = { "geom_smooth method": words("lm loess gam glm").map(quoted) };

/** The packages `code` loads, as often as it does. */
export const rPackages = (code: string) => counted(Array.from(code.matchAll(/(?:^|[^\w.])(?:library|require)\(\s*["']?([\w.]+)|([\w.]+):::?(?=\w)/g), (m) => m[1] ?? m[2]!));

/** What makes a data frame. */
const FRAME = /(?:^|[^\w.])([\w.]+)\s*(?:<-|=)\s*(?:[\w.]+::)?(?:data\.frame|as\.data\.frame|tibble|tribble|as_tibble|read[._]\w+|fread|data\.table|merge|subset|[\w.]+\s*(?:\|>|%>%))/g;
const DEFINED = /(?:^|[^\w.])([\w.]+)\s*(?:<-|=)\s*(?:function\b|\\\()/g;

/** What `place`'s argument may be, as written. */
function valuesAt(place: RPlace, code: string, source: string): readonly string[] {
  const { of, argument } = place;
  const latest = (pattern: RegExp) => Array.from(code.matchAll(pattern), (m) => m[1]!).reverse();
  if (/^(?:new)?data$/.test(argument)) return [...latest(FRAME), ...DATASETS];
  if (/^(?:FUN|\.f|\.fn|\.fns)$/.test(argument)) return [...latest(DEFINED), ...FUNCTIONS];
  const values = (written(of, code, source) ?? known(of))?.find((p) => p.name === argument)?.values;
  return values?.length ? values : (VALUES_OF[`${of} ${argument}`] ?? VALUES[argument] ?? []);
}

/** The arguments left to `place`'s call, of all its function `takes`; with
 *  nothing `typed`, none while it needs others first. */
function argumentsLeft(place: RPlace, takes: readonly Parameter[], typed: boolean): string[] {
  const left = takes.filter((p) => !place.given.includes(p.name));
  const dots = left.findIndex((p) => p.name === "...");
  left.splice(0, Math.min(place.placed, dots < 0 ? left.length : dots));
  const next = left[0];
  if (!typed && !place.given.length && !ALL_NAMED.has(place.of) && !next?.optional) return [];
  return left.map((p) => p.name).filter((name) => name !== "...");
}

/** An argument by name, `na.rm = `. */
export const rArgument = (name: string): Fit => ({ label: `${name}=`, type: "property", apply: `${name} = ` });

/** What fits `place`, likeliest first; `source` is the note's code. Null for
 *  a function neither R's listed nor the note's: its kernel may know. */
export function rFits(place: RPlace, source: string, typed = false): Fit[] | null {
  const named = (names: readonly string[], uses: ReadonlyMap<string, number>, type: Fit["type"]) => [...new Set(mostUsed(names, uses))].map((label): Fit => ({ label, type }));
  if (place.kind === "package") {
    const uses = rPackages(source);
    return named([...uses.keys(), ...PACKAGES], uses, "namespace");
  }
  const code = blanked(source);
  const called = () => counted(code.match(/[\w.]+(?=\()/g) ?? []);
  switch (place.kind) {
    case "verb":
      if (![...rPackages(source).keys()].some((name) => VERBS_FROM.test(name))) return [];
      return named(VERBS, called(), "function");
    case "layer":
      return named(LAYERS, called(), "function");
    case "argument": {
      const takes = written(place.of, code, source) ?? known(place.of);
      return takes && argumentsLeft(place, takes, typed).map(rArgument);
    }
    case "value":
      return valuesAt(place, code, source).map((value) => {
        const text = value.startsWith('"') ? (JSON.parse(value) as string) : value;
        return text === value ? { label: value, type: "constant" } : { label: text, type: "constant", displayLabel: value, apply: value };
      });
  }
}
