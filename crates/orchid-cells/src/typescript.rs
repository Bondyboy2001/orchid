//! TypeScript and JavaScript (Deno): top-level `const`/`let`/`var`,
//! functions, classes, types, interfaces, enums and imports define.
//! Functions, blocks, loops and `catch` are scopes.

use tree_sitter::Node;

use crate::{Walker, each_child};

pub fn visit(w: &mut Walker, n: Node) {
    match n.kind() {
        // `{ x }` in an object literal reads `x`.
        "identifier" | "type_identifier" | "shorthand_property_identifier" => w.reference_node(n),
        "member_expression" => visit_field(w, n, "object"),
        "variable_declarator" => {
            visit_field(w, n, "type");
            visit_field(w, n, "value");
            if let Some(name) = n.child_by_field_name("name") {
                pattern(w, name, false);
            }
        }
        "function_declaration" | "generator_function_declaration" => {
            name(w, n);
            function(w, n);
        }
        "function_expression" | "generator_function" | "arrow_function" | "method_definition" => {
            function(w, n)
        }
        "class_declaration" | "abstract_class_declaration" | "class" => {
            if n.kind() != "class" {
                name(w, n);
            }
            w.push();
            let nm = n.child_by_field_name("name");
            each_child(n, |child| {
                if Some(child) != nm {
                    visit(w, child);
                }
            });
            w.pop();
        }
        "public_field_definition" => {
            visit_field(w, n, "type");
            visit_field(w, n, "value");
        }
        "type_alias_declaration" | "interface_declaration" | "enum_declaration" => {
            name(w, n);
            w.push();
            type_params(w, n);
            visit_field(w, n, "value");
            visit_field(w, n, "body");
            each_child(n, |child| {
                if child.kind() == "extends_type_clause" {
                    visit(w, child);
                }
            });
            w.pop();
        }
        "enum_body" => each_child(n, |child| {
            if child.kind() == "enum_assignment" {
                visit_field(w, child, "value");
            }
        }),
        "property_identifier" | "private_property_identifier" | "comment" => {}
        "import_statement" => {
            w.imports();
            each_child(n, |child| {
                if child.kind() == "import_clause" {
                    import_clause(w, child);
                }
            });
        }
        "for_in_statement" => {
            visit_field(w, n, "right");
            w.push_transparent();
            if let Some(left) = n.child_by_field_name("left") {
                pattern(w, left, true);
            }
            visit_field(w, n, "body");
            w.pop();
        }
        "for_statement" | "statement_block" => {
            w.push();
            each_child(n, |child| visit(w, child));
            w.pop();
        }
        "catch_clause" => {
            w.push();
            if let Some(p) = n.child_by_field_name("parameter") {
                pattern(w, p, true);
            }
            visit_field(w, n, "body");
            w.pop();
        }
        "pair" => {
            // `{ [k]: v }` reads `k`; `{ k: v }` names a property.
            if let Some(key) = n.child_by_field_name("key")
                && key.kind() == "computed_property_name"
            {
                visit(w, key);
            }
            visit_field(w, n, "value");
        }
        _ => each_child(n, |child| visit(w, child)),
    }
}

fn visit_field(w: &mut Walker, n: Node, field: &str) {
    w.visit_field(n, field, visit);
}

fn name(w: &mut Walker, n: Node) {
    w.bind_name(n);
}

fn type_params(w: &mut Walker, n: Node) {
    let Some(params) = n.child_by_field_name("type_parameters") else {
        return;
    };
    each_child(params, |p| {
        if let Some(name) = p.child_by_field_name("name") {
            w.bind_here_node(name);
        }
        visit_field(w, p, "constraint");
        visit_field(w, p, "value");
    });
}

/// A function: its parameters (and type parameters) and body are its own.
fn function(w: &mut Walker, n: Node) {
    w.push();
    type_params(w, n);
    if let Some(p) = n.child_by_field_name("parameter") {
        pattern(w, p, true); // `x => …`
    }
    if let Some(params) = n.child_by_field_name("parameters") {
        each_child(params, |p| match p.kind() {
            "required_parameter" | "optional_parameter" => {
                visit_field(w, p, "type");
                visit_field(w, p, "value");
                if let Some(pat) = p.child_by_field_name("pattern") {
                    pattern(w, pat, true);
                }
            }
            _ => pattern(w, p, true),
        });
    }
    visit_field(w, n, "return_type");
    visit_field(w, n, "body");
    w.pop();
}

/// A binding pattern: names bind; defaults and computed keys are read.
fn pattern(w: &mut Walker, p: Node, here: bool) {
    match p.kind() {
        "identifier" | "shorthand_property_identifier_pattern" => {
            if here {
                w.bind_here_node(p)
            } else {
                w.bind_node(p)
            }
        }
        "object_pattern" | "array_pattern" | "rest_pattern" => {
            each_child(p, |part| pattern(w, part, here));
        }
        "pair_pattern" => {
            if let Some(key) = p.child_by_field_name("key")
                && key.kind() == "computed_property_name"
            {
                visit(w, key);
            }
            if let Some(value) = p.child_by_field_name("value") {
                pattern(w, value, here);
            }
        }
        "assignment_pattern" | "object_assignment_pattern" => {
            visit_field(w, p, "right");
            if let Some(left) = p.child_by_field_name("left") {
                pattern(w, left, here);
            }
        }
        // `for (const x of xs)`: the declaration's own pattern.
        "lexical_declaration" | "variable_declaration" => {
            each_child(p, |d| {
                if let Some(name) = d.child_by_field_name("name") {
                    pattern(w, name, here);
                }
            });
        }
        _ => visit(w, p),
    }
}

/// `import d, { a as b, c } from "m"`, `import * as ns from "m"`.
fn import_clause(w: &mut Walker, clause: Node) {
    each_child(clause, |part| match part.kind() {
        "identifier" => w.bind_node(part),
        "namespace_import" => each_child(part, |id| w.bind_node(id)),
        "named_imports" => {
            each_child(part, |spec| {
                let bound = spec
                    .child_by_field_name("alias")
                    .or_else(|| spec.child_by_field_name("name"));
                if let Some(bound) = bound {
                    w.bind_node(bound);
                }
            });
        }
        _ => {}
    });
}
