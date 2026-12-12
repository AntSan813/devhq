/**
 * tests/home.ts refuses a run started with a variable that names a git
 * repository, since every fixture's git would act on that repository.
 * The child points at a folder that doesn't exist, so a refusal that failed
 * could reach nothing real, and runs this file with a name filter nothing
 * matches, so it can't start itself again.
 */
import { describe, expect, test } from "bun:test";
import { join } from "path";

const REPO = join(import.meta.dir, "..");

describe("a test run started under a git repository pointer", () => {
  for (const pointer of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE"]) {
    test(`${pointer} set: the run refuses before any test, naming it`, () => {
      const r = Bun.spawnSync([process.execPath, "test", "tests/home-refuses-git-pointers.test.ts", "-t", "^no test has this name$"], {
        cwd: REPO,
        env: { ...process.env, [pointer]: join(REPO, "no-such-repository-for-this-test") },
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(r.exitCode).toBe(2);
      expect(r.stderr.toString()).toContain(`won't run with ${pointer} set`);
      expect(r.stdout.toString()).not.toContain(" pass");
    });
  }
});
