import { spawnSync } from "node:child_process";
import { openSync } from "node:fs";
import { constants, getPriority, homedir, setPriority } from "node:os";
import { join } from "node:path";

/** Several agents testing at once made the Mac unusable (load 130 on 10 cores), so on macOS
 *  test runs from every project take turns, at low priority, as ~/.local/bin/cargo does for
 *  builds. One that has waited 5 minutes goes ahead. Returns how many workers to use, or
 *  undefined off macOS. The lock is this process's open file, so it's let go however it ends;
 *  its children see TEST_QUEUE_WORKERS and don't queue again. */
export function testWorkers(wait: boolean): number | undefined {
  if (process.platform !== "darwin") return;
  if (process.env.TEST_QUEUE_WORKERS) return Number(process.env.TEST_QUEUE_WORKERS);
  setPriority(Math.max(getPriority(), constants.priority.PRIORITY_BELOW_NORMAL));
  let workers = 6;
  if (wait) {
    const file = openSync(join(homedir(), ".cache/test-queue.lock"), "a");
    // Asked once a second: left to wait on an open file itself, lockf spins on half a core.
    const lock = () =>
      spawnSync("/usr/bin/lockf", ["-s", "-t", "0", "3"], { stdio: ["ignore", "ignore", "inherit", file] }).status === 0;
    if (!lock()) {
      console.error("Waiting for another test run on this Mac to finish…");
      const giveUp = Date.now() + 300_000;
      let mine = false;
      while (!mine && Date.now() < giveUp) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000);
        mine = lock();
      }
      if (!mine) {
        console.error("Still busy: testing alongside it on 2 workers.");
        workers = 2;
      }
    }
  }
  process.env.TEST_QUEUE_WORKERS = String(workers);
  return workers;
}

/** Whether this is a full `vitest run`: a few named files are quick, so they don't wait. */
export function fullVitestRun(): boolean {
  const args = process.argv.slice(2);
  return args.includes("run") && args.every((arg) => arg === "run" || arg.startsWith("-"));
}
