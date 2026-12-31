// Whether Orchid got slower: `bun run perf`. It builds the app, measures it
// in a hidden WebKit window (launch, opening a note, typing, memory, the code
// loaded at launch) and compares that with perf-floor.json, the best measured
// so far. Something slower by more than the noise is measured again, and
// fails if it still is.
//
//   bun run perf             compare (exit 1: something got worse)
//   bun run perf --update    keep what got better as the new floor
//   bun run perf --accept    keep everything, what got worse too
//   bun run perf --force     measure on a busy computer all the same
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { cpus, tmpdir } from "node:os";
import { join } from "node:path";
import { type Browser, type Page, webkit } from "@playwright/test";
import { testWorkers } from "./test-queue.ts";

const FLOOR = new URL("./perf-floor.json", import.meta.url);
const ROUNDS = 9;
/** Each measure's unit and how much worse than the floor is still noise. */
const MEASURES = {
  launch: { label: "Launch", unit: "ms", slack: 0.3 },
  open: { label: "Open a note", unit: "ms", slack: 0.3 },
  type: { label: "Type a letter", unit: "ms", slack: 0.3 },
  memory: { label: "Memory", unit: "MB", slack: 0.2 },
  code: { label: "Code at launch", unit: "KB", slack: 0.03 },
} as const;
type Measure = keyof typeof MEASURES;
type Result = Partial<Record<Measure, number>>;
type Floor = { machine: string; measures: Result };

const flag = (name: string) => process.argv.includes(`--${name}`);
const machine = `${process.platform} ${cpus()[0]?.model ?? "unknown"}`;
const median = (all: number[]) => all.toSorted((a, b) => a - b)[all.length >> 1];

/** The share of the processor in use, over the next second. */
async function cpuUse(): Promise<number> {
  const times = () => cpus().map((c) => c.times);
  const before = times();
  await new Promise((r) => setTimeout(r, 1000));
  let idle = 0;
  let all = 0;
  times().forEach((now, i) => {
    idle += now.idle - before[i].idle;
    for (const k of Object.keys(now) as (keyof typeof now)[]) all += now[k] - before[i][k];
  });
  return 1 - idle / all;
}

/** The same work every time: how fast this computer is right now. */
const YARDSTICK = () => {
  const start = performance.now();
  let n = 1;
  // Sums only: no memory of its own to count in the page's.
  for (let i = 0; i < 100_000_000; i++) n = (Math.imul(n, 1103515245) + 12345) | 0;
  const ms = performance.now() - start;
  return n === 0 ? 0 : ms;
};
/** What it takes on the computer the floor was measured on, when idle. */
const YARDSTICK_MS = 103;

const NOTE = `# Speed\n\n${Array.from({ length: 60 }, (_, i) =>
  `## Part ${i}\n\nSome **bold** words, a [[Welcome]] link, \`code\` and $x_${i}^2$ in a line of text.\n\n- one\n- two\n\n\`\`\`python\nfor i in range(${i}):\n    print(i)\n\`\`\`\n`,
).join("\n")}`;

/** WebKit's page processes, to tell which one a new page got. */
const pageProcesses = () => {
  try {
    return execFileSync("pgrep", ["-f", "ms-playwright.*WebKit.WebContent"], { encoding: "utf8" }).trim().split("\n");
  } catch {
    return []; // none
  }
};

/** A process's memory as Activity Monitor counts it, in MB. */
function footprint(pid: string): number | null {
  try {
    const said = execFileSync("footprint", ["-p", pid, "-f", "bytes"], { encoding: "utf8" });
    const bytes = /Footprint: (\d+) B/.exec(said)?.[1];
    return bytes ? Number(bytes) / 1_048_576 : null;
  } catch {
    return null;
  }
}

async function round(browser: Browser, url: string): Promise<Result> {
  const before = new Set(pageProcesses());
  const context = await browser.newContext({ viewport: { width: 1200, height: 800 } });
  try {
    const page = await context.newPage();
    let code = 0;
    const sizes: Promise<void>[] = [];
    page.on("response", (r) => {
      if (/\.m?js$/.test(new URL(r.url()).pathname)) sizes.push(r.body().then((b) => void (code += b.length), () => {}));
    });
    await page.goto(url, { waitUntil: "commit" });
    const folder = page.getByRole("button", { name: "Open folder…" });
    await folder.waitFor();
    // From the page's own clock: when its first content was painted.
    const launch = await page.evaluate(() => performance.getEntriesByName("first-contentful-paint")[0]?.startTime ?? performance.now());
    await Promise.all(sizes);
    const atLaunch = code / 1024;
    await folder.click();
    const files = page.getByRole("navigation", { name: "Files" });
    await files.waitFor();
    await page.evaluate((text) => window.__orchidMock!.createNote("Speed.md", text), NOTE);
    await files.getByRole("button", { name: "Speed", exact: true }).waitFor();
    // What is loaded ahead once the app is idle isn't part of what follows.
    await page.waitForTimeout(2500);
    const speed = [await page.evaluate(YARDSTICK), await page.evaluate(YARDSTICK), await page.evaluate(YARDSTICK)];
    const open = await openNote(page);
    const type = await typeLetters(page);
    speed.push(await page.evaluate(YARDSTICK), await page.evaluate(YARDSTICK));
    const mine = pageProcesses().filter((pid) => !before.has(pid));
    // Another test run may have started one meanwhile: then it isn't known.
    const memory = mine.length === 1 ? footprint(mine[0]) : null;
    const scale = YARDSTICK_MS / median(speed);
    return { launch: launch * scale, open: open * scale, type: type * scale, code: atLaunch, ...(memory ? { memory } : {}) };
  } finally {
    await context.close();
  }
}

/** From the click on a note to its text laid out. */
const openNote = (page: Page) =>
  page.evaluate(async () => {
    const button = [...document.querySelectorAll<HTMLElement>("nav button")].find((b) => b.textContent?.trim() === "Speed")!;
    const start = performance.now();
    button.click();
    while (!document.querySelector(".cm-content")?.textContent?.includes("Part 0")) {
      await new Promise<void>((next) => {
        const { port1, port2 } = new MessageChannel();
        port1.onmessage = () => next();
        port2.postMessage(0);
      });
    }
    void document.body.offsetHeight;
    return performance.now() - start;
  });

/** What a typed letter keeps the page busy for, its layout too. */
async function typeLetters(page: Page): Promise<number> {
  await page.locator(".cm-line", { hasText: "Some bold words" }).first().click();
  await page.evaluate(() => {
    const took: number[] = [];
    Object.assign(window, { __took: took });
    addEventListener("keydown", () => {
      const start = performance.now();
      const { port1, port2 } = new MessageChannel();
      port1.onmessage = () => {
        void document.body.offsetHeight;
        took.push(performance.now() - start);
      };
      port2.postMessage(0);
    }, true);
  });
  await page.keyboard.type("the quick brown fox jumps over it all", { delay: 25 });
  const took = await page.evaluate(() => (window as unknown as { __took: number[] }).__took);
  return took.reduce((a, b) => a + b, 0) / took.length;
}

async function measure(browser: Browser, url: string): Promise<Result> {
  await round(browser, url); // the first is slower: nothing is cached yet
  const all: Result[] = [];
  for (let i = 0; i < ROUNDS; i++) all.push(await round(browser, url));
  return Object.fromEntries(
    (Object.keys(MEASURES) as Measure[]).flatMap((m) => {
      const values = all.flatMap((r) => r[m] ?? []);
      return values.length ? [[m, median(values)]] : [];
    }),
  );
}

const freePort = () =>
  new Promise<number>((resolve) => {
    const server = createServer().listen(0, () => {
      const { port } = server.address() as { port: number };
      server.close(() => resolve(port));
    });
  });

function readFloor(): Floor | null {
  try {
    return JSON.parse(readFileSync(FLOOR, "utf8")) as Floor;
  } catch {
    return null;
  }
}

async function main(): Promise<number> {
  testWorkers(true); // not beside another test run
  const busy = await cpuUse();
  if (busy > 0.7 && !flag("force")) {
    console.error(`This computer is too busy to measure on (${Math.round(busy * 100)}% of the processor in use). Try later, or add --force.`);
    return 2;
  }
  const dist = process.env.PERF_DIST ?? mkdtempSync(join(tmpdir(), "orchid-perf-"));
  const vite = (...args: string[]) => ["--bun", "vite", ...args, "--outDir", dist];
  if (!process.env.PERF_DIST) execFileSync("bunx", vite("build", "--logLevel", "error", "--emptyOutDir"), { stdio: "inherit" });
  const port = await freePort();
  const server = spawn("bunx", vite("preview", "--port", String(port), "--strictPort"), { stdio: "ignore", detached: true });
  const browser = await webkit.launch();
  try {
    const url = `http://localhost:${port}`;
    for (let i = 0; i < 100 && !(await fetch(url).catch(() => null))?.ok; i++) await new Promise((r) => setTimeout(r, 100));
    const floor = readFloor();
    const known: Result = floor?.machine === machine ? floor.measures : { code: floor?.measures.code };
    const worse = (now: Result) =>
      (Object.keys(now) as Measure[]).filter((m) => known[m] !== undefined && now[m]! > known[m]! * (1 + MEASURES[m].slack));
    let now = await measure(browser, url);
    if (worse(now).length) {
      const again = await measure(browser, url);
      now = Object.fromEntries((Object.keys(now) as Measure[]).map((m) => [m, Math.min(now[m]!, again[m] ?? Infinity)]));
    }
    const bad = worse(now);
    console.log(`\n${"".padEnd(16)}${"floor".padStart(12)}${"now".padStart(12)}`);
    for (const m of Object.keys(MEASURES) as Measure[]) {
      const { label, unit } = MEASURES[m];
      const show = (n: number | undefined) => (n === undefined ? "–" : `${n.toFixed(n < 100 ? 1 : 0)} ${unit}`).padStart(12);
      console.log(`${label.padEnd(16)}${show(known[m])}${show(now[m])}${bad.includes(m) ? "   worse" : ""}`);
    }
    if (flag("accept") || flag("update") || !floor) {
      const measures: Result = { ...known };
      for (const m of Object.keys(now) as Measure[]) if (flag("accept") || known[m] === undefined || now[m]! < known[m]!) measures[m] = Number(now[m]!.toFixed(2));
      writeFileSync(FLOOR, `${JSON.stringify({ machine, measures } satisfies Floor, null, 2)}\n`);
      console.log("\nSaved as the floor.");
    }
    if (bad.length && !flag("accept")) {
      console.error(`\nWorse than the floor: ${bad.map((m) => MEASURES[m].label.toLowerCase()).join(", ")}.`);
      return 1;
    }
    return 0;
  } finally {
    await browser.close();
    if (server.pid) process.kill(-server.pid);
    if (!process.env.PERF_DIST) rmSync(dist, { recursive: true, force: true });
  }
}

process.exit(await main());
