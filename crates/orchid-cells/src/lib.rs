//! What a notebook cell defines and what it uses, for reactive runs: a
//! cell re-runs when a cell whose names it uses runs. Names come from the
//! cell's own syntax tree (tree-sitter), never from running it, so this is
//! quick (microseconds a cell) and works while the kernel is busy.
//!
//! Like Pluto: only names the cell binds at its top level are definitions;
//! function parameters, locals, loop and comprehension variables are not,
//! nor are they uses. Field and keyword-argument names are not uses either.

use std::borrow::Cow;
use std::cell::RefCell;
use std::collections::{BTreeSet, HashSet};

use serde::Serialize;
use tree_sitter::{Node, Parser, Tree};

mod julia;
mod python;
mod r;
mod rust;
#[cfg(test)]
mod tests;
mod typescript;

/// The names a cell defines and uses.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub struct Symbols {
    /// Bound at the cell's top level, sorted.
    pub defines: Vec<String>,
    /// Read from outside the cell (its own definitions left out), sorted.
    pub uses: Vec<String>,
    /// It imports or loads a package (`import`, `using`, `library`): cells
    /// below it may use names it brings in that no analysis can see.
    pub imports: bool,
    /// It brings names into scope blindly (`from m import *`, `library()`,
    /// `using Foo`, `include()`, `use m::*`), so later cells with
    /// unresolved non-builtin names depend on it.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    #[cfg_attr(feature = "ts", ts(as = "Option<bool>", optional))]
    pub open_import: bool,
    /// Names in `uses` that are standard language builtins: they stay in
    /// `uses` so shadowing them still links, but don't count as unresolved
    /// for `open_import` invalidation.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[cfg_attr(feature = "ts", ts(as = "Option<Vec<String>>", optional))]
    pub builtins: Vec<String>,
    /// Module name segments imported by the cell (Python `import`/`from`),
    /// sorted and deduplicated, for AST-accurate `%%writefile` edges.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[cfg_attr(feature = "ts", ts(as = "Option<Vec<String>>", optional))]
    pub imported_modules: Vec<String>,
}

struct LangSpec {
    /// What `syntax_tree` parses it as.
    ext: &'static str,
    visit: fn(&mut Walker, Node),
    is_builtin: fn(&str) -> bool,
}

fn no_builtins(_name: &str) -> bool {
    false
}

fn lang_spec(language: &str) -> Option<LangSpec> {
    Some(match language {
        "python" => LangSpec {
            ext: "py",
            visit: python::visit,
            is_builtin: python::is_builtin,
        },
        "julia" => LangSpec {
            ext: "jl",
            visit: julia::visit,
            is_builtin: julia::is_builtin,
        },
        "r" => LangSpec {
            ext: "R",
            visit: r::visit,
            is_builtin: r::is_builtin,
        },
        "rust" => LangSpec {
            ext: "rs",
            visit: rust::visit,
            is_builtin: no_builtins,
        },
        "typescript" | "javascript" => LangSpec {
            ext: "ts",
            visit: typescript::visit,
            is_builtin: no_builtins,
        },
        _ => return None,
    })
}

/// `code`'s syntax tree, by its language's file extension; None for one
/// without a grammar here.
pub fn syntax_tree(ext: &str, code: &str) -> Option<Tree> {
    let grammar = match ext {
        "py" => tree_sitter_python::LANGUAGE,
        "rs" => tree_sitter_rust::LANGUAGE,
        "R" => tree_sitter_r::LANGUAGE,
        "jl" => tree_sitter_julia::LANGUAGE,
        "c" => tree_sitter_c::LANGUAGE,
        "cpp" => tree_sitter_cpp::LANGUAGE,
        "go" => tree_sitter_go::LANGUAGE,
        "js" | "jsx" => tree_sitter_javascript::LANGUAGE,
        "tsx" => tree_sitter_typescript::LANGUAGE_TSX,
        "ts" => tree_sitter_typescript::LANGUAGE_TYPESCRIPT,
        _ => return None,
    };
    thread_local! {
        static PARSER: RefCell<Parser> = RefCell::new(Parser::new());
    }
    PARSER.with_borrow_mut(|parser| {
        let language = grammar.into();
        if parser.language().as_deref() != Some(&language) {
            parser.set_language(&language).ok()?;
        }
        parser.parse(code, None)
    })
}

/// What `code` (a cell in `language`, as the kernel table names languages)
/// defines and uses; None for a language Orchid can't analyse.
pub fn analyze(language: &str, code: &str) -> Option<Symbols> {
    let spec = lang_spec(language)?;
    let tree = syntax_tree(spec.ext, code)?;
    let mut w = Walker::new(code);
    (spec.visit)(&mut w, tree.root_node());
    Some(w.finish(spec.is_builtin))
}

/// Byte ranges `(start, end)` of Python string literals in `code`, sorted in
/// source order. Used by orchid-run's `imports` to ignore `import`/`from` text
/// inside docstrings and multiline strings while tolerating IPython magics.
pub fn python_string_ranges(code: &str) -> Vec<(usize, usize)> {
    let Some(tree) = syntax_tree("py", code) else {
        return Vec::new();
    };
    let mut ranges = Vec::new();
    let mut stack = vec![tree.root_node()];
    while let Some(node) = stack.pop() {
        if node.kind() == "string" {
            ranges.push((node.start_byte(), node.end_byte()));
            continue;
        }
        let mut cursor = node.walk();
        for child in node.named_children(&mut cursor) {
            stack.push(child);
        }
    }
    ranges.sort_unstable_by_key(|&(start, _)| start);
    ranges
}

/// `analyze` for each of a notebook's `codes`, spread over the cores for
/// larger notebooks: a reactive run's first ⇧↵ waits on every cell's.
pub fn analyze_all(language: &str, codes: &[String]) -> Vec<Option<Symbols>> {
    // Below this threshold, Rayon dispatch overhead exceeds a few microsecond parses.
    if codes.len() < 8 {
        return codes.iter().map(|code| analyze(language, code)).collect();
    }
    use rayon::prelude::*;
    codes
        .par_iter()
        .map(|code| analyze(language, code))
        .collect()
}

/// Walks one cell's tree, keeping the scopes it is inside.
pub(crate) struct Walker<'s> {
    src: &'s str,
    /// Local scopes, innermost last; empty at the cell's top level.
    scopes: Vec<Scope<'s>>,
    defines: BTreeSet<Cow<'s, str>>,
    /// Reads at top level before the name is defined in this cell (e.g. `x = x + 1`).
    immediate_uses: BTreeSet<Cow<'s, str>>,
    /// Reads inside nested scopes (functions, classes, loops), filtered against `defines` at finish.
    deferred_uses: BTreeSet<Cow<'s, str>>,
    imports: bool,
    open_import: bool,
    imported_modules: BTreeSet<Cow<'s, str>>,
}

struct Scope<'s> {
    names: HashSet<Cow<'s, str>>,
    /// Holds only names bound to it directly (a loop's variable); other
    /// bindings inside go to the scope around it.
    transparent: bool,
}

impl<'s> Walker<'s> {
    fn new(src: &'s str) -> Walker<'s> {
        Walker {
            src,
            scopes: Vec::new(),
            defines: BTreeSet::new(),
            immediate_uses: BTreeSet::new(),
            deferred_uses: BTreeSet::new(),
            imports: false,
            open_import: false,
            imported_modules: BTreeSet::new(),
        }
    }

    fn finish(self, is_builtin: fn(&str) -> bool) -> Symbols {
        let defines = self.defines;
        let mut uses = self.immediate_uses;
        for u in self.deferred_uses {
            if !defines.contains(&u) {
                uses.insert(u);
            }
        }
        let builtins: Vec<String> = uses
            .iter()
            .filter(|u| is_builtin(u.as_ref()))
            .map(|u| u.as_ref().to_string())
            .collect();
        Symbols {
            defines: defines.into_iter().map(Cow::into_owned).collect(),
            uses: uses.into_iter().map(Cow::into_owned).collect(),
            imports: self.imports,
            open_import: self.open_import,
            builtins,
            imported_modules: self
                .imported_modules
                .into_iter()
                .map(Cow::into_owned)
                .collect(),
        }
    }

    pub(crate) fn text(&self, n: Node) -> &'s str {
        &self.src[n.byte_range()]
    }

    pub(crate) fn imports(&mut self) {
        self.imports = true;
    }

    pub(crate) fn open_import(&mut self) {
        self.imports = true;
        self.open_import = true;
    }

    pub(crate) fn import_module(&mut self, name: &'s str) {
        if !name.is_empty() && !self.imported_modules.contains(name) {
            self.imported_modules.insert(Cow::Borrowed(name));
        }
    }

    /// Enter a local scope (a function, a comprehension, a block).
    pub(crate) fn push(&mut self) {
        self.scopes.push(Scope {
            names: HashSet::new(),
            transparent: false,
        });
    }

    /// Enter a scope for a loop's (or catch's, or match arm's) own variables.
    pub(crate) fn push_transparent(&mut self) {
        self.scopes.push(Scope {
            names: HashSet::new(),
            transparent: true,
        });
    }

    pub(crate) fn pop(&mut self) {
        self.scopes.pop();
    }

    /// An assignment or definition of `name`: in the innermost scope that
    /// takes bindings, or the cell's top level.
    pub(crate) fn bind(&mut self, name: &'s str) {
        self.bind_cow(Cow::Borrowed(name));
    }

    pub(crate) fn bind_cow(&mut self, name: Cow<'s, str>) {
        match self.scopes.iter_mut().rev().find(|s| !s.transparent) {
            Some(scope) => {
                if !scope.names.contains(name.as_ref()) {
                    scope.names.insert(name);
                }
            }
            None => {
                if !self.defines.contains(name.as_ref()) {
                    self.defines.insert(name);
                }
            }
        }
    }

    /// A variable of the innermost scope itself (a loop variable, a parameter).
    pub(crate) fn bind_here(&mut self, name: &'s str) {
        match self.scopes.last_mut() {
            Some(scope) => {
                if !scope.names.contains(name) {
                    scope.names.insert(Cow::Borrowed(name));
                }
            }
            None => {
                if !self.defines.contains(name) {
                    self.defines.insert(Cow::Borrowed(name));
                }
            }
        }
    }

    /// A read of `name`: a use unless a local scope around it binds it.
    pub(crate) fn reference(&mut self, name: &'s str) {
        self.reference_cow(Cow::Borrowed(name));
    }

    pub(crate) fn reference_owned(&mut self, name: String) {
        self.reference_cow(Cow::Owned(name));
    }

    fn reference_cow(&mut self, name: Cow<'s, str>) {
        if self.scopes.iter().any(|s| s.names.contains(name.as_ref())) {
            return;
        }
        if !self.scopes.iter().any(|s| !s.transparent) {
            if !self.defines.contains(name.as_ref()) && !self.immediate_uses.contains(name.as_ref())
            {
                self.immediate_uses.insert(name);
            }
        } else if !self.deferred_uses.contains(name.as_ref()) {
            self.deferred_uses.insert(name);
        }
    }

    /// Bind `name` at top level (ignoring all active scopes).
    pub(crate) fn bind_top(&mut self, name: &'s str) {
        if !self.defines.contains(name) {
            self.defines.insert(Cow::Borrowed(name));
        }
    }

    /// Bind `name` in the scope enclosing the innermost scope.
    pub(crate) fn bind_outer(&mut self, name: Cow<'s, str>) {
        let inner = self.scopes.pop();
        self.bind_cow(name);
        if let Some(inner) = inner {
            self.scopes.push(inner);
        }
    }

    pub(crate) fn visit_field(&mut self, n: Node, field: &str, visit: fn(&mut Walker, Node)) {
        if let Some(child) = n.child_by_field_name(field) {
            visit(self, child);
        }
    }

    pub(crate) fn bind_name(&mut self, n: Node) {
        if let Some(name) = n.child_by_field_name("name") {
            self.bind_node(name);
        }
    }

    pub(crate) fn reference_node(&mut self, n: Node) {
        let name = self.text(n);
        self.reference(name);
    }

    pub(crate) fn bind_node(&mut self, n: Node) {
        let name = self.text(n);
        self.bind(name);
    }

    pub(crate) fn bind_here_node(&mut self, n: Node) {
        let name = self.text(n);
        self.bind_here(name);
    }
}

/// Visit each of `n`'s named children without allocating a `Vec`.
pub(crate) fn each_child<'t>(n: Node<'t>, mut f: impl FnMut(Node<'t>)) {
    let mut cursor = n.walk();
    for child in n.named_children(&mut cursor) {
        f(child);
    }
}

/// `n`'s named children under field `field`.
pub(crate) fn each_field<'t>(n: Node<'t>, field: &str, mut f: impl FnMut(Node<'t>)) {
    let mut cursor = n.walk();
    for child in n.children_by_field_name(field, &mut cursor) {
        f(child);
    }
}
