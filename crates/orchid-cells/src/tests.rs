use crate::{Symbols, analyze};

fn check(language: &str, code: &str, defines: &[&str], uses: &[&str]) {
    let got = analyze(language, code).expect("language is analysed");
    let want = |v: &[&str]| v.iter().map(|s| s.to_string()).collect::<Vec<_>>();
    assert_eq!(got.defines, want(defines), "defines of {language}:\n{code}");
    assert_eq!(got.uses, want(uses), "uses of {language}:\n{code}");
}

fn imports(language: &str, code: &str) -> bool {
    analyze(language, code)
        .expect("language is analysed")
        .imports
}

#[test]
fn unknown_languages_are_not_analysed() {
    assert_eq!(analyze("cobol", "x = 1"), None);
}

#[test]
fn empty_cells_define_and_use_nothing() {
    for language in ["python", "julia", "r", "rust", "typescript"] {
        assert_eq!(analyze(language, "").unwrap(), Symbols::default());
    }
}

// Python

#[test]
fn python_assignments_define_and_reads_use() {
    check("python", "x = y + 1", &["x"], &["y"]);
    check(
        "python",
        "x, (y, z) = a, (b, c)",
        &["x", "y", "z"],
        &["a", "b", "c"],
    );
    check("python", "w: int = 4", &["w"], &["int"]);
    check("python", "if (n := f()): pass", &["n"], &["f"]);
}

#[test]
fn python_a_cell_using_its_own_definition_does_not_use_it() {
    check("python", "x = 1\ny = x + 1", &["x", "y"], &[]);
}

#[test]
fn python_read_before_write_keeps_external_use() {
    check("python", "x = x + 1", &["x"], &["x"]);
    check("python", "x += 1", &["x"], &["x"]);
    check("python", "df = df.dropna()", &["df"], &["df"]);
}

#[test]
fn python_forward_reference_in_function_does_not_use_later_definition() {
    check("python", "def f(): return g()\ng = 1", &["f", "g"], &[]);
    check("python", "def f(): return g()", &["f"], &["g"]);
}

#[test]
fn python_attributes_and_keyword_names_are_not_uses() {
    check(
        "python",
        "obj.field = np.array(x, dtype=t)",
        &[],
        &["np", "obj", "t", "x"],
    );
    check("python", "a[0] = b", &[], &["a", "b"]);
}

#[test]
fn python_functions_keep_parameters_and_locals() {
    check(
        "python",
        "def f(a, b=dflt, *args, k: T = 1, **kw):\n    c = a + g\n    return [i * c for i in range(b)]",
        &["f"],
        &["T", "dflt", "g", "range"],
    );
    check("python", "lam = lambda q: q + h", &["lam"], &["h"]);
    check(
        "python",
        "class C(Base):\n    attr = 1\n    def m(self): return attr2",
        &["C"],
        &["Base", "attr2"],
    );
}

#[test]
fn python_loop_and_comprehension_variables_are_local() {
    check(
        "python",
        "for i in range(3):\n    total = total + i",
        &["total"],
        &["range", "total"],
    );
    check(
        "python",
        "sq = {k: v * 2 for k, v in d.items() if v}",
        &["sq"],
        &["d"],
    );
    check(
        "python",
        "try:\n    f()\nexcept ValueError as err:\n    print(err)",
        &[],
        &["ValueError", "f", "print"],
    );
    check(
        "python",
        "with open(p) as fh:\n    data = fh.read()",
        &["data", "fh"],
        &["open", "p"],
    );
}

#[test]
fn python_imports_define_their_names() {
    check(
        "python",
        "import numpy as np, os.path\nfrom math import sqrt as s, pi",
        &["np", "os", "pi", "s"],
        &[],
    );
    assert!(imports("python", "import numpy"));
    assert!(imports("python", "from a import *"));
    assert!(!imports("python", "x = 1"));
}

#[test]
fn python_f_strings_read_their_fields() {
    check("python", "s = f\"{x} and {y + 1}\"", &["s"], &["x", "y"]);
}

// Julia

#[test]
fn julia_assignments_define_and_reads_use() {
    check("julia", "x, y = a, b", &["x", "y"], &["a", "b"]);
    check("julia", "const K = 3", &["K"], &[]);
    check("julia", "z::Int = 4", &["z"], &["Int"]);
    check("julia", "x = 1\ny = x + 1", &["x", "y"], &[]);
    check("julia", "x += 1", &["x"], &["x"]);
    check("julia", "v .= 0", &[], &["v"]);
}

#[test]
fn julia_markdown_reads_what_it_interpolates() {
    check(
        "julia",
        "md\"The slider is at $n and $(m + 1), not \\$k; $(f(x)) é $ñ\"",
        &[],
        &["f", "m", "n", "x", "ñ"],
    );
    check(
        "julia",
        "md\"\"\"\n# Title\n$(total)\n\"\"\"",
        &[],
        &["total"],
    );
    check("julia", "f(a) = md\"$a $b\"", &["f"], &["b"]);
    check("julia", "r\"$x\"", &[], &[]);
}

#[test]
fn julia_fields_and_keyword_names_are_not_uses() {
    check(
        "julia",
        "obj.field = sum(x; dims=d)",
        &[],
        &["d", "obj", "sum", "x"],
    );
    check("julia", "a[i] = b", &[], &["a", "b", "i"]);
}

#[test]
fn julia_functions_keep_arguments_and_locals() {
    check("julia", "f(a, b=2; k=1) = a + b + k + g", &["f"], &["g"]);
    check(
        "julia",
        "function h(p::T, q...) where T\n    c = p .+ q\n    for i in 1:3\n        c += i\n    end\n    return [j * c for j in 1:p]\nend",
        &["h"],
        &[],
    );
    check("julia", "f2(x)::Int = x", &["f2"], &["Int"]);
    check(
        "julia",
        "Base.show(io::IO, p::P) = print(io, p.a)",
        &[],
        &["Base", "IO", "P", "print"],
    );
    check("julia", "lam = q -> q + w", &["lam"], &["w"]);
    check("julia", "g = (a, b) -> a + b", &["g"], &[]);
    check(
        "julia",
        "map(xs) do v\n    v + o\nend",
        &[],
        &["map", "o", "xs"],
    );
}

#[test]
fn julia_let_loops_and_catch_are_local() {
    check("julia", "let t = 1\n    t + u\nend", &[], &["u"]);
    check(
        "julia",
        "for i in 1:n\n    println(i)\nend",
        &[],
        &["n", "println"],
    );
    check(
        "julia",
        "try\n    risky()\ncatch err\n    println(err)\nend",
        &[],
        &["println", "risky"],
    );
    check(
        "julia",
        "sq = [x^2 for x in xs if x > lim]",
        &["sq"],
        &["lim", "xs"],
    );
}

#[test]
fn julia_types_define_their_names_not_their_fields() {
    check("julia", "struct S\n    field::Int\nend", &["S"], &["Int"]);
    check(
        "julia",
        "struct P{T} <: Abs\n    a::T\nend",
        &["P"],
        &["Abs"],
    );
    check("julia", "abstract type A end", &["A"], &[]);
    check("julia", "mutable struct Q end", &["Q"], &[]);
    check("julia", "module M end", &["M"], &[]);
}

#[test]
fn julia_macros_and_bind() {
    check(
        "julia",
        "@bind n Slider(1:10)",
        &["n"],
        &["@bind", "Slider"],
    );
    check("julia", "macro m(e) e end", &["@m"], &[]);
    check("julia", "@time f(x)", &[], &["@time", "f", "x"]);
}

#[test]
fn julia_imports_define_their_names() {
    check(
        "julia",
        "using Plots, Statistics",
        &["Plots", "Statistics"],
        &[],
    );
    check(
        "julia",
        "import LinearAlgebra: norm as nm, dot",
        &["dot", "nm"],
        &[],
    );
    assert!(imports("julia", "using Plots"));
}

#[test]
fn julia_symbols_and_strings() {
    check("julia", "k = :sym", &["k"], &[]);
    check("julia", "s = \"val $x and $(y+1)\"", &["s"], &["x", "y"]);
}

// R

#[test]
fn r_assignments_define_and_reads_use() {
    check("r", "x <- y + 1", &["x"], &["y"]);
    check("r", "x = 2", &["x"], &[]);
    check("r", "3 -> z", &["z"], &[]);
    check("r", "h <<- 5", &["h"], &[]);
    check("r", "x <- 1\ny <- x", &["x", "y"], &[]);
}

#[test]
fn r_functions_keep_parameters_and_locals() {
    check(
        "r",
        "f <- function(a, b = 2, ...) {\n  c <- a + g\n  sapply(1:b, function(i) i * c)\n}",
        &["f"],
        &["g", "sapply"],
    );
}

#[test]
fn r_fields_names_and_formulas_are_not_uses() {
    check(
        "r",
        "df$col <- mean(x, na.rm = TRUE)",
        &[],
        &["df", "mean", "x"],
    );
    check("r", "fit <- lm(y ~ x, data = d)", &["fit"], &["d", "lm"]);
    check("r", "v <- stats::median(w)", &["v"], &["w"]);
    check("r", "for (i in 1:n) print(i)", &[], &["n", "print"]);
}

#[test]
fn r_library_loads_packages() {
    check("r", "library(ggplot2)", &[], &[]);
    assert!(imports("r", "library(ggplot2)"));
}

// Rust

#[test]
fn rust_lets_and_items_define() {
    check("rust", "let x = 1;", &["x"], &[]);
    check(
        "rust",
        "let (a, mut b): (i32, i32) = (2, c);",
        &["a", "b"],
        &["c"],
    );
    check(
        "rust",
        "let v: Vec<Foo> = Vec::new();",
        &["v"],
        &["Foo", "Vec"],
    );
    check("rust", "const K: u32 = N;", &["K"], &["N"]);
    check("rust", "struct S { field: Bar }", &["S"], &["Bar"]);
    check("rust", "enum E { A, B(Inner) }", &["E"], &["Inner"]);
    check("rust", "x", &[], &["x"]);
}

#[test]
fn rust_functions_closures_and_blocks_are_scopes() {
    check(
        "rust",
        "fn f(p: i32, q: &Bar) -> i32 { let c = p + g; c }",
        &["f"],
        &["Bar", "g"],
    );
    check(
        "rust",
        "fn id<T: Clone>(t: T) -> T { t }",
        &["id"],
        &["Clone"],
    );
    check("rust", "let clo = |z| z + w;", &["clo"], &["w"]);
    check(
        "rust",
        "for i in 0..n { println!(\"{}\", i + y); }",
        &[],
        &["n", "println", "y"],
    );
    check("rust", "{ let t = 1; t + u }", &[], &["u"]);
    check(
        "rust",
        "if let Some(v) = opt { v } else { 0 }",
        &[],
        &["Some", "opt"],
    );
    check(
        "rust",
        "match m { Some(k) => k, None => d }",
        &[],
        &["None", "Some", "d", "m"],
    );
}

#[test]
fn rust_macros_read_values_not_argument_names_or_path_tails() {
    check(
        "rust",
        r#"println!("{a} {}", b, a = c);"#,
        &[],
        &["b", "c", "println"],
    );
    check(
        "rust",
        r#"assert_eq!(format!("{}", x == y, a = 1), "1");"#,
        &[],
        &["assert_eq", "format", "x", "y"],
    );
    check(
        "rust",
        "assert_eq!(pkg::run(), v.len());",
        &[],
        &["assert_eq", "pkg", "v"],
    );
    check("rust", r#"println!("{a}");"#, &[], &["a", "println"]);
}

#[test]
fn rust_fields_and_paths() {
    check("rust", "s.field = HashMap::new();", &[], &["HashMap", "s"]);
    check(
        "rust",
        "impl S { fn m(&self) -> i32 { self.field } }",
        &[],
        &["S"],
    );
}

#[test]
fn rust_uses_define_their_names() {
    check(
        "rust",
        "use std::collections::{HashMap, HashSet as HS};",
        &["HS", "HashMap"],
        &[],
    );
    check("rust", "use rand::Rng;", &["Rng"], &[]);
    assert!(imports("rust", "use rand::Rng;"));
}

// TypeScript and JavaScript

#[test]
fn typescript_declarations_define() {
    check(
        "typescript",
        "const x = 1, { p, q: r } = obj;",
        &["p", "r", "x"],
        &["obj"],
    );
    check(
        "typescript",
        "let [u, ...rest] = arr;",
        &["rest", "u"],
        &["arr"],
    );
    check("typescript", "var t: Foo = 2;", &["t"], &["Foo"]);
    check("typescript", "type T = { a: number };", &["T"], &[]);
    check("typescript", "interface I { b: B }", &["I"], &["B"]);
    check("javascript", "const x = 1; x + y", &["x"], &["y"]);
}

#[test]
fn typescript_functions_and_blocks_are_scopes() {
    check(
        "typescript",
        "function f(k: number, j = dflt) { const c2 = k + g; return c2; }",
        &["f"],
        &["dflt", "g"],
    );
    check(
        "typescript",
        "class C extends Base { m() { return this.v; } }",
        &["C"],
        &["Base"],
    );
    check("typescript", "const lam = (z) => z + w;", &["lam"], &["w"]);
    check(
        "typescript",
        "const sq = xs.map(x => x * x);",
        &["sq"],
        &["xs"],
    );
    check(
        "typescript",
        "for (const i of xs) console.log(i);",
        &[],
        &["console", "xs"],
    );
    check(
        "typescript",
        "try { f() } catch (e) { log(e) }",
        &[],
        &["f", "log"],
    );
}

#[test]
fn typescript_properties_and_shorthands() {
    check(
        "typescript",
        "o.field = Math.max(x, y);",
        &[],
        &["Math", "o", "x", "y"],
    );
    check(
        "typescript",
        "const o2 = { a: b, c };",
        &["o2"],
        &["b", "c"],
    );
}

#[test]
fn typescript_imports_define_their_names() {
    check(
        "typescript",
        "import { a as b, c } from \"m\";\nimport * as ns from \"n\";\nimport def from \"d\";",
        &["b", "c", "def", "ns"],
        &[],
    );
    assert!(imports("typescript", "import x from \"y\";"));
}

#[test]
fn julia_include_loads_what_a_file_defines() {
    assert!(imports("julia", "include(\"helpers.jl\")"));
    assert!(!imports("julia", "includes(\"helpers.jl\")"));
    check("julia", "include(path)", &[], &["include", "path"]);
}

#[test]
fn format_macro_captures_and_string_interpolations_are_tracked() {
    // Only format macros capture `{ident}` from string literals; plain strings do not.
    check(
        "rust",
        "println!(\"{x:?} {y}\"); let s = \"{not_var}\";",
        &["s"],
        &["println", "x", "y"],
    );
    // Julia md"""...""" interpolation handles parentheses inside nested strings.
    check(
        "julia",
        "md\"\"\"value = $(f(\")\")) + $x\"\"\"",
        &[],
        &["f", "x"],
    );
    // R `:=` inside a call is not a top-level definition; `source(path)` reads `path`.
    check(
        "r",
        "mutate(df, col := val)\nsource(script_path)",
        &[],
        &["df", "mutate", "script_path", "val"],
    );
    // TypeScript class field types and enum initializers are tracked.
    check(
        "typescript",
        "class C { x: Foo = 1; }\nenum E { A = BAR }",
        &["C", "E"],
        &["BAR", "Foo"],
    );
    // Top-level Julia `local` does not leak into defines.
    check("julia", "local tmp = 1", &[], &[]);
}

#[test]
fn open_imports_builtins_and_python_imported_modules() {
    let py_star = analyze("python", "from math import *\nx = 1").unwrap();
    assert!(py_star.imports);
    assert!(py_star.open_import);
    assert_eq!(py_star.imported_modules, vec!["math"]);

    let py_named = analyze("python", "import os.path as op\nfrom pkg.sub import foo").unwrap();
    assert!(py_named.imports);
    assert!(!py_named.open_import);
    assert_eq!(py_named.imported_modules, vec!["os", "path", "pkg", "sub"]);

    let py_str = analyze("python", "s = \"\"\"\nimport fake_mod\n\"\"\"\nprint(s)").unwrap();
    assert!(!py_str.imports);
    assert!(!py_str.open_import);
    assert!(py_str.imported_modules.is_empty());
    assert_eq!(py_str.builtins, vec!["print"]);

    // Math builtins that packages commonly shadow stay out of `builtins`.
    let py_math = analyze("python", "print(sum(xs))").unwrap();
    assert_eq!(py_math.builtins, vec!["print"]);

    assert!(analyze("r", "library(dplyr)").unwrap().open_import);
    assert!(
        !analyze("r", "requireNamespace('jsonlite')")
            .unwrap()
            .open_import
    );

    assert!(analyze("julia", "using DataFrames").unwrap().open_import);
    assert!(
        !analyze("julia", "using DataFrames: nrow")
            .unwrap()
            .open_import
    );
    assert!(
        analyze("julia", "include(\"helpers.jl\")")
            .unwrap()
            .open_import
    );

    assert!(
        analyze("rust", "use std::collections::*;")
            .unwrap()
            .open_import
    );
    assert!(
        !analyze("rust", "use std::collections::HashMap;")
            .unwrap()
            .open_import
    );
}
