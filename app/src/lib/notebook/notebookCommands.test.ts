import { describe, expect, test, vi } from "vitest";
import { openApp } from "../test-utils";

const PLUTO = "### A Pluto.jl notebook ###\n# v0.19.46\n\n# ╔═╡ a1\nx = 1\n\n# ╔═╡ Cell order:\n# ╠═a1\n";

describe("notebook commands", () => {
  test("New notebook asks for a language, then makes and opens one to be named", async () => {
    const { app, backend } = await openApp({});
    await app.runCommand("new-notebook");
    expect(app.ui.overlay).toEqual({ kind: "notebook-language", folder: "" });
    app.closeOverlay();
    await app.newNotebook("", "julia");
    expect((await backend.readNote("Untitled.notebook")).text).toBe("\n```julia\n\n```\n");
    expect(app.workspace.activePath).toBe("Untitled.notebook");
    expect(app.ui.editTitle?.path).toBe("Untitled.notebook");
    await app.newNotebook("", "r");
    expect(app.vault.has("Untitled 1.notebook")).toBe(true);
  });

  test("changing a notebook's language rewrites its frontmatter and cells", async () => {
    const { app } = await openApp({ "s.notebook": "---\nlanguage: python\n---\n\n```python\nx = 1\n```\n" });
    app.open("s.notebook");
    await app.docs.get("s.notebook").load();
    app.chooseLanguageFor("s.notebook");
    expect(app.ui.overlay).toEqual({ kind: "notebook-language", path: "s.notebook" });
    app.setNotebookLanguage("s.notebook", "r");
    expect(app.docs.openText("s.notebook")).toBe("---\nlanguage: r\n---\n\n```r\nx = 1\n```\n");
  });

  test("a Pluto notebook imports beside itself, and a julia notebook exports", async () => {
    const { app, backend } = await openApp({ "m/Sums.jl": PLUTO, "m/plain.jl": "x = 1" });
    app.open("m/Sums.jl");
    await app.runCommand("import-pluto");
    expect((await backend.readNote("m/Sums.notebook")).text).toBe("```julia\nx = 1\n```\n");
    expect(app.workspace.activePath).toBe("m/Sums.notebook");
    await app.runCommand("export-pluto");
    // Sums.jl is taken.
    expect((await backend.readNote("m/Sums 1.jl")).text).toContain("### A Pluto.jl notebook ###");
    expect((await backend.readNote("m/Sums 1.jl")).text).toContain("\nx = 1\n");

    app.open("m/plain.jl");
    await app.runCommand("import-pluto");
    expect(app.ui.notice?.text).toBe("Open a Pluto notebook to import it");
  });

  test("a Typst or LaTeX file exports as a PDF beside it, replacing the last", async () => {
    const { app, backend } = await openApp({ "cv/cv.typ": "= Harry\n#pagebreak()\nPage two", "a.tex": "#panic(", "n.md": "" });
    app.open("cv/cv.typ");
    await app.runCommand("export-pdf");
    expect(new TextDecoder().decode(backend.bytesOf("cv/cv.pdf"))).toContain("Page two");
    expect(app.ui.notice?.text).toBe("Exported cv.pdf");
    backend.externalWrite("cv/cv.typ", "= Harry Bond");
    await app.runCommand("export-pdf");
    expect(new TextDecoder().decode(backend.bytesOf("cv/cv.pdf"))).toContain("Harry Bond");
    expect(app.vault.has("cv/cv 1.pdf")).toBe(false);

    app.open("a.tex");
    await app.runCommand("export-pdf");
    expect(app.ui.notice?.text).toBe("Couldn't export: panicked");
    app.open("n.md");
    expect(app.paletteCommands().map((c) => c.id)).not.toContain("export-pdf");
  });

  test("an HTML file exports as a PDF beside it, printed as saved, replacing the last", async () => {
    const { app, backend } = await openApp({ "cv/CV.html": "<h1>Harry</h1>", "cv/CV.pdf": "old" });
    app.open("cv/CV.html");
    expect(app.paletteCommands().map((c) => c.id)).toContain("export-pdf");
    await app.runCommand("export-pdf");
    expect(new TextDecoder().decode(backend.bytesOf("cv/CV.pdf"))).toContain("<h1>Harry</h1>");
    expect(app.ui.notice?.text).toBe("Exported CV.pdf");
    vi.spyOn(backend, "printPage").mockRejectedValueOnce(new Error("Export as PDF needs Google Chrome"));
    await app.runCommand("export-pdf");
    expect(app.ui.notice?.text).toBe("Couldn't export: Export as PDF needs Google Chrome");

    // What's typed couldn't be saved: the page on disk isn't printed instead.
    const doc = app.docs.get("cv/CV.html");
    await doc.load();
    let text = doc.loadedText;
    app.docs.attach("cv/CV.html", { getText: () => text, replace: (t) => { text = t; } });
    text = "<h1>Harry Bond</h1>";
    app.docs.changed("cv/CV.html");
    backend.failWrites = true;
    const printed = vi.spyOn(backend, "printPage");
    printed.mockClear();
    await app.runCommand("export-pdf");
    expect(app.ui.notice?.text).toBe("Couldn't export: “CV.html” couldn't be saved");
    expect(printed).not.toHaveBeenCalled();
  });

  test("only julia notebooks export to Pluto", async () => {
    const { app } = await openApp({ "p.notebook": "---\nlanguage: python\n---\n" });
    app.open("p.notebook");
    await app.runCommand("export-pluto");
    expect(app.ui.notice?.text).toBe("Only Julia notebooks export to Pluto");
  });
});
