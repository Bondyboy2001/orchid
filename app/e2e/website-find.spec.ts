import { readFileSync } from "node:fs";
import { expect, type Page, test } from "@playwright/test";
import { fileAction, openDemo, openNote } from "./helpers";

const FIND_JS = readFileSync(new URL("../src-tauri/src/web_find.js", import.meta.url), "utf8");

/** Open the web viewer on `html`: a frame stands in for the native view, and
 *  find runs in it the script the app runs. */
async function openSite(page: Page, html: string) {
  await page.evaluate(
    ({ html, js }) => {
      const site = document.createElement("iframe");
      site.id = "site";
      site.srcdoc = html;
      Object.assign(site.style, { position: "fixed", zIndex: "9999", border: "0", background: "white" });
      const place = (b: { x: number; y: number; width: number; height: number }) =>
        Object.assign(site.style, { left: `${b.x}px`, top: `${b.y}px`, width: `${b.width}px`, height: `${b.height}px` });
      const live = {
        open: async (_url: string, bounds: Parameters<typeof place>[0]) => {
          place(bounds);
          document.body.append(site);
          await new Promise((loaded) => site.addEventListener("load", loaded, { once: true }));
          return "live-web-1";
        },
        bounds: (_id: string, bounds: Parameters<typeof place>[0]) => place(bounds),
        find: async (_id: string, find: unknown) => {
          const win = site.contentWindow as Window & { eval(js: string): unknown };
          return win.eval(`(() => { if (typeof window.__orchidFind !== "function") { ${js} } return window.__orchidFind(${JSON.stringify(find)}); })()`);
        },
        focus: () => site.focus(),
        blur: () => window.focus(),
        onState: async () => () => {}, onAsk: async () => () => {}, onSaved: async () => () => {},
        visible() {}, warm() {}, connect() {}, zoom() {}, close() {}, answer() {},
      };
      Object.assign(window.__orchidMock!, { liveWeb: live });
    },
    { html, js: FIND_JS },
  );
  await fileAction(page, "Open web viewer");
  const link = page.getByRole("dialog", { name: "Open web viewer" }).getByRole("textbox", { name: "Link" });
  await link.fill("example.com/demo");
  await link.press("Enter");
  await expect(page.locator("#site")).toBeVisible();
  await page.waitForFunction(() => (document.querySelector("#site") as HTMLIFrameElement).contentDocument?.readyState === "complete");
}

/** ⌘F, which the Edit menu takes in the app whichever view has the keyboard. */
async function pressFind(page: Page) {
  await page.evaluate(() => (document.querySelector("#site") as HTMLIFrameElement).blur());
  await page.keyboard.press("ControlOrMeta+f");
}

/** What's painted in the site: the current match, and the others. */
const painted = (page: Page) =>
  page.evaluate(() => {
    const site = (document.querySelector("#site") as HTMLIFrameElement).contentWindow as Window & typeof globalThis;
    const texts = (name: string) =>
      [...((site.CSS.highlights.get(name) ?? []) as Iterable<StaticRange>)].map((r) => {
        const range = site.document.createRange();
        range.setStart(r.startContainer, r.startOffset);
        range.setEnd(r.endContainer, r.endOffset);
        const box = range.getBoundingClientRect();
        return { text: range.toString(), shows: box.top >= 0 && box.bottom <= site.innerHeight };
      });
    return { current: texts("orchid-find-current"), others: texts("orchid-find").length };
  });

const find = (page: Page) => {
  const bar = page.locator(".web-viewer").getByRole("search");
  return { bar, field: bar.getByRole("textbox", { name: "Find in page" }), count: bar.getByRole("status") };
};

test("Find in a website counts, steps through and paints the matches", async ({ page }) => {
  await openDemo(page);
  await openSite(page, `<!doctype html><p>Apple one</p><div style="height:3000px"></div><p>pine<b>app</b>le two</p><p hidden>apple</p><script>var apple</script><p>APPLE</p>`);
  await pressFind(page);
  const { bar, field, count } = find(page);
  await expect(field).toBeFocused();
  await field.pressSequentially("apple");
  await expect(count).toHaveText("1 of 3");
  expect(await painted(page)).toEqual({ current: [{ text: "Apple", shows: true }], others: 2 });

  // Across elements, and scrolled to.
  await field.press("Enter");
  await expect(count).toHaveText("2 of 3");
  expect((await painted(page)).current).toEqual([{ text: "apple", shows: true }]);
  await page.keyboard.press("ControlOrMeta+g");
  await page.keyboard.press("ControlOrMeta+g");
  await expect(count).toHaveText("1 of 3");
  await page.keyboard.press("ControlOrMeta+Shift+G");
  await expect(count).toHaveText("3 of 3");

  await bar.getByRole("button", { name: "Whole word" }).click();
  await expect(count).toHaveText("2 of 2");
  await bar.getByRole("button", { name: "Match case" }).click();
  await expect(count).toHaveText("No matches");
  await bar.getByRole("button", { name: "Match case" }).click();
  await bar.getByRole("button", { name: "Whole word" }).click();
  await bar.getByRole("button", { name: "Regex" }).click();
  await field.fill("(one|two)$");
  await expect(count).toHaveText(/of 2$/);
  await field.fill("(");
  await expect(count).toHaveText("No matches");

  await field.press("Escape");
  await expect(bar).toHaveCount(0);
  expect(await painted(page)).toEqual({ current: [], others: 0 });
});

test("Find in a website reads the page as it is drawn", async ({ page }) => {
  await openDemo(page);
  await openSite(
    page,
    `<!doctype html><p>split\n      over <i> lines</i></p><p>don’t&nbsp;stop</p><div>end</div><div>start</div>
     <pre>a\n  b</pre><details><summary>sum</summary>folded</details><x-card></x-card>
     <div id="box" style="height:60px;overflow:auto"><div style="height:900px"></div>deep</div>
     <script>document.querySelector("x-card").attachShadow({mode:"open"}).innerHTML="<p>shadowy</p>"</script>`,
  );
  await pressFind(page);
  const { field, count } = find(page);
  for (const [query, status] of [
    ["split over lines", "1 of 1"], ["don't stop", "1 of 1"], ["endstart", "No matches"], ["end start", "No matches"],
    ["sum", "1 of 1"], ["folded", "No matches"], ["shadowy", "1 of 1"], ["deep", "1 of 1"],
  ]) {
    await field.fill("");
    await expect(count).toHaveText("");
    await field.fill(query);
    await expect(count, query).toHaveText(status);
  }
  expect((await painted(page)).current).toEqual([{ text: "deep", shows: true }]);
  // In a box that scrolls: brought into view there too.
  const inBox = await page.locator("#site").contentFrame().locator("#box").evaluate((box) => box.scrollTop);
  expect(inBox).toBeGreaterThan(500);
});

test("Find in a website stays quick on a long page", async ({ page }) => {
  await openDemo(page);
  await openSite(page, "<!doctype html><body><script>document.body.innerHTML = '<p>The <b>quick</b> brown <a href=#>fox</a> jumps</p>'.repeat(20000)</script>");
  await pressFind(page);
  const { field, count } = find(page);
  await field.fill("o");
  await expect(count).toHaveText("1 of 999+");
  const ms = await page.evaluate(() => {
    const site = (document.querySelector("#site") as HTMLIFrameElement).contentWindow as Window & { __orchidFind(find: object): unknown };
    const from = performance.now();
    for (let i = 0; i < 5; i++) site.__orchidFind({ query: "o", caseSensitive: false, wholeWord: false, regexp: false, step: "next", colours: ["red", "blue"] });
    return (performance.now() - from) / 5;
  });
  expect(ms).toBeLessThan(1500);
});

test("The website's find bar looks just like a note's", async ({ page }) => {
  await openDemo(page);
  /** Each part's place in the bar and how it's drawn. */
  const look = (bar: string) =>
    page.locator(bar).evaluate((root) => {
      const at = root.getBoundingClientRect();
      const pane = root.closest("[data-pane-drop]")!.getBoundingClientRect();
      // The ring is in the colour in force: a note's own, the app's for a website.
      const probe = root.appendChild(document.createElement("i"));
      probe.style.color = "var(--accent)";
      const accent = getComputedStyle(probe).color;
      probe.remove();
      const of = (el: Element) => {
        const r = el.getBoundingClientRect();
        const s = getComputedStyle(el);
        const drawn = ["backgroundColor", "color", "fontFamily", "fontSize", "fontWeight", "borderRadius", "boxShadow", "letterSpacing"] as const;
        return { box: [r.left - at.left, r.top - at.top, r.width, r.height].map(Math.round), ...Object.fromEntries(drawn.map((k) => [k, s[k].replace(accent, "accent")])) };
      };
      const part = (name: string) => root.querySelector(`button[aria-label="${name}"]`)!;
      const input = root.querySelector("input")!;
      return {
        bar: { background: getComputedStyle(root).backgroundColor, height: Math.round(at.height), fromBottom: Math.round(pane.bottom - at.bottom), left: Math.round(at.left - pane.left) },
        input: of(input), field: of(input.parentElement!),
        ...Object.fromEntries(["Match case", "Whole word", "Regex"].map((n) => [n, of(part(n))])),
        count: { ...of(root.querySelector("[role=status]")!) },
        steps: of(part("Next").parentElement!), previous: of(part("Previous")), next: of(part("Next")),
      };
    });

  await openNote(page, "Ideas");
  await page.locator(".cm-content").click();
  await page.keyboard.press("ControlOrMeta+f");
  const panel = page.locator(".cm-find");
  await panel.getByRole("textbox", { name: "Find" }).fill("zzzz");
  await expect(panel.getByRole("status")).toHaveText("No matches");
  const note = await look(".cm-find");

  await openSite(page, "<!doctype html><p>hello</p>");
  await pressFind(page);
  const { field, count } = find(page);
  await field.fill("zzzz");
  await expect(count).toHaveText("No matches");
  expect(await look(".web-viewer .findbar")).toEqual(note);
});
