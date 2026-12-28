// Press Cmd+R in Orchid to run TypeScript (with Bun/Node/Deno/tsx) or inspect syntax highlighting.

interface VaultFormat {
  extension: string;
  category: "note" | "notebook" | "typeset" | "data" | "media";
  searchable: boolean;
}

const formats: VaultFormat[] = [
  { extension: ".md", category: "note", searchable: true },
  { extension: ".notebook", category: "notebook", searchable: true },
  { extension: ".typ", category: "typeset", searchable: true },
  { extension: ".parquet", category: "data", searchable: false },
];

for (const fmt of formats) {
  console.log(`${fmt.extension.padEnd(10)} | ${fmt.category.padEnd(8)} | searchable=${fmt.searchable}`);
}
