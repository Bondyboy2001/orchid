//! Python: module-level assignments, `def`, `class` and imports define;
//! a function's parameters and assignments are its own.

use tree_sitter::Node;

use crate::{Walker, each_child, each_field};

/// Core Python builtins that are safe to ignore as unresolved names under a
/// wildcard import (`from m import *`). Math/numeric builtins that packages
/// like NumPy commonly shadow (`sum`, `min`, `max`, `abs`, `round`, `all`,
/// `any`, `pow`) are intentionally excluded so wildcard imports still trigger
/// cells using them.
pub(crate) fn is_builtin(name: &str) -> bool {
    matches!(
        name,
        "print"
            | "len"
            | "range"
            | "enumerate"
            | "zip"
            | "sorted"
            | "reversed"
            | "map"
            | "filter"
            | "int"
            | "float"
            | "str"
            | "bool"
            | "bytes"
            | "bytearray"
            | "complex"
            | "list"
            | "tuple"
            | "set"
            | "frozenset"
            | "dict"
            | "object"
            | "type"
            | "isinstance"
            | "issubclass"
            | "callable"
            | "iter"
            | "next"
            | "slice"
            | "hash"
            | "id"
            | "repr"
            | "format"
            | "ascii"
            | "bin"
            | "hex"
            | "oct"
            | "chr"
            | "ord"
            | "divmod"
            | "getattr"
            | "setattr"
            | "hasattr"
            | "delattr"
            | "dir"
            | "vars"
            | "globals"
            | "locals"
            | "super"
            | "property"
            | "staticmethod"
            | "classmethod"
            | "open"
            | "input"
            | "eval"
            | "exec"
            | "compile"
            | "breakpoint"
            | "help"
            | "exit"
            | "quit"
            | "memoryview"
            | "Exception"
            | "BaseException"
            | "ValueError"
            | "TypeError"
            | "KeyError"
            | "IndexError"
            | "AttributeError"
            | "RuntimeError"
            | "NameError"
            | "ZeroDivisionError"
            | "StopIteration"
            | "NotImplementedError"
            | "AssertionError"
            | "OSError"
            | "FileNotFoundError"
            | "ImportError"
            | "ModuleNotFoundError"
            | "PermissionError"
            | "TimeoutError"
            | "OverflowError"
            | "MemoryError"
            | "SyntaxError"
            | "LookupError"
            | "ArithmeticError"
            | "UnicodeError"
            | "UnicodeDecodeError"
            | "UnicodeEncodeError"
            | "Warning"
            | "UserWarning"
            | "DeprecationWarning"
            | "True"
            | "False"
            | "None"
            | "NotImplemented"
            | "Ellipsis"
    )
}

pub fn visit(w: &mut Walker, n: Node) {
    match n.kind() {
        "identifier" => w.reference_node(n),
        "attribute" => visit_field(w, n, "object"),
        "keyword_argument" => visit_field(w, n, "value"),
        "assignment" => {
            visit_field(w, n, "right");
            visit_field(w, n, "type");
            if let Some(left) = n.child_by_field_name("left") {
                bind(w, left);
            }
        }
        "augmented_assignment" => {
            visit_field(w, n, "right");
            if let Some(left) = n.child_by_field_name("left") {
                visit(w, left);
                bind(w, left);
            }
        }
        "named_expression" => {
            visit_field(w, n, "value");
            if let Some(name) = n.child_by_field_name("name") {
                w.bind_node(name);
            }
        }
        "for_statement" => {
            visit_field(w, n, "right");
            w.push_transparent();
            if let Some(left) = n.child_by_field_name("left") {
                bind_here(w, left);
            }
            visit_field(w, n, "body");
            visit_field(w, n, "alternative");
            w.pop();
        }
        "function_definition" => {
            if let Some(name) = n.child_by_field_name("name") {
                w.bind_node(name);
            }
            visit_field(w, n, "return_type");
            function(
                w,
                n.child_by_field_name("parameters"),
                n.child_by_field_name("body"),
            );
        }
        "lambda" => function(
            w,
            n.child_by_field_name("parameters"),
            n.child_by_field_name("body"),
        ),
        "class_definition" => {
            if let Some(name) = n.child_by_field_name("name") {
                w.bind_node(name);
            }
            visit_field(w, n, "superclasses");
            w.push();
            visit_field(w, n, "body");
            w.pop();
        }
        "list_comprehension"
        | "set_comprehension"
        | "dictionary_comprehension"
        | "generator_expression" => {
            w.push();
            let mut body: Option<Node> = None;
            // The clauses bind first; the body (first) reads their variables.
            each_child(n, |part| {
                if body.is_none() {
                    body = Some(part);
                } else if part.kind() == "for_in_clause" {
                    each_field(part, "right", |right| visit(w, right));
                    each_field(part, "left", |left| bind_here(w, left));
                } else {
                    visit(w, part);
                }
            });
            if let Some(body) = body {
                visit(w, body);
            }
            w.pop();
        }
        "import_statement" | "future_import_statement" => {
            w.imports();
            each_field(n, "name", |name| bind_import(w, name, false));
        }
        "import_from_statement" => {
            w.imports();
            if let Some(module) = n.child_by_field_name("module_name") {
                record_dotted_module(w, module);
            }
            each_child(n, |child| {
                if child.kind() == "wildcard_import" {
                    w.open_import();
                }
            });
            each_field(n, "name", |name| bind_import(w, name, true));
        }
        "with_item" => match n.child_by_field_name("value") {
            Some(v) if v.kind() == "as_pattern" => as_pattern(w, v, false),
            Some(v) => visit(w, v),
            None => {}
        },
        "except_clause" => {
            w.push_transparent();
            each_child(n, |part| {
                if part.kind() == "as_pattern" {
                    as_pattern(w, part, true);
                } else {
                    visit(w, part);
                }
            });
            w.pop();
        }
        "global_statement" | "nonlocal_statement" | "comment" => {}
        _ => each_child(n, |child| visit(w, child)),
    }
}

fn visit_field(w: &mut Walker, n: Node, field: &str) {
    w.visit_field(n, field, visit);
}

/// `x as y`: reads `x`, binds `y` (in a scope of its own for `except`).
fn as_pattern(w: &mut Walker, n: Node, here: bool) {
    each_child(n, |part| {
        if part.kind() == "as_pattern_target" {
            each_child(part, |target| {
                if here {
                    bind_here(w, target)
                } else {
                    bind(w, target)
                }
            });
        } else {
            visit(w, part);
        }
    });
}

/// An assignment's target: names bind, anything else (`a.b`, `a[0]`) reads.
fn bind(w: &mut Walker, target: Node) {
    target_names(w, target, false);
}

fn bind_here(w: &mut Walker, target: Node) {
    target_names(w, target, true);
}

fn target_names(w: &mut Walker, target: Node, here: bool) {
    match target.kind() {
        "identifier" => {
            if here {
                w.bind_here_node(target)
            } else {
                w.bind_node(target)
            }
        }
        "pattern_list"
        | "tuple_pattern"
        | "list_pattern"
        | "tuple"
        | "list"
        | "expression_list"
        | "parenthesized_expression"
        | "list_splat_pattern"
        | "list_splat" => {
            each_child(target, |part| target_names(w, part, here));
        }
        _ => visit(w, target),
    }
}

/// Record each identifier segment of a dotted module path (`a.b` -> `a`, `b`).
fn record_dotted_module(w: &mut Walker, node: Node) {
    match node.kind() {
        "dotted_name" => each_child(node, |part| {
            if part.kind() == "identifier" {
                w.import_module(w.text(part));
            }
        }),
        "relative_import" => each_child(node, |part| {
            if part.kind() == "dotted_name" {
                record_dotted_module(w, part);
            }
        }),
        _ => {}
    }
}

/// `import a.b` binds `a`; `import a as b` and `from m import a as b` bind
/// `b`; `from m import a` binds `a`.
fn bind_import(w: &mut Walker, name: Node, from: bool) {
    match name.kind() {
        "aliased_import" => {
            if !from && let Some(orig) = name.child_by_field_name("name") {
                record_dotted_module(w, orig);
            }
            if let Some(alias) = name.child_by_field_name("alias") {
                w.bind_node(alias);
            }
        }
        "dotted_name" => {
            if !from {
                record_dotted_module(w, name);
            }
            let count = name.named_child_count();
            let part = if from {
                count
                    .checked_sub(1)
                    .and_then(|i| name.named_child(i as u32))
            } else {
                name.named_child(0)
            };
            if let Some(part) = part {
                w.bind_node(part);
            }
        }
        _ => {}
    }
}

/// A `def` or `lambda`: defaults and annotations read outside; the
/// parameters and whatever the body assigns are local.
fn function(w: &mut Walker, params: Option<Node>, body: Option<Node>) {
    if let Some(params) = params {
        each_child(params, |p| {
            for field in ["value", "type"] {
                if let Some(v) = p.child_by_field_name(field) {
                    visit(w, v);
                }
            }
        });
    }
    w.push();
    if let Some(params) = params {
        each_child(params, |p| param(w, p));
    }
    if let Some(body) = body {
        visit(w, body);
    }
    w.pop();
}

fn param(w: &mut Walker, p: Node) {
    match p.kind() {
        "identifier" => w.bind_here_node(p),
        "default_parameter" | "typed_default_parameter" => {
            if let Some(name) = p.child_by_field_name("name") {
                param(w, name);
            }
        }
        "typed_parameter" | "list_splat_pattern" | "dictionary_splat_pattern" | "tuple_pattern" => {
            let ty = (p.kind() == "typed_parameter")
                .then(|| p.child_by_field_name("type"))
                .flatten();
            each_child(p, |part| {
                if Some(part) != ty {
                    param(w, part);
                }
            });
        }
        _ => {}
    }
}
