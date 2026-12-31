import type * as lsp from "vscode-languageserver-protocol";
import { describe, expect, test } from "vitest";
import { derives, fitting, rustPlace } from "./rustPlace";

const at = (code: string) => {
  const [before = "", after] = code.split("¦");
  return rustPlace(before, after)?.kind ?? null;
};

describe("where only a few Rust names fit", () => {
  test.each([
    ["#[derive(¦)]", "derive"], ["#[derive(Debug, ¦)]", "derive"], ["#[derive(Debug,¦)]", "derive"], ["#[¦]", "attribute"], ["#![¦]", "attribute"],
    ["#[allow(¦)]", "lint"], ["#[repr(¦)]", "option"], ["#[cfg(¦)]", "option"],
    ["let p = Point { ¦ }", "field"], ["let p = Point { x: 1, ¦ }", "field"], ["Point {\n    x: f(1, 2),\n    ¦", "field"],
    ["match shape {\n    ¦\n}", "arm"], ["match shape {\n    Shape::A => 1,\n    ¦", "arm"], ["match a.cmp(&b) {\n A => {}\n ¦", "arm"],
    ["use std::{¦}", "use"], ["use std::{fmt, ¦}", "use"], ["use ¦", "use"],
    ["let a: ¦", "type"], ["fn f(a: ¦)", "type"], ["fn f(a: i32, b: ¦)", "type"], ["fn f() -> ¦", "type"], ["let v: Vec<¦>", "type"], ["struct P {\n    pub x: ¦", "type"],
    ["impl ¦", "trait"], ["fn f<T: ¦>", "trait"], ["Box<dyn ¦>", "trait"], ["impl Display for ¦", "own"],
    ["area(¦)", "value"], ["v.push(¦)", "value"], ["area(1, ¦)", "value"], ["Point { x: ¦ }", "value"],
  ])("%s", (code, kind) => expect(at(code)).toBe(kind));

  test.each([
    "¦", "let ¦", "let a = ¦", "x + ¦", "{¦", "Point {¦}", "match x {¦}", "if a {\n    ¦\n}", "struct P {\n    ¦\n}", "enum E {\n    ¦\n}", "impl P {\n    ¦\n}",
    "fn f(¦)", "fn f() -> P {\n    ¦\n}", "for x in ¦", "a < ¦", "println!(¦)", "if (¦)", "f(a,¦)", "// #[derive(¦", "\"#[derive(¦", "let t = (¦)", "a;\n¦", "#[derive(Debug)]\n¦",
  ])("nowhere special: %s", (code) => expect(at(code)).toBeNull());

  test("strings, comments and characters don't count as brackets", () => {
    expect(at("match x {\n    \"(\" => 1, // (\n    ¦")).toBe("arm");
    expect(at("match x {\n    '(' => 1,\n    ¦")).toBe("arm");
  });
});

test("a match's arms already written whole aren't offered again", () => {
  const given = (arms: string) => rustPlace(`match e {\n    ${arms}\n    `)!.given;
  expect(given("E::A => 1,\n    E::B(x, _) | E::C => { f() }")).toEqual(["E::A", "E::B", "E::C"]);
  expect(given("E::P { x, .. } => 1,")).toEqual(["E::P"]);
  expect(given("E::B(1) => 1,\n    E::P { x: 2 } => 3,\n    E::A if ok => 1,")).toEqual([]);
  expect(given("E::A => match o { None => 1, Some(n) => n },")).toEqual(["E::A"]);
});

test("a derive offers what isn't derived yet, with what it needs", () => {
  const { given } = rustPlace("#[derive(Debug, ", "Clone)]")!;
  // The word at the caret is the one being typed over.
  expect(given).toEqual(["Debug"]);
  expect(rustPlace("#[derive(", ", Hash)]")!.given).toEqual(["Hash"]);
  const can = derives(["Debug", "PartialEq"], ["Serialize"]);
  expect([...can.keys()]).toEqual(["Clone", "Copy", "Eq", "Hash", "Default", "PartialOrd", "Ord", "Serialize"]);
  expect([can.get("Copy"), can.get("Eq"), can.get("Ord")]).toEqual(["Clone, Copy", "Eq", "Eq, PartialOrd, Ord"]);
});

describe("of rust-analyzer's answers", () => {
  const item = (label: string, kind: number, sortText = "7ffffff6") => ({ label, kind, sortText }) as lsp.CompletionItem;
  const fits = (code: string, items: lsp.CompletionItem[]) => {
    const { fits, only } = fitting(rustPlace(code)!, items, code);
    return { names: [...fits].map((i) => i.label), only };
  };

  test("a match's arms are its patterns", () => {
    const items = [item("Shape::Sq", 6, "7fffffd1"), item("ref", 14), item("None", 6), item("Vec", 22)];
    expect(fits("match s { ", items)).toEqual({ names: ["Shape::Sq"], only: true });
    expect(fits("match 5 { ", items.slice(1))).toEqual({ names: [], only: false });
  });

  test("an argument is a value of its type, the rest waiting for a letter", () => {
    const items = [item("count", 6, "7fffffd1"), item("i32", 22, "7fffffd3"), item("None", 20, "7fffffe7"), item("name", 6, "7ffffff4")];
    expect(fits("f(", items)).toEqual({ names: ["count"], only: false });
  });

  test("`impl … for` takes the types written here, common lints lead", () => {
    expect(fits("struct A;\nimpl T for ", [item("A", 22), item("String", 22), item("T", 8)]).names).toEqual(["A"]);
    const { list } = fitting(rustPlace("#[allow(")!, [item("absolute_paths", 3), item("dead_code", 3)], "");
    expect(list.map((i) => i.label)).toEqual(["dead_code", "absolute_paths"]);
  });
});
