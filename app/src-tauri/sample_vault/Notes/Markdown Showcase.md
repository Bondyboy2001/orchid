# Markdown Showcase

Orchid pairs a fast live-preview editor with Reading view (`⌘E`), Split view (`⌥⌘E`), and Raw view (`⇧⌘E`). Open the **Outline** panel (`⇧⌘I`) in the left sidebar to jump across headings, or fold sections with `⇧⌘[` and `⇧⌘]`.

## Inline Formatting & Annotations

You can combine **bold**, *italic*, ~~strikethrough~~, `inline code`, ==highlighted text==, and footnotes[^1].

%%This is a hidden Obsidian comment — visible while editing, hidden in Reading view.%%

> [!tip] Live Preview
> Markdown markers hide gracefully until your cursor enters them, keeping notes clean without losing plain-text control.

## Callouts

> [!example] Supported Callout Styles
> Orchid renders Obsidian callouts (`note`, `abstract`, `info`, `todo`, `tip`, `success`, `question`, `warning`, `failure`, `danger`, `bug`, `example`, `quote`) with themed icons and colors.

> [!warning] Caution
> Adding `-` after the type starts a callout folded. Click the header below to expand it.

> [!quote]- Foldable Quote (click to expand)
> "Simplicity is prerequisite for reliability." — Edsger W. Dijkstra

> [!success] Zero-Lock-In Storage
> Every note remains a standard `.md` file on disk—compatible with Git, iCloud, and Obsidian.

## Tables & Task Lists

| Feature | Shortcut | File Types |
| --- | --- | --- |
| Reading view | `⌘E` | `.md`, `.qmd`, `.Rmd` |
| Split view | `⌥⌘E` | Markdown notes |
| Run file | `⌘R` | `.py`, `.rs`, `.jl`, `.ts`, ... |
| Export PDF | Command Palette | `.typ`, `.tex`, `.html` |

- [x] GFM tables with inline math like $O(n \log n)$
- [x] Interactive checkboxes that toggle in place
- [ ] Try editing a table row and watching columns align

## Diagrams & Math

Inline math renders natively via MathML: $e^{i\pi} + 1 = 0$, and display equations stay centered:

$$
\int_{-\infty}^{\infty} e^{-x^2}\,dx = \sqrt{\pi}, \qquad \sum_{n=1}^{\infty} \frac{1}{n^2} = \frac{\pi^2}{6}
$$

Fenced `mermaid` blocks render directly inside the note:

```mermaid
flowchart LR
  Notes[Markdown Notes] --> Vault[Orchid Vault]
  Notebooks[Notebooks] --> Vault
  Typeset[Typst & LaTeX] --> Vault
  Data[CSV & Parquet] --> Vault
  Vault --> Search[Unified Search]
  Vault --> Copilot[AI Copilot]
```

## Code Blocks

Fenced code blocks get syntax highlighting and copy controls:

```rust
fn fibonacci(n: u64) -> u64 {
    let (mut a, mut b) = (0, 1);
    for _ in 0..n {
        (a, b) = (b, a + b);
    }
    a
}
```

## Embeds & Collapsible Sections

Images and even other notes can be embedded inline with `![[...]]`:

![[Media/Orchid Logo.png]]

<details>
<summary>Expandable HTML details block</summary>

Orchid also renders `<details>` blocks with full Markdown inside—like inline math $\nabla \cdot \mathbf{E} = \rho / \varepsilon_0$ or links to [[Notes/Shortcuts & Features]].

</details>

[^1]: Footnotes appear cleanly at the bottom of the note and link back to their reference.
