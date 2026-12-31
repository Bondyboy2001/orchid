import { expect, type Page, test } from "@playwright/test";
import { activeTab, DOC_END, fileText, openDemo, openNote, runCommand, tree } from "./helpers";

const FILE = "Spanish.language";
const HEAD = "Word\tTranslation\tExample\tNotes\tReviewed\tDue\tStability\tDifficulty\n";
const NOTE = `# El mercado

Los sábados Lucía se levanta de madrugada y camina
hasta el mercado. Las calles están **vacías**, con \`queso\`.

- Compra pan y queso en la [[Welcome]].
`;

const open = (page: Page, name: string) => tree(page).getByRole("button", { name, exact: true }).click();
const card = (page: Page) => page.locator(".word-card");

async function withFiles(page: Page, words = HEAD) {
  await openDemo(page);
  await page.evaluate(async ([note, words]) => {
    await window.__orchidMock!.createNote("El mercado.md", note);
    await window.__orchidMock!.createNote("Spanish.language", words);
  }, [NOTE, words] as const);
}

/** Click `word` in the note, as drawn. */
async function clickWord(page: Page, word: string, keys: string[] = []) {
  const at = await page.evaluate((word) => {
    const walker = document.createTreeWalker(document.querySelector(".cm-content")!, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const from = node.textContent!.indexOf(word);
      if (from < 0) continue;
      const range = document.createRange();
      range.setStart(node, from);
      range.setEnd(node, from + word.length);
      const box = range.getBoundingClientRect();
      return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
    }
    return null;
  }, word);
  for (const key of keys) await page.keyboard.down(key);
  await page.mouse.click(at!.x, at!.y);
  for (const key of keys) await page.keyboard.up(key);
}

/** The words marked in the note. */
const marked = (page: Page) => page.evaluate(() => [...(CSS.highlights.get("learning") ?? [])].map(String).sort());

test("a word clicked in a note is looked up, added, and marked from then on", async ({ page }) => {
  await withFiles(page);
  await openNote(page, "El mercado");
  // While it's edited a click only places the cursor.
  await clickWord(page, "madrugada");
  await expect(card(page)).toHaveCount(0);

  await page.keyboard.press("ControlOrMeta+e");
  await expect(page.locator(".cm-reading")).toBeVisible();
  await expect.poll(async () => {
    await clickWord(page, "madrugada");
    return card(page).count();
  }).toBe(1);
  await expect(card(page).getByRole("textbox", { name: "Translation" })).toHaveValue("early morning");
  // The sentence runs over two of the note's lines.
  await expect(card(page)).toContainText("Los sábados Lucía se levanta de madrugada y camina hasta el mercado. (es to en)");
  await card(page).getByRole("button", { name: "Add to Spanish" }).click();
  await expect(card(page).getByRole("button", { name: "Remove from Spanish" })).toBeVisible();
  await expect.poll(() => marked(page)).toEqual(["madrugada"]);
  await expect.poll(() => fileText(page, FILE)).toContain("madrugada\tearly morning\tLos sábados Lucía se levanta de madrugada y camina hasta el mercado.\n");
  await page.keyboard.press("Escape");
  await expect(card(page)).toHaveCount(0);

  // In bold, with its dictionary form as a note, and its meaning typed over.
  await clickWord(page, "vacías");
  const meaning = card(page).getByRole("textbox", { name: "Translation" });
  await expect(meaning).toHaveValue("deserted");
  await expect(card(page)).toContainText("Las calles están vacías");
  await meaning.fill("bare");
  await meaning.press("Enter");
  await expect.poll(() => fileText(page, FILE)).toMatch(/vacías\tbare\t[^\t]+\tvacío\n/);
  await expect.poll(() => marked(page)).toEqual(["madrugada", "vacías"]);

  await card(page).getByRole("button", { name: "Remove from Spanish" }).click();
  await expect.poll(() => marked(page)).toEqual(["madrugada"]);
  await page.locator(".toast").getByRole("button", { name: "Undo" }).click();
  await expect.poll(() => marked(page)).toEqual(["madrugada", "vacías"]);

  // Going to another view closes the card.
  await clickWord(page, "sábados");
  await expect(card(page)).toHaveCount(1);
  await page.keyboard.press("ControlOrMeta+e");
  await expect(card(page)).toHaveCount(0);
  await page.keyboard.press("ControlOrMeta+e");
  await expect(page.locator(".cm-reading")).toBeVisible();

  // A link still opens with ⌘, and a click elsewhere only closes the card.
  await page.mouse.click(5, 400);
  await expect(card(page)).toHaveCount(0);
  await clickWord(page, "Welcome", ["ControlOrMeta"]);
  await expect(activeTab(page)).toContainText("Welcome");
  await expect(card(page)).toHaveCount(0);
});

test("words selected in a note are looked up from its menu, and marked as a phrase", async ({ page }) => {
  await withFiles(page, `${HEAD}se levanta\tgets up\n`);
  await openNote(page, "El mercado");
  await page.keyboard.press("ControlOrMeta+e");
  await expect.poll(() => marked(page)).toEqual(["se levanta"]);
  await page.evaluate(() => {
    const line = [...document.querySelectorAll(".cm-line")].find((l) => l.textContent!.includes("de madrugada"))!;
    const node = [...line.childNodes].find((n) => n.textContent!.includes("de madrugada"))!;
    const text = node.nodeType === Node.TEXT_NODE ? node : node.firstChild!;
    const from = text.textContent!.indexOf("de madrugada");
    getSelection()!.setBaseAndExtent(text, from, text, from + "de madrugada".length);
  });
  await page.locator(".cm-line", { hasText: "de madrugada" }).click({ button: "right", position: { x: 300, y: 10 } });
  await page.getByRole("menuitem", { name: "Look up in Spanish" }).click();
  await expect(card(page)).toContainText("de madrugada");
  await expect(card(page)).toContainText("Los sábados Lucía");
});

test("a note in another language is left as it was", async ({ page }) => {
  await withFiles(page, `${HEAD}Welcome\tx\n`);
  await openNote(page, "Welcome");
  await page.keyboard.press("ControlOrMeta+e");
  await expect(page.locator(".cm-reading")).toBeVisible();
  await page.waitForTimeout(300);
  expect(await marked(page)).toEqual([]);
  expect(await page.evaluate(() => (window.__orchidMock as unknown as { translated: string[] }).translated)).toEqual([]);
});

test("a language is made from its name, and its words typed in a table", async ({ page }) => {
  await openDemo(page);
  await runCommand(page, "New language");
  await page.getByRole("textbox", { name: "Language" }).fill("spani");
  await page.keyboard.press("Enter");
  await expect(activeTab(page)).toContainText("Spanish");
  const grid = page.getByRole("grid");
  await expect(grid.getByRole("columnheader")).toHaveText(["", "Word", "Translation", "Example", "Notes"]);
  await grid.locator('td[data-row="0"][data-col="0"]').click();
  await page.keyboard.type("queso");
  await page.keyboard.press("Enter");
  // Its translation comes by itself.
  await expect(grid.locator('td[data-row="0"][data-col="1"]')).toHaveText("cheese");
  await expect.poll(() => fileText(page, FILE)).toContain("queso\tcheese");
  // The columns are fixed.
  await grid.getByRole("columnheader", { name: "Notes" }).dblclick();
  await expect(grid.getByRole("textbox")).toHaveCount(0);
  await grid.locator('td[data-row="0"][data-col="1"]').click({ button: "right" });
  await expect(page.getByRole("menuitem", { name: "Delete row" })).toBeVisible();
  await expect(page.getByRole("menuitem", { name: /column/ })).toHaveCount(0);
  await page.getByRole("menuitem", { name: "Delete row" }).click();
  await expect.poll(() => fileText(page, FILE)).toBe(HEAD);

  // Asked for again, the one there is opens.
  await runCommand(page, "New language");
  await page.getByRole("textbox", { name: "Language" }).fill("spani");
  await page.keyboard.press("Enter");
  await expect(tree(page).getByRole("button", { name: FILE, exact: true })).toHaveCount(1);
});

test("words are reviewed from memory, and one missed comes round again", async ({ page }) => {
  await withFiles(page, `${HEAD}queso\tcheese\tCompra pan y queso.\npan\tbread\nqué\twhat\t¿Y qué?\n`);
  await open(page, FILE);
  await page.getByRole("radio", { name: "Review" }).click();
  const answer = page.getByRole("textbox", { name: "Missing word" });
  const header = page.locator(".view-header");
  await expect(page.locator(".review")).toContainText("cheese");
  await expect(page.locator(".sentence")).toContainText("Compra pan y");
  await expect(page.locator(".sentence")).not.toContainText("queso");
  await expect(header).toContainText("1 of 3");
  await expect(answer).toBeFocused();
  await page.keyboard.type("Queso");
  await page.keyboard.press("Enter");
  await expect(page.locator(".sentence b")).toHaveText("queso");
  await expect(page.locator(".review")).toContainText("(es to en)");
  await expect(page.getByRole("button", { name: "Good" })).toBeFocused();
  await page.keyboard.press("Enter");

  // A word with no example is asked for by itself; not known, "Again" is offered first.
  await expect(page.locator(".review")).toContainText("bread");
  await expect(answer).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.locator(".sentence b")).toHaveText("pan");
  await expect(page.getByRole("button", { name: "Again" })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(header).toContainText("3 of 4");
  await page.keyboard.type("que");
  await page.keyboard.press("Enter");
  await page.keyboard.press("Enter");
  await expect(page.locator(".review")).toContainText("bread");
  await page.keyboard.type("pan");
  await page.keyboard.press("Enter");
  await page.keyboard.press("Enter");
  await expect(page.locator(".review")).toContainText("Done for today");

  // Each is put off by its first answer; the table keeps that to itself.
  const days = async () => (await fileText(page, FILE)).trim().split("\n").slice(1).map((l) => l.split("\t")).map((c) => (Date.parse(c[5]!) - Date.parse(c[4]!)) / 86_400_000);
  await expect.poll(days).toEqual([2, 1, 2]);
  await page.getByRole("button", { name: "Words" }).click();
  await expect(page.getByRole("columnheader")).toHaveCount(5);
  await page.getByRole("radio", { name: "Review" }).click();
  await expect(page.locator(".review")).toContainText("Done for today");
});

const WRITING = "Spanish writing.md";
/** The corrections shown, as [wrong, right]. */
const fixes = (page: Page) => page.evaluate(() => {
  const all = new Map<string, [string, string]>();
  for (const el of document.querySelectorAll<HTMLElement>(".cm-fix")) {
    const fix = all.get(el.dataset.fix!) ?? ["", ""];
    fix[el.classList.contains("cm-fix-right") ? 1 : 0] += el.textContent;
    all.set(el.dataset.fix!, fix);
  }
  return [...all.values()];
});

test("what's written is corrected, a fix at a time, and only what changed is asked about again", async ({ page }) => {
  await withFiles(page);
  await open(page, FILE);
  await page.getByRole("radio", { name: "Write" }).click();
  await expect(activeTab(page)).toContainText("Spanish writing");
  const correct = page.getByRole("button", { name: "Correct", exact: true });
  await correct.click();
  await expect(page.getByText("Nothing written yet")).toBeVisible();
  await page.locator(".cm-content").click();
  await page.keyboard.type("Ayer compré una pan. El mercado es muy cerca.");
  await page.keyboard.press("Enter");
  await page.keyboard.press("Enter");
  await page.keyboard.type("Voy a visitar mi abuela.");
  await correct.click();
  await expect.poll(() => fixes(page)).toEqual([["una", "un"], ["es", "está"], ["", "a"]]);
  // Only drawn: the text is still what was written.
  await expect.poll(() => fileText(page, WRITING)).toBe("Ayer compré una pan. El mercado es muy cerca.\n\nVoy a visitar mi abuela.");

  await page.locator(".cm-fix-right", { hasText: "está" }).click();
  await expect(card(page)).toContainText("Use “estar” to say where something is.");
  await card(page).getByRole("button", { name: "Add to Spanish" }).click();
  await expect.poll(() => fileText(page, FILE)).toContain("está\t");
  await expect.poll(() => fileText(page, FILE)).toContain("\tEl mercado está muy cerca.\n");
  await card(page).getByRole("button", { name: "Correct", exact: true }).click();
  await expect(card(page)).toHaveCount(0);
  await expect.poll(() => fixes(page)).toEqual([["una", "un"], ["", "a"]]);
  await expect.poll(() => fileText(page, WRITING)).toContain("El mercado está muy cerca.");
  // Undone, it's marked again.
  await page.keyboard.press("ControlOrMeta+z");
  await expect.poll(() => fixes(page)).toEqual([["una", "un"], ["es", "está"], ["", "a"]]);
  await page.keyboard.press("ControlOrMeta+Shift+Z");

  await page.locator(".cm-fix-wrong", { hasText: "una" }).click();
  await card(page).getByRole("button", { name: "Ignore" }).click();
  await expect.poll(() => fixes(page)).toEqual([["", "a"]]);

  // Another tab and back, they're still there; reading, the note is only read.
  await page.getByRole("radio", { name: "Words" }).click();
  await expect(page.getByRole("grid")).toBeVisible();
  await page.getByRole("radio", { name: "Write" }).click();
  await expect.poll(() => fixes(page)).toEqual([["", "a"]]);
  await page.keyboard.press("ControlOrMeta+e");
  await expect.poll(() => fixes(page)).toEqual([]);
  await page.keyboard.press("ControlOrMeta+e");
  await expect.poll(() => fixes(page)).toEqual([["", "a"]]);

  // Only the new sentence is asked about; its paragraph goes along, as corrected.
  await page.locator(".cm-content").click();
  await page.keyboard.press(DOC_END);
  await page.keyboard.type(" Hoy también.");
  await correct.click();
  await expect(correct).toBeVisible();
  const asked = await page.evaluate(() => {
    const agents = [...(window.__orchidMock as unknown as { agents: Map<number, { received: { method?: string; params?: { prompt?: { text: string }[] } }[] }> }).agents.values()];
    return agents.flatMap((a) => a.received).filter((m) => m.method === "session/prompt").map((m) => m.params!.prompt![0]!.text.split("\n\n").at(-1)!.trim().split("\n"));
  });
  expect(asked).toEqual([
    ["1: Ayer compré una pan.", "2: El mercado es muy cerca.", "3: Voy a visitar mi abuela."],
    ["- Voy a visitar a mi abuela.", "1: Hoy también."],
  ]);
});

test("writing that can't be corrected says why, and can be tried again", async ({ page }) => {
  await withFiles(page);
  await page.evaluate(async () => {
    await window.__orchidMock!.createNote("Spanish writing.md", "Compré una pan.\n");
    (window.__orchidMock as unknown as { missingPrograms: Set<string> }).missingPrograms.add("devin");
  });
  await openNote(page, "Spanish writing");
  const correct = page.getByRole("button", { name: "Correct", exact: true });
  await correct.click();
  await expect(page.getByText(/devin isn't installed/)).toBeVisible();
  await page.evaluate(() => {
    const mock = window.__orchidMock as unknown as { missingPrograms: Set<string>; signedOutPrograms: Set<string> };
    mock.missingPrograms.clear();
    mock.signedOutPrograms.add("devin");
  });
  await correct.click();
  await expect(page.getByText("Sign in to Devin: run “devin auth login” in Terminal")).toBeVisible();
  await expect(correct).toBeVisible();
  expect(await fixes(page)).toEqual([]);
});

test("a note shown twice has its corrections in both, and beside its reading view it can be corrected", async ({ page }) => {
  await withFiles(page);
  await page.evaluate(() => window.__orchidMock!.createNote("Spanish writing.md", "Compré **una pan** ayer.\n\nVoy a visitar mi abuela.\n"));
  await openNote(page, "Spanish writing");
  await runCommand(page, "Split view");
  await expect(page.locator(".cm-editor")).toHaveCount(2);
  await page.getByRole("button", { name: "Correct", exact: true }).click();
  await expect.poll(() => fixes(page)).toEqual([["una", "un"], ["", "a"]]);
  await runCommand(page, "Split view");
  await expect(page.locator(".cm-editor")).toHaveCount(1);

  await runCommand(page, "Split right");
  await page.locator("section.pane").first().click({ position: { x: 300, y: 8 } });
  await openNote(page, "Spanish writing");
  const wrong = page.locator(".cm-fix-wrong", { hasText: "una" });
  await expect(wrong).toHaveCount(2);
  await wrong.first().click();
  // The list has the words, without the note's Markdown.
  await card(page).getByRole("button", { name: "Add to Spanish" }).click();
  await expect.poll(() => fileText(page, FILE)).toContain("\tCompré un pan ayer.\n");
  await card(page).getByRole("button", { name: "Correct", exact: true }).click();
  await expect(wrong).toHaveCount(0);
  await expect(page.locator(".cm-fix-right")).toHaveCount(2);
  await page.locator(".cm-fix-right").first().click();
  await card(page).getByRole("button", { name: "Ignore" }).click();
  await expect(page.locator(".cm-fix-right")).toHaveCount(0);
  await expect.poll(() => fileText(page, WRITING)).toBe("Compré **un pan** ayer.\n\nVoy a visitar mi abuela.\n");
});

test("the model is made ready as writing pauses, and a correction's card is translated before it's clicked", async ({ page }) => {
  await withFiles(page);
  await page.evaluate(() => window.__orchidMock!.createNote("Spanish writing.md", ""));
  await openNote(page, "Spanish writing");
  const sent = () => page.evaluate(() => {
    const { agents } = window.__orchidMock as unknown as { agents: Map<number, { received: { method?: string }[] }> };
    return [...agents.values()].flatMap((a) => a.received).map((m) => m.method).filter((m) => m === "session/new" || m === "session/prompt");
  });
  expect(await sent()).toEqual([]);
  await page.locator(".cm-content").click();
  await page.keyboard.type("El mercado es muy cerca.");
  // Nothing written leaves before it's asked for.
  await expect.poll(sent).toEqual(["session/new"]);
  await page.getByRole("button", { name: "Correct", exact: true }).click();
  await expect.poll(() => fixes(page)).toEqual([["es", "está"]]);
  expect(await sent()).toEqual(["session/new", "session/prompt"]);
  await expect.poll(() => page.evaluate(() => (window.__orchidMock as unknown as { translated: string[] }).translated)).toEqual(expect.arrayContaining([expect.stringContaining("está")]));
});

test("the sentence after a looked-up word's is translated ahead, over a paragraph's end too", async ({ page }) => {
  await withFiles(page);
  await openNote(page, "El mercado");
  await page.keyboard.press("ControlOrMeta+e");
  const translated = () => page.evaluate(() => (window.__orchidMock as unknown as { translated: string[] }).translated);
  await expect.poll(async () => {
    await clickWord(page, "madrugada");
    return card(page).count();
  }).toBe(1);
  // Nothing further on than that, and it's what a click there then asks for.
  await expect.poll(translated).toContain("Las calles están vacías, con .");
  expect((await translated()).join()).not.toContain("Compra");
  await page.keyboard.press("Escape");
  // As a reader does: the pointer rests on the word first, which asks for it.
  await page.locator(".cm-line", { hasText: "calles" }).hover({ position: { x: 1, y: 1 } });
  await page.evaluate(() => {
    const mock = window.__orchidMock!;
    const translate = mock.translate.bind(mock);
    mock.translate = async (...asked) => (await new Promise((done) => setTimeout(done, 300)), translate(...asked));
  });
  const calles = await page.evaluate(() => {
    const line = [...document.querySelectorAll(".cm-line")].find((l) => l.textContent!.includes("calles"))!;
    const walker = document.createTreeWalker(line, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const from = n.textContent!.indexOf("calles");
      if (from < 0) continue;
      const range = document.createRange();
      range.setStart(n, from);
      range.setEnd(n, from + 6);
      const box = range.getBoundingClientRect();
      return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
    }
    return null;
  });
  await page.mouse.move(calles!.x, calles!.y);
  await page.waitForTimeout(150);
  await page.mouse.click(calles!.x, calles!.y);
  await expect(card(page)).toContainText("Las calles están vacías, con . (es to en)");
  await expect.poll(async () => (await translated()).join()).toContain("Compra pan y queso");
  const asked = await translated();
  expect(new Set(asked).size).toBe(asked.length);
});
