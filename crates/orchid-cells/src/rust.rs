//! Rust (evcxr): top-level `let`, items (`fn`, `struct`, `enum`, `trait`,
//! `type`, `const`, `static`, `mod`, `macro_rules!`) and `use` define.
//! Blocks, closures, function bodies, loops and match arms are scopes.

use tree_sitter::Node;

use crate::{Walker, each_child, each_field};

pub fn visit(w: &mut Walker, n: Node) {
    match n.kind() {
        "identifier" | "type_identifier" => w.reference_node(n),
        "scoped_identifier" | "scoped_type_identifier" => {
            // `HashMap::new` reads `HashMap`; `::std::x` reads nothing.
            if let Some(path) = n.child_by_field_name("path") {
                visit(w, path);
            }
        }
        "field_expression" => visit_field(w, n, "value"),
        "let_declaration" => {
            visit_field(w, n, "type");
            visit_field(w, n, "value");
            visit_field(w, n, "alternative");
            if let Some(p) = n.child_by_field_name("pattern") {
                pattern(w, p, false);
            }
        }
        "let_condition" => {
            visit_field(w, n, "value");
            if let Some(p) = n.child_by_field_name("pattern") {
                pattern(w, p, true);
            }
        }
        "if_expression" | "while_expression" => {
            // An `if let`'s bindings belong to it alone.
            w.push_transparent();
            each_child(n, |child| visit(w, child));
            w.pop();
        }
        "function_item" | "function_signature_item" => {
            name(w, n);
            w.push();
            type_params(w, n);
            if let Some(params) = n.child_by_field_name("parameters") {
                each_child(params, |p| {
                    if p.kind() == "parameter" {
                        visit_field(w, p, "type");
                        if let Some(pat) = p.child_by_field_name("pattern") {
                            pattern(w, pat, true);
                        }
                    }
                });
            }
            visit_field(w, n, "return_type");
            visit_field(w, n, "body");
            w.pop();
        }
        "closure_expression" => {
            w.push();
            if let Some(params) = n.child_by_field_name("parameters") {
                each_child(params, |p| match p.kind() {
                    "parameter" => {
                        visit_field(w, p, "type");
                        if let Some(pat) = p.child_by_field_name("pattern") {
                            pattern(w, pat, true);
                        }
                    }
                    _ => pattern(w, p, true),
                });
            }
            visit_field(w, n, "body");
            w.pop();
        }
        "struct_item" | "enum_item" | "union_item" | "trait_item" | "type_item" => {
            name(w, n);
            w.push();
            type_params(w, n);
            visit_field(w, n, "bounds");
            visit_field(w, n, "type");
            if let Some(body) = n.child_by_field_name("body") {
                item_body(w, body);
            }
            w.pop();
        }
        "impl_item" => {
            w.push();
            type_params(w, n);
            visit_field(w, n, "trait");
            visit_field(w, n, "type");
            visit_field(w, n, "body");
            w.pop();
        }
        "const_item" | "static_item" => {
            visit_field(w, n, "type");
            visit_field(w, n, "value");
            name(w, n);
        }
        "mod_item" => name(w, n),
        "macro_definition" => name(w, n),
        "macro_invocation" => {
            let is_fmt = n
                .child_by_field_name("macro")
                .is_some_and(|m| is_format_macro(w.text(m)));
            if let Some(m) = n.child_by_field_name("macro") {
                visit(w, m);
            }
            each_child(n, |child| {
                if child.kind() == "token_tree" {
                    macro_tokens(w, child, is_fmt);
                }
            });
        }
        "use_declaration" => {
            w.imports();
            if let Some(arg) = n.child_by_field_name("argument") {
                use_tree(w, arg);
            }
        }
        "extern_crate_declaration" => {
            w.imports();
            match n.child_by_field_name("alias") {
                Some(alias) => w.bind_node(alias),
                None => name(w, n),
            }
        }
        "for_expression" => {
            visit_field(w, n, "value");
            w.push_transparent();
            if let Some(p) = n.child_by_field_name("pattern") {
                pattern(w, p, true);
            }
            visit_field(w, n, "body");
            w.pop();
        }
        "match_arm" => {
            w.push_transparent();
            if let Some(p) = n.child_by_field_name("pattern") {
                let cond = p.child_by_field_name("condition");
                each_child(p, |part| {
                    if Some(part) == cond {
                        visit(w, part);
                    } else {
                        pattern(w, part, true);
                    }
                });
            }
            visit_field(w, n, "value");
            w.pop();
        }
        "block" => {
            w.push();
            each_child(n, |child| visit(w, child));
            w.pop();
        }
        "field_identifier"
        | "attribute_item"
        | "inner_attribute_item"
        | "lifetime"
        | "line_comment"
        | "block_comment" => {}
        _ => each_child(n, |child| visit(w, child)),
    }
}

fn is_format_macro(name: &str) -> bool {
    let tail = name.rsplit("::").next().unwrap_or(name);
    matches!(
        tail,
        "format"
            | "format_args"
            | "println"
            | "print"
            | "eprintln"
            | "eprint"
            | "write"
            | "writeln"
            | "panic"
            | "todo"
            | "unimplemented"
            | "unreachable"
            | "assert"
            | "assert_eq"
            | "assert_ne"
            | "debug_assert"
            | "debug_assert_eq"
            | "debug_assert_ne"
    )
}

/// A macro's tokens, which the grammar leaves unparsed. A name after `::` or
/// `.` belongs to what comes before it, and a formatting macro's `name = value`
/// names an argument (also inside its string): none of them read the
/// notebook's own.
fn macro_tokens(w: &mut Walker, tree: Node, is_fmt: bool) {
    let mut cursor = tree.walk();
    let tokens: Vec<Node> = tree.children(&mut cursor).collect();
    let kind = |i: Option<usize>| i.and_then(|i| tokens.get(i)).map_or("", |t| t.kind());
    let is_argument = |i: usize| {
        is_fmt
            && tokens[i].kind() == "identifier"
            && matches!(kind(i.checked_sub(1)), "," | "(" | "[" | "{")
            && kind(Some(i + 1)) == "="
    };
    let arguments: Vec<&str> = (0..tokens.len())
        .filter(|&i| is_argument(i))
        .map(|i| w.text(tokens[i]))
        .collect();
    for (i, &token) in tokens.iter().enumerate() {
        match token.kind() {
            "token_tree" => macro_tokens(w, token, is_fmt),
            "string_literal" if is_fmt => format_string(w, token, &arguments),
            "identifier" if is_argument(i) || matches!(kind(i.checked_sub(1)), "::" | ".") => {}
            _ => visit(w, token),
        }
    }
}

/// The names a formatting string reads: `{name}`, unless an argument is called that.
fn format_string(w: &mut Walker, n: Node, arguments: &[&str]) {
    let s = w.text(n);
    let bytes = s.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'{' {
            if bytes.get(i + 1) == Some(&b'{') {
                i += 2;
                continue;
            }
            let start = i + 1;
            if start < bytes.len() && (bytes[start].is_ascii_alphabetic() || bytes[start] == b'_') {
                let mut end = start + 1;
                while end < bytes.len()
                    && (bytes[end].is_ascii_alphanumeric() || bytes[end] == b'_')
                {
                    end += 1;
                }
                if matches!(bytes.get(end), Some(b'}' | b':'))
                    && !arguments.contains(&&s[start..end])
                {
                    w.reference(&s[start..end]);
                }
                i = end;
                continue;
            }
        }
        i += 1;
    }
}

fn visit_field(w: &mut Walker, n: Node, field: &str) {
    w.visit_field(n, field, visit);
}

/// An item's `name`, bound where the item is (outside any scope it opens).
fn name(w: &mut Walker, n: Node) {
    w.bind_name(n);
}

/// `<T: Bound, 'a>`: the parameters are the item's own.
fn type_params(w: &mut Walker, n: Node) {
    let Some(params) = n.child_by_field_name("type_parameters") else {
        return;
    };
    each_child(params, |p| {
        let named = p
            .child_by_field_name("name")
            .or_else(|| (p.kind() == "type_identifier").then_some(p));
        if let Some(named) = named {
            w.bind_here_node(named);
        }
        each_field(p, "bounds", |bound| visit(w, bound));
    });
}

/// A struct's fields, an enum's variants or a trait's items: their names
/// are the item's own; their types are read.
fn item_body(w: &mut Walker, body: Node) {
    each_child(body, |part| match part.kind() {
        "field_declaration" => visit_field(w, part, "type"),
        "enum_variant" => {
            if let Some(b) = part.child_by_field_name("body") {
                item_body(w, b);
            }
            visit_field(w, part, "value");
        }
        _ => visit(w, part),
    });
}

/// A pattern: its names bind (`here` for a scope's own variables); paths in
/// it (`Some`, `Point { .. }`) and literals are read.
fn pattern(w: &mut Walker, p: Node, here: bool) {
    match p.kind() {
        // `None`, `MAX`: a variant or constant, by Rust's naming.
        "identifier" if w.text(p).starts_with(|c: char| c.is_uppercase()) => w.reference_node(p),
        "identifier" => {
            if here {
                w.bind_here_node(p)
            } else {
                w.bind_node(p)
            }
        }
        "tuple_struct_pattern" => {
            let ty = p.child_by_field_name("type");
            if let Some(ty) = ty {
                visit(w, ty);
            }
            each_child(p, |part| {
                if Some(part) != ty {
                    pattern(w, part, here);
                }
            });
        }
        "struct_pattern" => {
            visit_field(w, p, "type");
            each_child(p, |part| {
                if part.kind() == "field_pattern" {
                    match part.child_by_field_name("pattern") {
                        Some(inner) => pattern(w, inner, here),
                        None => {
                            if let Some(name) = part.child_by_field_name("name") {
                                if here {
                                    w.bind_here_node(name)
                                } else {
                                    w.bind_node(name)
                                }
                            }
                        }
                    }
                }
            });
        }
        "mut_pattern"
        | "ref_pattern"
        | "reference_pattern"
        | "tuple_pattern"
        | "slice_pattern"
        | "captured_pattern"
        | "or_pattern"
        | "parenthesized_pattern" => {
            each_child(p, |part| pattern(w, part, here));
        }
        "mutable_specifier" | "_" | "remaining_field_pattern" => {}
        _ => visit(w, p),
    }
}

/// What a `use` brings in: `use a::b` binds `b`, `use a::{b, c as d}` binds
/// `b` and `d`; `use a::*` binds nothing that can be named.
fn use_tree(w: &mut Walker, n: Node) {
    match n.kind() {
        "identifier" => w.bind_node(n),
        "scoped_identifier" => {
            if let Some(name) = n.child_by_field_name("name") {
                w.bind_node(name);
            }
        }
        "use_as_clause" => {
            if let Some(alias) = n.child_by_field_name("alias") {
                w.bind_node(alias);
            }
        }
        "scoped_use_list" => {
            if let Some(list) = n.child_by_field_name("list") {
                use_tree(w, list);
            }
        }
        "use_list" => each_child(n, |part| use_tree(w, part)),
        "use_wildcard" => w.open_import(),
        _ => {}
    }
}
