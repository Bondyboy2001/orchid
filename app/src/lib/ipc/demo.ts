/** Notes for the in-browser mock vault (dev server and UI tests). */
export const DEMO_VAULT: Record<string, string> = {
  "Welcome.md": `# Welcome to Orchid

Orchid opens your Obsidian vault as it is. Try:

- Link to another note: [[Ideas]] or [[Projects/Orchid Plan|the plan]]
- Embed an image: ![[assets/orchid.png]]
- ==Highlights== stand out
- [ ] A task to tick

Inline math $e^{i\\pi} + 1 = 0$ and code \`let x = 1\`.
`,
  "Ideas.md": "# Ideas\n\nSome thoughts that link back to [[Welcome]].\n",
  "Projects/Orchid Plan.md": "# Orchid Plan\n\n## Goals\n\nFast, native-feeling notes.\n",
  "assets/orchid.png": "",
};
