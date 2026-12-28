//! House spacing between sibling statements after native formatting.
use orchid_cells::syntax_tree;
use std::borrow::Cow;
use std::collections::HashMap;
use tree_sitter::{Node, Tree};

#[derive(Clone, Copy, PartialEq, Eq)]
enum Kind {
    Comment,
    Definition,
    Import,
    Compound,
    Clause,
    Docstring,
    LineMagic,
    CellMagic,
    Simple,
}

struct Item {
    kind: Kind,
    start_row: usize,
    end_row: usize,
}

fn is_docstring_node(node: tree_sitter::Node<'_>) -> bool {
    node.kind() == "expression_statement"
        && node.named_child_count() == 1
        && node.named_child(0).is_some_and(|c| c.kind() == "string")
}

fn classify_py_node(node: Node<'_>, can_be_docstring: bool, line: &str) -> Kind {
    let trimmed = line.trim_start();
    if trimmed.starts_with("%%") {
        return Kind::CellMagic;
    }
    if trimmed.starts_with('%') {
        return Kind::LineMagic;
    }
    match node.kind() {
        "comment" => Kind::Comment,
        "function_definition" | "class_definition" | "decorated_definition" => Kind::Definition,
        "import_statement" | "import_from_statement" | "future_import_statement" => Kind::Import,
        "if_statement" | "for_statement" | "while_statement" | "with_statement"
        | "try_statement" | "match_statement" => Kind::Compound,
        "case_clause" => Kind::Clause,
        _ if can_be_docstring && is_docstring_node(node) => Kind::Docstring,
        _ => Kind::Simple,
    }
}

fn collect(
    node: tree_sitter::Node<'_>,
    ext: &str,
    lines: &[&str],
    gaps: &mut HashMap<usize, (usize, usize)>,
    items: &mut Vec<Item>,
) {
    items.clear();
    let docstring_container = ext == "py"
        && (node.kind() == "module"
            || node
                .parent()
                .is_some_and(|p| matches!(p.kind(), "function_definition" | "class_definition")));
    let mut seen_stmt = false;
    let mut cursor = node.walk();
    for child in node.named_children(&mut cursor) {
        let start_row = child.start_position().row;
        let end = child.end_position();
        let end_row = end
            .row
            .saturating_sub(usize::from(end.column == 0 && end.row > start_row));
        if ext == "jl" && julia_header(node, child) {
            continue;
        }
        // Skip inline trailing comments (or semicolon-separated statements)
        // that sit on the same line as the previous item, and keep
        // backslash-continued magic lines grouped as one item.
        if let Some(prev) = items.last_mut()
            && (start_row <= prev.end_row
                || (matches!(prev.kind, Kind::LineMagic | Kind::CellMagic)
                    && start_row == prev.end_row + 1
                    && lines
                        .get(prev.end_row)
                        .is_some_and(|l| l.trim_end().ends_with('\\'))))
        {
            if end_row > prev.end_row {
                prev.end_row = end_row;
            }
            continue;
        }
        if matches!(ext, "c" | "cpp")
            && child.kind() == "comment"
            && lines[start_row].trim() == super::c::CELL_END
        {
            continue;
        }
        let kind = if ext == "py" {
            classify_py_node(child, docstring_container && !seen_stmt, lines[start_row])
        } else {
            classify(child, ext)
        };
        if kind != Kind::Comment {
            seen_stmt = true;
        }
        items.push(Item {
            kind,
            start_row,
            end_row,
        });
    }

    if matches!(
        node.kind(),
        "block" | "statement_block" | "compound_statement" | "braced_expression"
    ) && !matches!(ext, "py" | "jl")
        && let (Some(first), Some(last)) = (items.first(), items.last())
    {
        for (start, end) in [
            (node.start_position().row, first.start_row),
            (last.end_row, node.end_position().row),
        ] {
            if end > start + 1
                && lines[start + 1..end]
                    .iter()
                    .all(|line| line.trim().is_empty())
            {
                gaps.insert(start, (end, 0));
            }
        }
    }

    // Between members, adjust definition boundaries only. Field groups
    // and access sections belong to the native formatter.
    let members = matches!(node.kind(), "class_body" | "field_declaration_list")
        || ext == "rs" && node.kind() != "block";

    // Walk backwards so a run of leading comments takes one pass.
    let mut attached = None;
    for [prev, next] in items.array_windows().rev() {
        if next.kind != Kind::Comment {
            attached = Some(next.kind);
        }
        if prev.kind == Kind::Comment && next.start_row != prev.end_row + 1 {
            attached = None;
        }
        let actual = next.start_row - prev.end_row - 1;
        let desired = if ext == "rs" && prev.kind == Kind::Import {
            attached.filter(|kind| *kind != Kind::Import).map(|_| 1)
        } else if actual == 0 && ext != "py" && definition_boundary(prev.kind, attached) {
            Some(1)
        } else if members {
            None
        } else {
            statement_gap(prev.kind, next.kind, attached, actual)
        };

        if let Some(desired) = desired
            && desired != actual
            && (prev.end_row + 1..next.start_row)
                .all(|r| lines.get(r).is_some_and(|l| l.trim().is_empty()))
        {
            gaps.insert(prev.end_row, (next.start_row, desired));
        }
    }
}

// Insert missing separation before leading comments, never inside them.
// Ruff handles Python definitions itself, including compact stub signatures.
fn definition_boundary(prev: Kind, attached: Option<Kind>) -> bool {
    match (prev, attached) {
        (Kind::Comment | Kind::Clause, _) | (_, None | Some(Kind::Clause)) => false,
        (Kind::Definition, _) | (_, Some(Kind::Definition)) => true,
        _ => false,
    }
}

fn statement_gap(prev: Kind, next: Kind, attached: Option<Kind>, actual: usize) -> Option<usize> {
    use Kind::*;
    match (prev, next) {
        (CellMagic, _) => Some(1),
        (LineMagic, LineMagic) => Some(0),
        (LineMagic, Definition | Clause) => (actual == 0).then_some(1),
        (LineMagic, _) => Some(1),
        (Comment | Definition | Clause, _) | (_, Definition | Clause) => None,
        (_, Comment) if matches!(attached, Some(Definition | Clause)) => None,
        (_, Comment) => (prev == Compound || attached == Some(Compound)).then_some(1),
        (Docstring, _) => None,
        (Compound, _) | (_, Compound) => Some(1),
        (Import, _) | (_, Import) => None,
        _ => Some(0),
    }
}

/// Cell magics whose body is Python, as Ruff reads them.
const PYTHON_CELL_MAGICS: &[&str] = &[
    "capture", "debug", "prun", "pypy", "python", "python3", "time", "timeit",
];

/// If `lines` begins (after any blank or `#` label lines) with a `%%magic`
/// directive, returns `(header_end_row, magic_name)`.
fn cell_magic_header_end<'a>(lines: &[&'a str]) -> Option<(usize, &'a str)> {
    let start = lines
        .iter()
        .position(|l| !l.trim().is_empty() && !l.trim_start().starts_with('#'))?;
    let rest = lines[start].trim_start().strip_prefix("%%")?;
    let name = rest.split_whitespace().next().unwrap_or("");
    let mut end = start;
    while end + 1 < lines.len() && lines[end].trim_end().ends_with('\\') {
        end += 1;
    }
    Some((end, name))
}

fn apply_blank_line_gaps(
    code: &str,
    lines: &[&str],
    gaps: &HashMap<usize, (usize, usize)>,
    has_trailing_newline: bool,
) -> Option<String> {
    if gaps.is_empty() {
        return None;
    }
    let mut out = String::with_capacity(code.len() + gaps.len());
    let mut row = 0;
    while row < lines.len() {
        if row > 0 {
            out.push('\n');
        }
        out.push_str(lines[row]);
        if let Some(&(next_row, desired)) = gaps.get(&row) {
            for _ in 0..desired {
                out.push('\n');
            }
            row = next_row;
        } else {
            row += 1;
        }
    }
    if has_trailing_newline {
        out.push('\n');
    }
    Some(out)
}

/// `code` with each of IPython's lines (`%time f()`, `!ls`, `files = !ls`,
/// `len?`) read as `pass`, line for line, so the rest parses. None under a
/// cell magic whose body isn't Python (`%%bash`).
fn without_ipython(code: &str) -> Option<String> {
    if let Some(magic) = code.trim_start().strip_prefix("%%") {
        let name = magic.split_whitespace().next().unwrap_or("");
        if !PYTHON_CELL_MAGICS.contains(&name) {
            return None;
        }
    }
    // The indent of a command still going, its line having ended in `\`.
    let mut carried: Option<&str> = None;
    let lines: Vec<Cow<str>> = code
        .split('\n')
        .map(|line| {
            let t = line.trim();
            let command = carried.is_some() || super::python::magic_line(t);
            if !command {
                return Cow::Borrowed(line);
            }
            let indent = carried.unwrap_or(&line[..line.len() - line.trim_start().len()]);
            carried = t.ends_with('\\').then_some(indent);
            Cow::Owned(format!("{indent}pass"))
        })
        .collect();
    Some(lines.join("\n"))
}

pub(super) fn normalize(ext: &str, code: String) -> String {
    changes(ext, &code).unwrap_or(code)
}

fn changes(ext: &str, code: &str) -> Option<String> {
    if !code.contains('\n') {
        return None;
    }
    let has_trailing_newline = code.ends_with('\n');
    let mut lines: Vec<&str> = code.split('\n').collect();
    if has_trailing_newline {
        lines.pop();
    }
    let mut gaps = HashMap::new();
    if ext == "py"
        && let Some((magic_end, name)) = cell_magic_header_end(&lines)
    {
        let mut body = magic_end + 1..lines.len();
        if let Some(body_row) = body.find(|&r| !lines[r].trim().is_empty())
            && body_row - magic_end - 1 != 1
        {
            gaps.insert(magic_end, (body_row, 1));
        }
        if !PYTHON_CELL_MAGICS.contains(&name) {
            return apply_blank_line_gaps(code, &lines, &gaps, has_trailing_newline);
        }
    }
    let mut source = Cow::Borrowed(code);
    // Go needs a line terminator after a bare statement in a cell.
    if ext == "go" && !has_trailing_newline {
        source.to_mut().push('\n');
    }
    let mut tree = parse(ext, &source);
    if tree.is_none()
        && ext == "py"
        && let Some(masked) = without_ipython(code)
    {
        source = Cow::Owned(masked);
        tree = parse(ext, &source);
    }
    let Some(tree) = tree else {
        return apply_blank_line_gaps(code, &lines, &gaps, has_trailing_newline);
    };
    if has_format_directive(ext, &source, tree.root_node()) {
        return None;
    }
    let mut items = Vec::new();
    let mut cursor = tree.walk();
    loop {
        let node = cursor.node();
        let multiline = node.start_position().row < node.end_position().row;
        if multiline && container(ext, node.kind()) {
            collect(node, ext, &lines, &mut gaps, &mut items);
        }
        if multiline
            && !matches!(node.kind(), "token_tree" | "macro_definition" if ext == "rs")
            && cursor.goto_first_child()
        {
            continue;
        }
        while !cursor.goto_next_sibling() {
            if !cursor.goto_parent() {
                return apply_blank_line_gaps(code, &lines, &gaps, has_trailing_newline);
            }
        }
    }
}

fn has_format_directive(ext: &str, code: &str, root: Node<'_>) -> bool {
    let markers: &[&str] = match ext {
        "rs" => &["rustfmt::skip"],
        "py" => &[
            "fmt: off",
            "fmt: skip",
            "fmt:off",
            "fmt:skip",
            "yapf: disable",
        ],
        "jl" => &["runic: off", "! format: off"],
        "R" => &["fmt: skip", "fmt: off", "fmt: table"],
        "c" | "cpp" => &["clang-format off"],
        "ts" | "tsx" | "js" | "jsx" => &["deno-fmt-ignore"],
        _ => return false,
    };
    markers.iter().any(|marker| {
        code.match_indices(marker).any(|(start, _)| {
            root.descendant_for_byte_range(start, start + marker.len())
                .is_some_and(|node| {
                    matches!(node.kind(), "comment" | "line_comment" | "block_comment")
                        || ext == "rs" && node.kind() == "scoped_identifier"
                })
        })
    })
}

fn parse(ext: &str, code: &str) -> Option<Tree> {
    syntax_tree(ext, code).filter(|tree| !tree.root_node().has_error())
}

fn container(ext: &str, kind: &str) -> bool {
    match ext {
        "py" => matches!(kind, "module" | "block"),
        "rs" => matches!(kind, "source_file" | "declaration_list" | "block"),
        "R" => matches!(kind, "program" | "braced_expression"),
        "jl" => matches!(
            kind,
            "source_file"
                | "function_definition"
                | "macro_definition"
                | "compound_statement"
                | "if_statement"
                | "elseif_clause"
                | "else_clause"
                | "while_statement"
                | "for_statement"
                | "try_statement"
                | "catch_clause"
                | "finally_clause"
                | "let_statement"
                | "do_clause"
        ),
        "c" | "cpp" => matches!(
            kind,
            "translation_unit" | "compound_statement" | "field_declaration_list"
        ),
        "go" => matches!(kind, "source_file" | "block" | "statement_list"),
        _ => matches!(kind, "program" | "statement_block" | "class_body"),
    }
}

// Julia puts signatures, conditions and bindings beside the body statements.
fn julia_header(parent: Node<'_>, child: Node<'_>) -> bool {
    matches!(
        child.kind(),
        "signature" | "for_binding" | "let_binding" | "argument_list"
    ) || matches!(
        parent.kind(),
        "if_statement" | "elseif_clause" | "while_statement"
    ) && parent.child_by_field_name("condition") == Some(child)
        || matches!(parent.kind(), "let_statement" | "catch_clause")
            && child.start_position().row == parent.start_position().row
}

fn has_multiline_braces(statement: Node<'_>) -> bool {
    let mut cursor = statement.walk();
    loop {
        let node = cursor.node();
        if node.kind() == "{" {
            return true;
        }
        if node.start_position().row < node.end_position().row
            && node.kind() != "token_tree"
            && cursor.goto_first_child()
        {
            continue;
        }
        while !cursor.goto_next_sibling() {
            if !cursor.goto_parent() {
                return false;
            }
        }
    }
}

fn classify(node: Node<'_>, ext: &str) -> Kind {
    let kind = if node.kind() == "expression_statement" {
        node.named_child(0)
            .map_or(node.kind(), |child| child.kind())
    } else {
        node.kind()
    };
    match kind {
        "comment" | "line_comment" | "block_comment" | "attribute_item" | "decorator" => {
            Kind::Comment
        }
        "string_literal" | "prefixed_string_literal" if ext == "jl" => Kind::Comment,
        "export_statement" => match node.child_by_field_name("declaration") {
            Some(declaration) => classify(declaration, ext),
            None => Kind::Clause,
        },
        "for_expression"
        | "while_expression"
        | "loop_expression"
        | "match_expression"
        | "if_expression"
        | "if_statement"
        | "for_statement"
        | "while_statement"
        | "repeat_statement"
        | "for_in_statement"
        | "for_range_loop"
        | "do_statement"
        | "switch_statement"
        | "try_statement"
        | "try_block"
        | "type_switch_statement"
        | "expression_switch_statement"
        | "select_statement"
        | "with_statement"
        | "let_statement" => Kind::Compound,
        "import_statement" | "import_declaration" | "using_statement" | "use_declaration" => {
            Kind::Import
        }
        "function_item"
        | "method_declaration"
        | "function_declaration"
        | "function_definition"
        | "class_declaration"
        | "struct_item"
        | "enum_item"
        | "impl_item"
        | "trait_item"
        | "mod_item"
        | "macro_definition"
        | "method_definition"
        | "struct_definition"
        | "class_specifier"
        | "struct_specifier"
        | "generator_function_declaration"
        | "interface_declaration"
        | "type_alias_declaration" => Kind::Definition,
        "else_clause" | "elseif_clause" | "catch_clause" | "finally_clause" | "case_statement"
        | "labeled_statement" | "access_specifier" | "hash_bang_line" | "package_clause" => {
            Kind::Clause
        }
        k if k.starts_with("preproc_") => Kind::Clause,
        "binary_operator"
            if ext == "R"
                && node
                    .child_by_field_name("rhs")
                    .is_some_and(|rhs| rhs.kind() == "function_definition") =>
        {
            Kind::Definition
        }
        _ if ext == "rs" && has_multiline_braces(node) => Kind::Compound,
        _ => Kind::Simple,
    }
}
