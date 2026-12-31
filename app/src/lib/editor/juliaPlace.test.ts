import { describe, expect, test } from "vitest";
import { juliaFits, juliaModules, juliaPlace } from "./juliaPlace";

describe("where only a few Julia names fit", () => {
  test.each([
    ["x::", "type"], ["function f(a::", "type"], ["f(a)::", "type"], ["Vector{", "type"], ["Dict{String, ", "type"], ["x isa ", "type"],
    ["struct Dog <: ", "super"], ["f(x::T) where {T<:", "super"], ["abstract type Pet <: ", "super"], ["throw(", "throw"], ["@test_throws ", "throw"],
    ["@", "macro"], ["x = @", "macro"], ["using ", "module"], ["using Dates, ", "module"], ["using Statistics: ", "member"], ["import Base: show, ", "member"],
    ["sort(v; ", "keyword"], ["sort(v; rev=true, ", "keyword"], ["sort(f(a, b); ", "keyword"], ["P(", "keyword"], ["sort(v; rev=", "value"], ["sort(A', rev=", "value"],
  ])("%s", (code, kind) => expect(juliaPlace(code)?.kind ?? null).toBe(kind));

  test.each([
    "", "x = ", "f(a, ", "f(a,", "sort(v;", "a ? b : ", "x[1:", "function f(", "function f(a; ", "(", "[a, ", "x == ", "a; ", "Dates.@", "# x::", "\"x::", "#= using ", "f([a; ", "if a, ", "let x = ", "throw(e, ",
  ])("nowhere special: %s", (code) => expect(juliaPlace(code)).toBeNull());
});

describe("what fits there", () => {
  const fits = (code: string, before = "") => juliaFits(juliaPlace(code)!, before + code).map((fit) => fit.label);
  const pets = "abstract type Animal end\nstruct Dog <: Animal\n    name::String\nend\nstruct Lost <: Exception end\n";

  test("types: the note's own, those it annotates with most first; abstract ones to extend", () => {
    expect(fits("x::", pets).slice(0, 4)).toEqual(["String", "Dog", "Animal", "Int"]);
    expect(fits("struct Cat <: ", pets).slice(0, 2)).toEqual(["Animal", "Number"]);
    expect(fits("x::", "using Dates\n")[0]).toBe("Date");
    expect(fits("y::", "f(x::T, z::T) where {T} = x\n")[0]).toBe("T");
  });

  test("exceptions, the note's own first; macros; modules and what they hold", () => {
    expect(fits("throw(", pets).slice(0, 2)).toEqual(["Lost", "ArgumentError"]);
    expect(fits("@", "using Test\nmacro twice(e) end\n").slice(0, 3)).toEqual(["twice", "test", "testset"]);
    expect(fits("using Statistics, ")).not.toContain("Statistics");
    expect(fits("using Statistics: mean, ").slice(0, 2)).toEqual(["median", "std"]);
    expect(fits("using Unheard: ")).toEqual([]);
    expect([...juliaModules("using CSV, DataFrames\nusing CSV: read\n")]).toEqual([["CSV", 2], ["DataFrames", 1]]);
  });

  test("a call's keywords left: the note's function's, either way it's written, else Julia's own", () => {
    const code = "function area(w::Float64, h=g(1; a=2); unit=\"a, b\", exact::Bool=false)\nend\nhalf(x; up=true, by::Int)::Int = x\narea(1; other=1)\n";
    expect(fits("area(1.0; ", code)).toEqual(["unit=", "exact="]);
    expect(fits("area(1.0; unit=\"m\", ", code)).toEqual(["exact="]);
    expect(fits("half(1; ", code)).toEqual(["up=", "by="]);
    expect(fits("sort(v; rev=true, ")).toEqual(["by=", "lt=", "alg=", "order=", "dims="]);
    expect(fits("area(1.0; exact=", code)).toEqual(["true", "false"]);
    expect(fits("area(1.0; unit=", code)).toEqual([]);
    expect(fits("sort(v, rev=")).toEqual(["true", "false"]);
  });

  test("a `@kwdef` struct's fields, right in its brackets; nothing in another call's", () => {
    const code = "Base.@kwdef struct Pt\n    x::Int = 0\n    on::Bool\nend\n";
    expect(fits("Pt(", code)).toEqual(["x=", "on="]);
    expect(fits("Pt(x=1, ", code)).toEqual(["on="]);
    for (const call of ["println(", "sort("]) expect(fits(call, code)).toEqual([]);
  });
});
