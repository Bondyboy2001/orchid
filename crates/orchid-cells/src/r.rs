//! R: top-level `<-`, `=`, `<<-` and `->` assignments define; a function's
//! parameters and assignments are its own. `library()` and friends load
//! packages. Formula terms (`y ~ x`) name columns, not variables.

use tree_sitter::Node;

use crate::{Walker, each_child, each_field};

const LOADERS: &[&str] = &[
    "library",
    "require",
    "requireNamespace",
    "source",
    "attach",
    "pacman::p_load",
];

/// Core R builtins unlikely to be shadowed by package loads like `library(dplyr)`.
pub(crate) fn is_builtin(name: &str) -> bool {
    matches!(
        name,
        "print"
            | "cat"
            | "paste"
            | "paste0"
            | "c"
            | "list"
            | "vector"
            | "matrix"
            | "data.frame"
            | "length"
            | "nrow"
            | "ncol"
            | "dim"
            | "names"
            | "colnames"
            | "rownames"
            | "str"
            | "summary"
            | "head"
            | "tail"
            | "seq"
            | "seq_len"
            | "seq_along"
            | "rep"
            | "which"
            | "is.na"
            | "is.null"
            | "TRUE"
            | "FALSE"
            | "NULL"
            | "NA"
            | "Inf"
            | "NaN"
            | "return"
            | "stop"
            | "warning"
            | "message"
            | "sprintf"
            | "format"
            | "class"
            | "typeof"
            | "mode"
            | "as.numeric"
            | "as.character"
            | "as.integer"
            | "as.logical"
            | "as.factor"
            | "as.list"
            | "as.data.frame"
            | "read.csv"
            | "write.csv"
            | "source"
            | "library"
            | "require"
            | "rm"
            | "ls"
    )
}

pub fn visit(w: &mut Walker, n: Node) {
    match n.kind() {
        "identifier" => w.reference_node(n),
        "binary_operator" | "unary_operator" => {
            let op = operator(w, n);
            let lhs = n.child_by_field_name("lhs");
            let rhs = n.child_by_field_name("rhs");
            match op {
                "<-" | "=" => {
                    visit_opt(w, rhs);
                    if let Some(lhs) = lhs {
                        bind(w, lhs, false);
                    }
                }
                ":=" => {
                    visit_opt(w, rhs);
                    // `DT[, col := val]` / `mutate(!!k := v)` inside calls are not top-level binds.
                    let in_call = n
                        .parent()
                        .is_some_and(|p| matches!(p.kind(), "argument" | "arguments"));
                    if !in_call && let Some(lhs) = lhs {
                        bind(w, lhs, false);
                    }
                }
                // Assigns where the name already is, else at the top level.
                "<<-" => {
                    visit_opt(w, rhs);
                    if let Some(lhs) = lhs {
                        bind(w, lhs, true);
                    }
                }
                "->" => {
                    visit_opt(w, lhs);
                    if let Some(rhs) = rhs {
                        bind(w, rhs, false);
                    }
                }
                "->>" => {
                    visit_opt(w, lhs);
                    if let Some(rhs) = rhs {
                        bind(w, rhs, true);
                    }
                }
                "~" => {}
                _ => each_child(n, |child| visit(w, child)),
            }
        }
        "extract_operator" => visit_opt(w, n.child_by_field_name("lhs")),
        "namespace_operator" => {}
        "argument" => visit_opt(w, n.child_by_field_name("value")),
        "function_definition" => {
            w.push();
            if let Some(params) = n.child_by_field_name("parameters") {
                each_field(params, "parameter", |p| {
                    if let Some(name) = p.child_by_field_name("name")
                        && name.kind() == "identifier"
                    {
                        w.bind_here_node(name);
                    }
                });
                each_field(params, "parameter", |p| {
                    visit_opt(w, p.child_by_field_name("default"));
                });
            }
            visit_opt(w, n.child_by_field_name("body"));
            w.pop();
        }
        "for_statement" => {
            visit_opt(w, n.child_by_field_name("sequence"));
            w.push_transparent();
            if let Some(var) = n.child_by_field_name("variable") {
                w.bind_here_node(var);
            }
            visit_opt(w, n.child_by_field_name("body"));
            w.pop();
        }
        "call" => {
            if let Some(f) = n.child_by_field_name("function") {
                let name = w.text(f);
                if LOADERS.contains(&name) {
                    handle_loader(w, n, name);
                    return; // package names are no variables
                }
            }
            each_child(n, |child| visit(w, child));
        }
        "comment" => {}
        _ => each_child(n, |child| visit(w, child)),
    }
}

fn handle_loader(w: &mut Walker, n: Node, name: &str) {
    if name == "requireNamespace" {
        w.imports();
    } else {
        w.open_import();
    }
    if name == "source" {
        visit_opt(w, n.child_by_field_name("arguments"));
    }
}

fn visit_opt(w: &mut Walker, n: Option<Node>) {
    if let Some(n) = n {
        visit(w, n);
    }
}

/// The operator between `lhs` and `rhs` (an anonymous node).
fn operator<'s>(w: &Walker<'s>, n: Node) -> &'s str {
    n.child_by_field_name("operator")
        .map(|o| w.text(o))
        .unwrap_or("")
}

/// `x <- …` binds `x` (`"x" <- …` too); `df$col <- …`, `names(x) <- …`
/// change something already there, so they read it.
fn bind(w: &mut Walker, target: Node, top: bool) {
    let name = match target.kind() {
        "identifier" => w.text(target),
        "string" => w.text(target).trim_matches(|c| c == '"' || c == '\''),
        _ => return visit(w, target),
    };
    if top {
        w.bind_top(name);
    } else {
        w.bind(name);
    }
}
