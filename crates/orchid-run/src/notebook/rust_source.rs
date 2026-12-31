//! What a Rust cell's source is: a program, items, statements, or something
//! only evcxr can run.

use std::collections::HashSet;
use std::ops::Range;

use orchid_cells::syntax_tree;

use super::magic::{Magic, parse};

/// What calls the `main` of a complete program: evcxr only defines it. None
/// for a cell with statements of its own.
fn rust_main(code: &str) -> Option<&'static str> {
    if !code.contains("main") {
        return None;
    }
    let tree = syntax_tree("rs", code)?;
    let mut found = None;
    for node in tree.root_node().named_children(&mut tree.walk()) {
        match node.kind() {
            "function_item" => {
                if let Some((invoke, _)) = main_invocation(node, code) {
                    found = Some(invoke);
                }
            }
            "expression_statement" | "let_declaration" | "macro_invocation" | "ERROR" => {
                return None;
            }
            _ => {}
        }
    }
    found
}

/// Strip a leading `%%error` directive, returning the cell body to check/run.
/// Returns `None` for `%%writefile` and `%%package` cells (which never compile as Rust).
pub(super) fn rust_batch_body(code: &str) -> Option<&str> {
    match parse(code, false) {
        Some(Magic::Write { .. } | Magic::Package { .. }) => None,
        Some(Magic::Error { body, .. }) => Some(body),
        None => Some(code),
    }
}

/// Classification of a Rust cell for parallel `rustc` batching.
pub(super) enum RustCellKind {
    /// Whitespace and comments only: succeeds immediately with no output.
    NoOp,
    /// Standalone `fn main()` program (possibly with syntax/type errors).
    Main {
        invoke: &'static str,
        vis_range: Option<Range<usize>>,
        needs_isolated_check: bool,
        has_asm: bool,
        has_syntax_error: bool,
    },
    /// Top-level items only (no `fn main()`, no executable statements).
    ItemsOnly {
        needs_isolated_check: bool,
        has_asm: bool,
        has_syntax_error: bool,
        has_wildcard_use: bool,
    },
    /// Top-level statements/snippets with no trailing display expression.
    Statements {
        has_asm: bool,
        has_syntax_error: bool,
    },
}

/// A line of a cell that is evcxr's command (`:dep rand = "0.8"`,
/// `:vars`), not Rust (`::std::mem::swap` is).
pub(crate) fn evcxr_command(line: &str) -> bool {
    let mut chars = line.trim_start().chars();
    chars.next() == Some(':') && chars.next().is_some_and(|c| c.is_ascii_alphabetic())
}

fn is_item_kind(kind: &str) -> bool {
    matches!(
        kind,
        "function_item"
            | "struct_item"
            | "enum_item"
            | "union_item"
            | "trait_item"
            | "impl_item"
            | "type_item"
            | "const_item"
            | "static_item"
            | "mod_item"
            | "use_declaration"
            | "extern_crate_declaration"
            | "macro_definition"
            | "attribute_item"
            | "inner_attribute_item"
    )
}

/// True when `node` (the last non-comment top-level node of a statement cell)
/// evaluates to `()` or is a statement/item/error, so `evcxr` would not print
/// a trailing `Debug` value for it.
fn ends_without_display_value(node: tree_sitter::Node<'_>, code: &str) -> bool {
    let text = code[node.byte_range()].trim_end();
    if text.ends_with(';') {
        return true;
    }
    match node.kind() {
        "let_declaration" | "empty_statement" | "ERROR" => true,
        kind if is_item_kind(kind) => true,
        "expression_statement" => {
            let mut cursor = node.walk();
            node.named_children(&mut cursor)
                .next()
                .is_some_and(|inner| ends_without_display_value(inner, code))
        }
        "block" | "unsafe_block" => {
            let block = if node.kind() == "unsafe_block" {
                let mut cursor = node.walk();
                match node
                    .named_children(&mut cursor)
                    .find(|c| c.kind() == "block")
                {
                    Some(b) => b,
                    None => return false,
                }
            } else {
                node
            };
            let mut cursor = block.walk();
            let last = block
                .named_children(&mut cursor)
                .filter(|c| !matches!(c.kind(), "line_comment" | "block_comment"))
                .last();
            match last {
                None => true,
                Some(inner) => ends_without_display_value(inner, code),
            }
        }
        _ => false,
    }
}

/// Classify a Rust cell body (after stripping any `%%error` header) for
/// parallel `rustc` batching. `env_crates` lists external crate identifiers
/// already declared in the folder's `.orchid/envs/rust/Cargo.toml` that can be
/// linked via `--extern` without waking `evcxr`. Returns `None` when the cell
/// must run in `evcxr`.
pub(super) fn classify_rust_cell(
    body: &str,
    env_crates: &HashSet<String>,
) -> Option<(RustCellKind, bool)> {
    if body.contains("stdin") || body.lines().any(evcxr_command) {
        return None;
    }
    let imports = crate::imports::imports("rust", body);
    let uses_env_crates = !imports.is_empty();
    if uses_env_crates
        && !imports
            .iter()
            .all(|n| n.pin.is_none() && env_crates.contains(&n.name))
    {
        return None;
    }
    let tree = syntax_tree("rs", body)?;
    let root = tree.root_node();
    let has_error = root.has_error();

    if !has_error {
        let mut cursor = root.walk();
        let all_comments = root
            .children(&mut cursor)
            .all(|c| matches!(c.kind(), "line_comment" | "block_comment"));
        if all_comments {
            return Some((RustCellKind::NoOp, false));
        }
    }

    let mut found_main = None;
    let mut has_non_item = false;
    let mut has_real_stmt = false;
    let mut has_wildcard_use = false;

    for node in root.named_children(&mut tree.walk()) {
        match node.kind() {
            "line_comment" | "block_comment" => continue,
            "function_item" => {
                if let Some(m) = main_invocation(node, body) {
                    found_main = Some(m);
                }
            }
            "use_declaration" => {
                if body[node.byte_range()].contains('*') {
                    has_wildcard_use = true;
                }
            }
            "empty_statement" | "ERROR" => {}
            kind if is_item_kind(kind) => {}
            "expression_statement" => {
                has_non_item = true;
                if body[node.byte_range()].trim() != "__;" {
                    has_real_stmt = true;
                }
            }
            _ => {
                has_non_item = true;
                has_real_stmt = true;
            }
        }
    }

    let has_inner_attr = body.contains("#![");
    let has_crate_or_super = body.contains("crate::") || body.contains("super::");
    let has_asm = body.contains("asm!") || body.contains("global_asm!");
    let has_inner_doc = body.contains("//!") || body.contains("/*!");

    if let Some((invoke, vis_range)) = found_main
        && !has_real_stmt
    {
        return Some((
            RustCellKind::Main {
                invoke,
                vis_range,
                needs_isolated_check: has_inner_attr || has_crate_or_super,
                has_asm,
                has_syntax_error: has_error,
            },
            uses_env_crates,
        ));
    }

    if !has_non_item && !has_error {
        return Some((
            RustCellKind::ItemsOnly {
                needs_isolated_check: has_inner_attr || has_crate_or_super || has_inner_doc,
                has_asm,
                has_syntax_error: false,
                has_wildcard_use,
            },
            uses_env_crates,
        ));
    }

    // Re-parse inside a function body so valid statement/expression snippets
    // (`let x = 1;`, `1 + 2`) are distinguished from genuine syntax errors.
    let wrapped = format!("fn __() {{\n{body}\n}}");
    let wrapped_tree = syntax_tree("rs", &wrapped)?;
    let wrapped_root = wrapped_tree.root_node();
    let wrapped_has_error = wrapped_root.has_error();

    if !wrapped_has_error {
        if has_inner_attr || has_crate_or_super || has_inner_doc || has_wildcard_use {
            return None;
        }
        let fn_node = wrapped_root.named_child(0)?;
        let block = fn_node.child_by_field_name("body")?;
        let mut cursor = block.walk();
        let last = block
            .named_children(&mut cursor)
            .filter(|c| !matches!(c.kind(), "line_comment" | "block_comment"))
            .last();
        if last.is_none_or(|n| ends_without_display_value(n, &wrapped)) {
            return Some((
                RustCellKind::Statements {
                    has_asm,
                    has_syntax_error: false,
                },
                uses_env_crates,
            ));
        }
        // Trailing display expression (e.g. `1 + 2`) must run in `evcxr`.
        return None;
    }

    // Genuine syntax error both at crate root and inside a function body.
    if !has_non_item || body.contains("fn main(") {
        return Some((
            RustCellKind::ItemsOnly {
                needs_isolated_check: has_inner_attr || has_crate_or_super || has_inner_doc,
                has_asm,
                has_syntax_error: true,
                has_wildcard_use: true,
            },
            uses_env_crates,
        ));
    }

    if has_inner_attr || has_crate_or_super || has_inner_doc || has_wildcard_use {
        return None;
    }

    Some((
        RustCellKind::Statements {
            has_asm,
            has_syntax_error: true,
        },
        uses_env_crates,
    ))
}

pub(super) fn wrap_rust_program(code: &str) -> Option<String> {
    rust_main(code).map(|invoke| format!("{{\n{code}\n{invoke}\n}};"))
}

fn main_invocation(
    node: tree_sitter::Node<'_>,
    code: &str,
) -> Option<(&'static str, Option<Range<usize>>)> {
    let is_main = node
        .child_by_field_name("name")
        .is_some_and(|n| &code[n.byte_range()] == "main");
    let has_params = node
        .child_by_field_name("parameters")
        .is_some_and(|p| p.named_child_count() > 0);
    if !is_main || has_params {
        return None;
    }
    let mut cursor = node.walk();
    if node
        .named_children(&mut cursor)
        .any(|c| c.kind() == "function_modifiers" && code[c.byte_range()].contains("async"))
    {
        return None;
    }
    let vis_range = {
        let mut cursor = node.walk();
        match node
            .named_children(&mut cursor)
            .find(|c| c.kind() == "visibility_modifier")
        {
            Some(v) if code[v.byte_range()].trim() == "pub" => None,
            Some(v) => Some(v.byte_range()),
            None => Some(node.start_byte()..node.start_byte()),
        }
    };
    let ret = node
        .child_by_field_name("return_type")
        .map(|n| code[n.byte_range()].trim());
    let invoke = match ret {
        None | Some("()") => "main();",
        Some(ty) if ty.contains("Result") => "main().unwrap();",
        Some(_) => "let _ = main();",
    };
    Some((invoke, vis_range))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wrap_rust_program_invokes_standalone_main_only() {
        let simple = "fn main() {\n    println!(\"Success!\");\n}";
        assert_eq!(
            wrap_rust_program(simple).as_deref(),
            Some("{\nfn main() {\n    println!(\"Success!\");\n}\nmain();\n};")
        );

        let result_main = "fn main() -> Result<(), Box<dyn std::error::Error>> {\n    Ok(())\n}";
        assert!(
            wrap_rust_program(result_main).is_some_and(|w| w.ends_with("\nmain().unwrap();\n};"))
        );

        let exit_code =
            "fn main() -> std::process::ExitCode {\n    std::process::ExitCode::SUCCESS\n}";
        assert!(wrap_rust_program(exit_code).is_some_and(|w| w.ends_with("\nlet _ = main();\n};")));

        // Already has top-level executable code, helper-only cell, or main with params.
        assert_eq!(wrap_rust_program("fn main() {}\nmain();"), None);
        assert_eq!(wrap_rust_program("fn helper() -> i32 { 1 }"), None);
        assert_eq!(wrap_rust_program("let x = 1;\nprintln!(\"{x}\");"), None);
        assert_eq!(wrap_rust_program("fn main(x: i32) { let _ = x; }"), None);
    }
}
