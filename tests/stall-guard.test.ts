import { afterAll, describe, expect, test } from "bun:test";
import { writeFileSync } from "fs";
import { join } from "path";
import { cleanupTmpDirs, tmpDir } from "./helpers";

const GUARD = join(import.meta.dir, "stall-guard.ts");

afterAll(cleanupTmpDirs);

/** `bun test` on one file holding `source`, with only the stall guard preloaded, set to `stallS` seconds. */
async function guardedRun(source: string, stallS: number) {
  const dir = tmpDir();
  const file = join(dir, "fixture.test.ts");
  writeFileSync(file, source);
  const began = Date.now();
  const proc = Bun.spawn([process.execPath, "test", "--preload", GUARD, file], {
    cwd: dir,
    env: { ...process.env, DEVHQ_TEST_STALL_S: String(stallS) },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { file, took: Date.now() - began, signal: proc.signalCode, code: proc.exitCode, output: stdout + stderr };
}

describe("the stall guard", () => {
  test("ends a run whose main thread is stuck, saying where it stopped and which child it never reaped", async () => {
    // A child that exits while the main thread never returns to its event
    // loop stays a zombie, as in bun 1.3.9's spawnSync wedge.
    const r = await guardedRun(
      `import { test } from "bun:test";
test("moves", () => {});
test("wedges", () => {
  Bun.spawn(["true"]);
  for (;;) {}
});
`,
      2,
    );
    expect(r.signal).toBe("SIGTERM");
    expect(r.took).toBeLessThan(15_000);
    expect(r.output).toContain("no test has started or ended for 2 s, so the run is stuck");
    expect(r.output).toContain(`The last to start was test 2 of ${r.file}`);
    expect(r.output).toMatch(/bun's main thread: state R, \d+% of a CPU/);
    expect(r.output).toMatch(/its child \d+ \(true\) has exited and was never reaped/);
    expect(r.output).toContain("oven-sh/bun#34069");
  }, 30_000);

  test("ends it all the same when code under test installed a SIGTERM handler, which can't run on the stuck thread", async () => {
    // As devhq watch and devhq serve do.
    const r = await guardedRun(
      `import { test } from "bun:test";
process.once("SIGTERM", () => {});
test("wedges", () => {
  for (;;) {}
});
`,
      2,
    );
    expect(r.signal).toBe("SIGKILL");
    expect(r.took).toBeLessThan(20_000);
    expect(r.output).toContain("so the run is stuck");
  }, 30_000);

  test("leaves a run alone while its tests keep starting and ending, however long it takes", async () => {
    const r = await guardedRun(
      `import { test } from "bun:test";
for (const n of [1, 2, 3, 4]) test("a second " + n, () => Bun.sleep(1_000));
`,
      3,
    );
    expect(r.output).not.toContain("the run is stuck");
    expect(r.output).toContain("4 pass");
    expect(r.code).toBe(0);
  }, 30_000);
});
