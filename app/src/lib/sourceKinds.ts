// The kinds of source file "New source file" offers, in the order shown:
// each a language's name and the extension its file gets.
import { extensionOf } from "./paths";

interface SourceKind {
  name: string;
  ext: string;
}

export const SOURCE_KINDS: readonly SourceKind[] = [
  { name: "Python", ext: "py" },
  { name: "JavaScript", ext: "js" },
  { name: "TypeScript", ext: "ts" },
  { name: "HTML", ext: "html" },
  { name: "CSS", ext: "css" },
  { name: "JSON", ext: "json" },
  { name: "Julia", ext: "jl" },
  { name: "R", ext: "r" },
  { name: "Rust", ext: "rs" },
  { name: "C", ext: "c" },
  { name: "C++", ext: "cpp" },
  { name: "Go", ext: "go" },
  { name: "Java", ext: "java" },
  { name: "Kotlin", ext: "kt" },
  { name: "Scala", ext: "scala" },
  { name: "C#", ext: "cs" },
  { name: "Swift", ext: "swift" },
  { name: "Zig", ext: "zig" },
  { name: "Haskell", ext: "hs" },
  { name: "OCaml", ext: "ml" },
  { name: "Lean", ext: "lean" },
  { name: "MATLAB", ext: "m" },
  { name: "Stan", ext: "stan" },
  { name: "Ruby", ext: "rb" },
  { name: "PHP", ext: "php" },
  { name: "Lua", ext: "lua" },
  { name: "Shell", ext: "sh" },
  { name: "SQL", ext: "sql" },
  { name: "LaTeX", ext: "tex" },
  { name: "Typst", ext: "typ" },
  { name: "YAML", ext: "yaml" },
  { name: "TOML", ext: "toml" },
  { name: "Svelte", ext: "svelte" },
  { name: "Plain text", ext: "txt" },
];

/** What a new file starts with, and the line (0-based) its caret starts on. */
interface Starter {
  text: string;
  line: number;
}

/** By extension: kinds that don't run (or show) from an empty file, and
 *  Typst's page set up.
 *  The caret goes on the last blank line, the body's. */
const STARTERS: Record<string, string> = {
  c: "#include <stdio.h>\n\nint main(void) {\n    \n    return 0;\n}\n",
  cpp: "#include <iostream>\n\nint main() {\n    \n}\n",
  rs: "fn main() {\n    \n}\n",
  go: "package main\n\nfunc main() {\n\t\n}\n",
  java: "class Main {\n    public static void main(String[] args) {\n        \n    }\n}\n",
  kt: "fun main() {\n    \n}\n",
  scala: "@main def run(): Unit = {\n  \n}\n",
  zig: 'const std = @import("std");\n\npub fn main() void {\n    \n}\n',
  hs: "main :: IO ()\nmain = do\n  \n  return ()\n",
  stan: "data {\n}\n\nparameters {\n}\n\nmodel {\n  \n}\n",
  php: "<?php\n\n",
  html: '<!doctype html>\n<html lang="en">\n<head>\n  <meta charset="utf-8">\n  <title></title>\n</head>\n<body>\n  \n</body>\n</html>\n',
  typ: '#set page(paper: "a4")\n#set text(size: 11pt)\n\n',
  tex: "\\documentclass{article}\n\\usepackage{amsmath, amssymb}\n\n\\begin{document}\n\n\\end{document}\n",
};

const ALIASES: Record<string, string> = { cc: "cpp", cxx: "cpp", ltx: "tex" };

export function starter(path: string): Starter | null {
  const ext = extensionOf(path).slice(1).toLowerCase();
  const text = STARTERS[ALIASES[ext] ?? ext];
  return text === undefined ? null : { text, line: text.split("\n").slice(0, -1).map((l) => !l.trim()).lastIndexOf(true) };
}
