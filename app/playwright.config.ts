import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineConfig, devices } from "@playwright/test";
import { testWorkers } from "./test-queue.ts";

// UI tests run in WebKit (the engine behind macOS WKWebView) against the
// built app, as Tauri ships it; with no Tauri runtime present the app uses
// MockBackend. Each page load then fetches a few bundles, not the dev
// server's hundreds of modules. E2E_PORT runs the server elsewhere (another
// checkout may be using 1420); each port builds into its own folder.
// E2E_REUSE=1 tests whatever already listens on the port (e.g. `npm run dev`).
// Off by default: a preview left behind by a killed run kept serving an old
// build for days, so a busy port should fail loudly instead.
const port = Number(process.env.E2E_PORT ?? 1420);
const outDir = join(tmpdir(), `orchid-e2e-${port}`);

export default defineConfig({
  testDir: "e2e",
  fullyParallel: true,
  // On the Mac, 4 at most and one run at a time (test-queue.ts). Elsewhere, 80% of the cores.
  workers: testWorkers(!process.argv.some((arg) => ["--list", "--ui", "--debug"].includes(arg))) ?? "80%",
  reporter: "list",
  expect: { timeout: 10_000 },
  use: { baseURL: `http://localhost:${port}` },
  projects: [{ name: "webkit", use: { ...devices["Desktop Safari"] } }],
  webServer: {
    command: `bunx --bun vite build --logLevel error --emptyOutDir --outDir ${outDir} && bunx --bun vite preview --outDir ${outDir} --port ${port} --strictPort`,
    port,
    reuseExistingServer: Boolean(process.env.E2E_REUSE),
  },
});
