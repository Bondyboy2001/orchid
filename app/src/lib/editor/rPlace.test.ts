import { describe, expect, test } from "vitest";
import { rFits, rPackages, rPlace } from "./rPlace";

describe("where only a few R names fit", () => {
  test.each([
    ["library(", "package"], ["suppressMessages(library(", "package"], ["requireNamespace(", "package"],
    ["mean(x, ", "argument"], ["mean(x,\n     ", "argument"], ["stats::sd(x, ", "argument"], ["sapply(f(a, b), ", "argument"], ["theme(", "argument"], ["x |> head(a, ", "argument"],
    ["mean(x, na.rm = ", "value"], ["mean(x, na.rm=", "value"], ["df |> ", "verb"], ["df %>%\n  ", "verb"],
    ["ggplot(df, aes(x, y)) + ", "layer"], ["ggplot(df) +\n  geom_point(aes(f(x)), size = 2) +\n  ", "layer"], ["p <- ggplot(df)\np + ", "layer"], ["p <- df |> ggplot(aes(x)) + ", "layer"],
  ])("%s", (code, kind) => expect(rPlace(code)?.kind ?? null).toBe(kind));

  test.each([
    "", "x <- ", "mean(", "mean(x,", "mean(x + ", "function(x, ", "if (", "c(a, ", "list(a = 1, ", "x + ", "x[1, ", "x == ", "# library(", "'library(", "r\"(library(", "mean(x == ",
    "switch(x, a = ", "x |>", "ggplot(df) +", "a <- 1 + ", "sum(x) + ",
  ])("nowhere special: %s", (code) => expect(rPlace(code)).toBeNull());
});

describe("what fits there", () => {
  const fits = (code: string, before = "", typed = false) => rFits(rPlace(code)!, before + code, typed)!.map((fit) => fit.label);

  test("arguments: those left, once the needed ones are given", () => {
    expect(fits("mean(x, ")).toEqual(["trim=", "na.rm="]);
    expect(fits("mean(x, trim = 0.1, ")).toEqual(["na.rm="]);
    expect(fits("cor(x, y, ")).toEqual(["use=", "method="]);
    expect(fits("lm(y ~ x, ")[0]).toBe("data=");
    expect(fits("x |> mean(trim = 0, ")).toEqual(["na.rm="]);
    expect(fits("theme(")).toContain("legend.position=");
    expect(fits("labs(")).toContain("x=");
    expect(rFits(rPlace("mean(x, ")!, "")![1]!.apply).toBe("na.rm = ");
  });

  test("arguments wait for a letter where another value may come first, or must", () => {
    for (const call of ["paste(a, ", "rep(0, ", "matrix(0, 3, ", "sapply(x, ", "filter(df, "]) expect(fits(call)).toEqual([]);
    expect(fits("paste(a, ", "", true)).toEqual(["sep=", "collapse=", "recycle0="]);
    expect(fits("paste(a, sep = \"\", ")).toEqual(["collapse=", "recycle0="]);
  });

  test("the note's own functions, over R's; none is said of one unknown", () => {
    const own = "area <- function(r, exact = TRUE, unit = c(\"cm\", \"in\"), f = g(1, 2)) {\n  r\n}\n";
    expect(fits("area(1, ", own)).toEqual(["exact=", "unit=", "f="]);
    expect(fits("area(1, exact = ", own)).toEqual(["FALSE", "TRUE"]);
    expect(fits("area(1, unit = ", own)).toEqual(["cm", "in"]);
    expect(fits("mean(1, ", "mean <- \\(x, how = 2) x\n")).toEqual(["how="]);
    expect(rFits(rPlace("mystery(1, ")!, "")).toBeNull();
  });

  test("values: a flag's other one first, a choice in quotes, data frames, functions", () => {
    expect(fits("mean(x, na.rm = ")).toEqual(["TRUE", "FALSE"]);
    expect(rFits(rPlace("cor(x, y, method = ")!, "")![0]).toEqual({ label: "pearson", type: "constant", displayLabel: "\"pearson\"", apply: "\"pearson\"" });
    expect(fits("glm(y ~ x, family = ")).toContain("binomial()");
    expect(fits("lm(y ~ x, data = ", "dogs <- read.csv(\"d.csv\")\nn <- 3\n").slice(0, 2)).toEqual(["dogs", "mtcars"]);
    expect(fits("sapply(x, FUN = ", "half <- function(x) x / 2\n")[0]).toBe("half");
    expect(fits("mean(x, trim = ")).toEqual([]);
  });

  test("packages, a pipe's verbs, a plot's layers: those the note uses most first", () => {
    expect(fits("library(", "library(car)\n")[0]).toBe("car");
    expect(fits("df |> ")).toEqual([]);
    expect(fits("df |> ", "library(dplyr)\ndf |> count(x)\n").slice(0, 2)).toEqual(["count", "filter"]);
    expect(fits("ggplot(df) + ")[0]).toBe("geom_point");
    expect([...rPackages("library(dplyr)\nrequire('car')\nstats::sd(x)\ndplyr::n()")]).toEqual([["dplyr", 2], ["car", 1], ["stats", 1]]);
  });
});
