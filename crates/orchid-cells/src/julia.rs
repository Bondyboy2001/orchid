//! Julia: top-level assignments, functions (both forms), types, macros,
//! modules and imports define (and `include`, which loads a file); `@bind x`
//! defines `x`. Function arguments,
//! `let`, loop, comprehension and `do` variables are local.

use std::borrow::Cow;

use tree_sitter::Node;

use crate::{Walker, each_child};

/// Core Julia builtins and types unlikely to be shadowed by `using Pkg`.
pub(crate) fn is_builtin(name: &str) -> bool {
    matches!(
        name,
        "println"
            | "print"
            | "display"
            | "show"
            | "string"
            | "repr"
            | "length"
            | "size"
            | "push!"
            | "pop!"
            | "append!"
            | "collect"
            | "enumerate"
            | "zip"
            | "eachindex"
            | "keys"
            | "values"
            | "typeof"
            | "isa"
            | "error"
            | "throw"
            | "nothing"
            | "missing"
            | "true"
            | "false"
            | "Int"
            | "Int64"
            | "Float64"
            | "String"
            | "Bool"
            | "Any"
            | "Vector"
            | "Array"
            | "Dict"
            | "Set"
            | "Tuple"
            | "Symbol"
            | "AbstractString"
            | "Real"
            | "Number"
            | "Integer"
    )
}

pub fn visit(w: &mut Walker, n: Node) {
    match n.kind() {
        "identifier" => w.reference_node(n),
        "field_expression" => {
            if let Some(value) = n.child_by_field_name("value") {
                visit(w, value);
            }
        }
        "assignment" => assignment(w, n),
        "compound_assignment_expression" => {
            let target = n.named_child(0);
            let op = n.named_child(1).map(|o| w.text(o)).unwrap_or("");
            let mut first = true;
            each_child(n, |part| {
                if first {
                    first = false;
                } else {
                    visit(w, part);
                }
            });
            if let Some(target) = target {
                visit(w, target);
                // `v .= 0` changes `v` in place: no new binding.
                if !op.starts_with('.') {
                    bind(w, target);
                }
            }
        }
        "function_definition" | "macro_definition" => {
            let macro_ = n.kind() == "macro_definition";
            w.push();
            each_child(n, |part| {
                if part.kind() == "signature" {
                    signature(w, part, macro_);
                } else {
                    visit(w, part);
                }
            });
            w.pop();
        }
        "arrow_function_expression" => {
            w.push();
            let mut first = true;
            each_child(n, |part| {
                if first {
                    first = false;
                    arguments(w, part);
                } else {
                    visit(w, part);
                }
            });
            w.pop();
        }
        "do_clause" => {
            w.push();
            each_child(n, |part| {
                if part.kind() == "argument_list" {
                    arguments(w, part);
                } else {
                    visit(w, part);
                }
            });
            w.pop();
        }
        "for_statement" => {
            w.push_transparent();
            each_child(n, |part| {
                if part.kind() == "for_binding" {
                    for_binding(w, part);
                } else {
                    visit(w, part);
                }
            });
            w.pop();
        }
        "comprehension_expression" | "generator" => {
            w.push();
            each_child(n, |part| {
                if part.kind() == "for_clause" || part.kind() == "if_clause" {
                    each_child(part, |clause| {
                        if clause.kind() == "for_binding" {
                            for_binding(w, clause);
                        } else {
                            visit(w, clause);
                        }
                    });
                }
            });
            each_child(n, |part| {
                if part.kind() != "for_clause" && part.kind() != "if_clause" {
                    visit(w, part);
                }
            });
            w.pop();
        }
        "let_statement" => {
            w.push();
            each_child(n, |part| {
                if part.kind() == "let_binding" {
                    let mut target = None;
                    each_child(part, |bit| {
                        if target.is_none() {
                            target = Some(bit);
                        } else {
                            visit(w, bit);
                        }
                    });
                    if let Some(target) = target {
                        bind_here(w, target);
                    }
                } else {
                    visit(w, part);
                }
            });
            w.pop();
        }
        "catch_clause" => {
            w.push_transparent();
            let mut first = true;
            each_child(n, |part| {
                if first && part.kind() == "identifier" {
                    w.bind_here_node(part);
                } else {
                    visit(w, part);
                }
                first = false;
            });
            w.pop();
        }
        "struct_definition" | "abstract_definition" | "primitive_definition" => {
            w.push();
            each_child(n, |part| match part.kind() {
                "type_head" => type_head(w, part),
                // A field: its name is the struct's own.
                "typed_expression" => {
                    let mut first = true;
                    each_child(part, |bit| {
                        if !first {
                            visit(w, bit);
                        }
                        first = false;
                    });
                }
                "identifier" => {}
                _ => visit(w, part),
            });
            w.pop();
        }
        "module_definition" | "baremodule_definition" => {
            if let Some(name) = n.child_by_field_name("name") {
                w.bind_node(name);
            }
        }
        "macrocall_expression" => macro_call(w, n),
        "macro_identifier" => {
            let name = format!("@{}", w.text(n).trim_start_matches('@'));
            w.reference_owned(name);
        }
        "using_statement" => {
            w.imports();
            each_child(n, |part| {
                if part.kind() != "selected_import" {
                    w.open_import();
                }
                import(w, part);
            });
        }
        "import_statement" => {
            w.imports();
            each_child(n, |part| import(w, part));
        }
        "call_expression" if n.named_child(0).is_some_and(|f| w.text(f) == "include") => {
            // `include("helpers.jl")` defines what that file does.
            w.open_import();
            each_child(n, |child| visit(w, child));
        }
        "named_argument" => {
            // A keyword argument in a call: only its value is read.
            let mut first = true;
            each_child(n, |part| {
                if !first {
                    visit(w, part);
                }
                first = false;
            });
        }
        "local_statement" => {
            w.push();
            each_child(n, |part| match part.kind() {
                "identifier" => w.bind_here_node(part),
                _ => visit(w, part),
            });
            w.pop();
        }
        "prefixed_string_literal" => {
            // `md"… $x … $(f(y))"` (Pluto's prose cells) reads what it
            // interpolates; other prefixes (`r"…"`, `raw"…"`) take text as is.
            if let Some(body) = w.text(n).strip_prefix("md") {
                for code in interpolations(body) {
                    for name in crate::analyze("julia", code)
                        .map(|s| s.uses)
                        .unwrap_or_default()
                    {
                        w.reference_owned(name);
                    }
                }
            }
        }
        "global_statement"
        | "quote_expression"
        | "quote_statement"
        | "prefixed_command_literal"
        | "line_comment"
        | "block_comment" => {}
        _ => each_child(n, |child| visit(w, child)),
    }
}

/// The code a string interpolates: `$name` and `$( … )`; `\$` is a dollar.
fn interpolations(text: &str) -> Vec<&str> {
    let mut found = Vec::new();
    let mut chars = text.char_indices().peekable();
    while let Some((_, c)) = chars.next() {
        match c {
            '\\' => {
                chars.next();
            }
            '$' => match chars.peek() {
                Some(&(start, '(')) => {
                    let mut depth = 0;
                    let mut in_str = false;
                    let mut esc = false;
                    for (i, c) in chars.by_ref() {
                        if in_str {
                            if esc {
                                esc = false;
                            } else if c == '\\' {
                                esc = true;
                            } else if c == '"' {
                                in_str = false;
                            }
                            continue;
                        }
                        depth += match c {
                            '"' => {
                                in_str = true;
                                0
                            }
                            '(' => 1,
                            ')' => -1,
                            _ => 0,
                        };
                        if depth == 0 {
                            found.push(&text[start + 1..i]);
                            break;
                        }
                    }
                }
                Some(&(start, c)) if c.is_alphabetic() || c == '_' => {
                    let mut end = text.len();
                    while let Some(&(i, c)) = chars.peek() {
                        if !(c.is_alphanumeric() || c == '_' || c == '!') {
                            end = i;
                            break;
                        }
                        chars.next();
                    }
                    found.push(&text[start..end]);
                }
                _ => {}
            },
            _ => {}
        }
    }
    found
}

fn assignment(w: &mut Walker, n: Node) {
    let Some(target) = n.named_child(0) else {
        return;
    };
    let visit_rhs = |w: &mut Walker| {
        let mut first = true;
        each_child(n, |p| {
            if !first && p.kind() != "operator" {
                visit(w, p);
            }
            first = false;
        });
    };
    // `f(x) = …` (or `f(x)::T = …`, `f(x) where T = …`) defines a function.
    if let Some(call) = call_of(target) {
        callee(w, call);
        w.push();
        where_params(w, target);
        call_arguments(w, call);
        if target.kind() == "typed_expression" {
            let mut first = true;
            each_child(target, |bit| {
                if !first {
                    visit(w, bit);
                }
                first = false;
            });
        }
        visit_rhs(w);
        w.pop();
        return;
    }
    visit_rhs(w);
    bind(w, target);
}

/// The call a short function definition's left side names, if it is one.
fn call_of(target: Node) -> Option<Node> {
    match target.kind() {
        "call_expression" => Some(target),
        "typed_expression" | "where_expression" => target.named_child(0).and_then(call_of),
        _ => None,
    }
}

/// A defined function's name: bound if plain (`f`), read if it extends
/// another module's (`Base.show`).
fn callee(w: &mut Walker, call: Node) {
    let Some(name) = call.named_child(0) else {
        return;
    };
    match name.kind() {
        "identifier" => w.bind_node(name),
        "parametrized_type_expression" => {
            if let Some(first) = name.named_child(0) {
                w.bind_node(first);
            }
        }
        _ => visit(w, name),
    }
}

/// `function f(…) … end` or `macro m(…) … end`'s signature.
fn signature(w: &mut Walker, sig: Node, macro_: bool) {
    each_child(sig, |part| {
        if let Some(call) = call_of(part) {
            let name = call.named_child(0);
            match name {
                Some(name) if macro_ && name.kind() == "identifier" => {
                    let name = format!("@{}", w.text(name));
                    bind_outer(w, Cow::Owned(name));
                }
                // Bound outside the function's own scope, which is innermost now.
                Some(name) if name.kind() == "identifier" => {
                    bind_outer(w, Cow::Borrowed(w.text(name)));
                }
                Some(name) => visit(w, name),
                None => {}
            }
            where_params(w, part);
            call_arguments(w, call);
            if part.kind() == "typed_expression" {
                let mut first = true;
                each_child(part, |bit| {
                    if !first {
                        visit(w, bit);
                    }
                    first = false;
                });
            }
        } else if part.kind() == "argument_list" || part.kind() == "tuple_expression" {
            arguments(w, part); // an anonymous `function (x) … end`
        } else {
            visit(w, part);
        }
    });
}

/// Bind `name` in the scope around the innermost one.
fn bind_outer<'s>(w: &mut Walker<'s>, name: Cow<'s, str>) {
    w.bind_outer(name);
}

fn call_arguments(w: &mut Walker, call: Node) {
    let mut first = true;
    each_child(call, |part| {
        if !first && part.kind() == "argument_list" {
            arguments(w, part);
        }
        first = false;
    });
}

/// `where T <: Real`: the type parameters are local.
fn where_params(w: &mut Walker, n: Node) {
    if n.kind() == "typed_expression" {
        if let Some(first) = n.named_child(0) {
            where_params(w, first);
        }
        return;
    }
    if n.kind() != "where_expression" {
        return;
    }
    let mut first = true;
    each_child(n, |part| {
        if !first {
            match part.kind() {
                "identifier" => w.bind_here_node(part),
                "curly_expression" => each_child(part, |p| type_param(w, p)),
                _ => type_param(w, part),
            }
        }
        first = false;
    });
}

fn type_param(w: &mut Walker, p: Node) {
    match p.kind() {
        "identifier" => w.bind_here_node(p),
        // `T <: Real`
        "binary_expression" => {
            let mut first = true;
            each_child(p, |part| {
                if first {
                    w.bind_here_node(part);
                    first = false;
                } else if part.kind() != "operator" {
                    visit(w, part);
                }
            });
        }
        _ => visit(w, p),
    }
}

/// Parameters: bound in the innermost scope; types and defaults are read.
fn arguments(w: &mut Walker, list: Node) {
    match list.kind() {
        "argument_list" | "tuple_expression" | "parenthesized_expression" | "open_tuple" => {
            each_child(list, |p| arguments(w, p));
        }
        "identifier" => w.bind_here_node(list),
        "typed_expression" => {
            let count = list.named_child_count();
            if count == 1 {
                if let Some(only) = list.named_child(0) {
                    visit(w, only); // `::Type`, unnamed
                }
                return;
            }
            let mut first = true;
            each_child(list, |part| {
                if first {
                    arguments(w, part);
                    first = false;
                } else {
                    visit(w, part);
                }
            });
        }
        "named_argument" | "optional_parameter" => {
            let mut first_node = None;
            each_child(list, |part| {
                if first_node.is_none() {
                    first_node = Some(part);
                } else if part.kind() != "operator" {
                    visit(w, part);
                }
            });
            if let Some(first) = first_node {
                arguments(w, first);
            }
        }
        "splat_expression" => each_child(list, |p| arguments(w, p)),
        _ => visit(w, list),
    }
}

/// `x in xs`, `(i, x) in pairs(xs)`: reads the right, binds the left here.
fn for_binding(w: &mut Walker, b: Node) {
    let mut target = None;
    each_child(b, |part| {
        if target.is_none() {
            target = Some(part);
        } else if part.kind() != "operator" {
            visit(w, part);
        }
    });
    if let Some(target) = target {
        bind_here(w, target);
    }
}

fn bind(w: &mut Walker, target: Node) {
    target_names(w, target, false);
}

fn bind_here(w: &mut Walker, target: Node) {
    target_names(w, target, true);
}

/// An assignment's target: names bind; `a[i]`, `a.b` read `a`.
fn target_names(w: &mut Walker, target: Node, here: bool) {
    match target.kind() {
        "identifier" => {
            if here {
                w.bind_here_node(target)
            } else {
                w.bind_node(target)
            }
        }
        "open_tuple" | "tuple_expression" | "parenthesized_expression" => {
            each_child(target, |part| target_names(w, part, here));
        }
        "typed_expression" => {
            let mut first = true;
            each_child(target, |part| {
                if first {
                    target_names(w, part, here);
                    first = false;
                } else {
                    visit(w, part);
                }
            });
        }
        _ => visit(w, target),
    }
}

/// `struct P{T} <: Abs`: binds `P`, its parameters are local, reads `Abs`.
fn type_head(w: &mut Walker, head: Node) {
    each_child(head, |part| type_name(w, part));
}

fn type_name(w: &mut Walker, n: Node) {
    match n.kind() {
        "identifier" => bind_outer(w, Cow::Borrowed(w.text(n))),
        "parametrized_type_expression" => {
            let mut first = true;
            each_child(n, |part| {
                if first {
                    type_name(w, part);
                    first = false;
                } else {
                    each_child(part, |p| type_param(w, p));
                }
            });
        }
        "binary_expression" => {
            let mut first = true;
            each_child(n, |part| {
                if first {
                    type_name(w, part);
                    first = false;
                } else if part.kind() != "operator" {
                    visit(w, part);
                }
            });
        }
        _ => visit(w, n),
    }
}

/// `@bind x Slider(…)` defines `x`; any other macro is read, with its arguments.
fn macro_call(w: &mut Walker, n: Node) {
    let mut name: Option<&str> = None;
    each_child(n, |p| {
        if name.is_none() && p.kind() == "macro_identifier" {
            name = Some(w.text(p).trim_start_matches('@'));
        }
    });
    each_child(n, |part| match part.kind() {
        "macro_identifier" => visit(w, part),
        "macro_argument_list" if name == Some("bind") => {
            let mut first = true;
            each_child(part, |arg| {
                if first {
                    bind(w, arg);
                    first = false;
                } else {
                    visit(w, arg);
                }
            });
        }
        _ => visit(w, part),
    });
}

/// What `using`/`import` brings in by name: `using A` binds `A`,
/// `import A: b, c as d` binds `b` and `d`.
fn import(w: &mut Walker, part: Node) {
    match part.kind() {
        "identifier" => w.bind_node(part),
        "import_path" | "scoped_identifier" => {
            if let Some(last) = part
                .named_child_count()
                .checked_sub(1)
                .and_then(|i| part.named_child(i as u32))
            {
                import(w, last);
            }
        }
        "import_alias" => {
            if let Some(alias) = part
                .named_child_count()
                .checked_sub(1)
                .and_then(|i| part.named_child(i as u32))
            {
                w.bind_node(alias);
            }
        }
        "selected_import" => {
            let mut first = true;
            each_child(part, |p| {
                if !first {
                    import(w, p);
                }
                first = false;
            });
        }
        _ => {}
    }
}
