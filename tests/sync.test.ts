import { describe, expect, test, afterAll, beforeAll } from "bun:test";
import { mkdirSync, writeFileSync, rmSync, readFileSync, existsSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { fastForwardBaseBranch } from "../src/commands/sync";
import { syncOne } from "../src/core/sync-one";

/**
 * Sync tests need a full git setup with:
 * - A bare "origin" repo
 * - A "main" repo cloned from origin (where devhq create runs)
 * - Worktrees created from the main repo
 * - Commits pushed to origin/main to create something to sync
 */

let testBase: string;
let bareDir: string;
let repoDir: string;

function gitSync(args: string, cwd: string): { ok: boolean; output: string } {
  const result = Bun.spawnSync(["bash", "-c", `git ${args}`], {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@test.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@test.com",
    },
  });
  const output = result.stdout.toString() + result.stderr.toString();
  return { ok: result.exitCode === 0, output: output.trim() };
}

function git(args: string, cwd: string = repoDir): string {
  const result = gitSync(args, cwd);
  if (!result.ok) throw new Error(`git ${args} failed: ${result.output}`);
  return result.output;
}

beforeAll(() => {
  testBase = join(tmpdir(), `ws-sync-test-${Date.now()}`);
  mkdirSync(testBase, { recursive: true });

  // Create bare "remote"
  bareDir = join(testBase, "origin.git");
  mkdirSync(bareDir, { recursive: true });
  git("init --bare -b main", bareDir);

  // Create working repo
  const seedDir = join(testBase, "seed");
  mkdirSync(seedDir, { recursive: true });
  git("init -b main", seedDir);
  writeFileSync(join(seedDir, "README.md"), "# test\n");
  git("add .", seedDir);
  git("commit -m 'initial'", seedDir);
  git(`remote add origin ${bareDir}`, seedDir);
  git("push -u origin main", seedDir);

  // Clone for our test repo
  repoDir = join(testBase, "repo");
  git(`clone ${bareDir} ${repoDir}`, testBase);
});

afterAll(() => {
  // Clean up worktrees before removing
  Bun.spawnSync(["git", "-C", repoDir, "worktree", "prune"]);
  rmSync(testBase, { recursive: true, force: true });
});

// ── Merge strategy tests ────────────────────────────────────────────────────

describe("sync: merge from origin/main", () => {
  test("clean merge when workspace is behind main", async () => {
    // Create a worktree for a feature branch
    const wtPath = join(testBase, "wt-behind");
    git(`worktree add -b feature/behind ${wtPath} main`);

    // Push a new commit to origin/main (simulating other developers' work)
    const otherClone = join(testBase, "other");
    git(`clone ${bareDir} ${otherClone}`, testBase);
    writeFileSync(join(otherClone, "new-file.txt"), "from main\n");
    git("add .", otherClone);
    git("commit -m 'upstream change'", otherClone);
    git("push origin main", otherClone);

    // Fetch in our repo
    git("fetch origin");

    // Now merge origin/main into the worktree
    const result = gitSync("merge origin/main --no-edit", wtPath);

    expect(result.ok).toBe(true);
    expect(existsSync(join(wtPath, "new-file.txt"))).toBe(true);
    expect(readFileSync(join(wtPath, "new-file.txt"), "utf8")).toBe("from main\n");

    // Cleanup
    git(`worktree remove --force ${wtPath}`);
    rmSync(otherClone, { recursive: true, force: true });
  });

  test("merge detects conflicts without leaving dirty state on abort", async () => {
    // Create a worktree
    const wtPath = join(testBase, "wt-conflict");
    git(`worktree add -b feature/conflict ${wtPath} main`);

    // Create conflicting changes on both sides
    // First, modify the same file in the worktree
    writeFileSync(join(wtPath, "README.md"), "# worktree version\n");
    git("add .", wtPath);
    git("commit -m 'worktree change'", wtPath);

    // Then push a conflicting change to origin/main
    const otherClone = join(testBase, "other2");
    git(`clone ${bareDir} ${otherClone}`, testBase);
    writeFileSync(join(otherClone, "README.md"), "# upstream version\n");
    git("add .", otherClone);
    git("commit -m 'upstream conflicting change'", otherClone);
    git("push origin main", otherClone);

    // Fetch
    git("fetch origin", wtPath);

    // Attempt merge — should conflict
    const mergeResult = gitSync("merge origin/main --no-edit", wtPath);
    expect(mergeResult.ok).toBe(false);
    expect(mergeResult.output).toContain("CONFLICT");

    // Abort the merge
    const abortResult = gitSync("merge --abort", wtPath);
    expect(abortResult.ok).toBe(true);

    // Verify workspace is clean (not in merge state)
    const statusResult = gitSync("status --porcelain", wtPath);
    expect(statusResult.output).toBe("");

    // Verify our worktree commit is intact
    const content = readFileSync(join(wtPath, "README.md"), "utf8");
    expect(content).toBe("# worktree version\n");

    // Cleanup
    git(`worktree remove --force ${wtPath}`);
    rmSync(otherClone, { recursive: true, force: true });
  });

  test("stash and restore preserves uncommitted work", async () => {
    const wtPath = join(testBase, "wt-stash");
    git(`worktree add -b feature/stash ${wtPath} main`);

    // Make uncommitted changes
    writeFileSync(join(wtPath, "wip.txt"), "work in progress\n");

    // Verify dirty
    const dirtyStatus = gitSync("status --porcelain", wtPath);
    expect(dirtyStatus.output).not.toBe("");

    // Stash
    const stashResult = gitSync("stash push --include-untracked -m 'devhq sync: auto-stash'", wtPath);
    expect(stashResult.ok).toBe(true);

    // Verify clean
    const cleanStatus = gitSync("status --porcelain", wtPath);
    expect(cleanStatus.output).toBe("");

    // Pop
    const popResult = gitSync("stash pop", wtPath);
    expect(popResult.ok).toBe(true);

    // Verify file restored
    expect(existsSync(join(wtPath, "wip.txt"))).toBe(true);
    expect(readFileSync(join(wtPath, "wip.txt"), "utf8")).toBe("work in progress\n");

    // Cleanup
    rmSync(join(wtPath, "wip.txt"));
    git(`worktree remove --force ${wtPath}`);
  });

  test("already up-to-date is a clean success", async () => {
    const wtPath = join(testBase, "wt-uptodate");
    git(`worktree add -b feature/uptodate ${wtPath} main`);

    // Fetch (no new commits)
    git("fetch origin", wtPath);

    // Merge — should succeed with "already up to date"
    const result = gitSync("merge origin/main --no-edit", wtPath);
    expect(result.ok).toBe(true);

    // Cleanup
    git(`worktree remove --force ${wtPath}`);
  });

  test("fastForwardBaseBranch passes branch names with shell metacharacters as literal git args without shell execution", () => {
    const marker = join(testBase, "shell-injection-marker");
    const maliciousBranch = `main;touch ${marker}`;
    const result = fastForwardBaseBranch(repoDir, maliciousBranch);
    expect(result.ok).toBe(false);
    expect(existsSync(marker)).toBe(false);

    // Positive control: a legitimate fast-forward on main succeeds cleanly.
    const good = fastForwardBaseBranch(repoDir, "main");
    expect(good.ok).toBe(true);
  });

  test("syncOne preserves unrelated stashes and reports conflict instead of synced when stash pop conflicts", async () => {
    const wtPath = join(testBase, "wt-stash-conflict");
    git(`worktree add -b feature/stash-conflict ${wtPath} main`);
    const otherClone = join(testBase, "other-stash-conflict");
    try {
      // Seed a pre-existing unrelated user stash on the shared repo stash stack.
      writeFileSync(join(repoDir, "unrelated-user-wip.txt"), "keep me\n");
      git("stash push --include-untracked -m 'user manual stash'", repoDir);
      const beforeList = git("stash list", repoDir);
      expect(beforeList).toContain("user manual stash");

      // Push an upstream change to README.md on origin/main.
      git(`clone ${bareDir} ${otherClone}`, testBase);
      writeFileSync(join(otherClone, "README.md"), "# upstream rewrite for stash conflict test\n");
      git("add README.md", otherClone);
      git("commit -m 'upstream rewrite readme'", otherClone);
      git("push origin main", otherClone);

      // Make a conflicting uncommitted edit to README.md in the worktree (uncommitted -> stashed by syncOne).
      writeFileSync(join(wtPath, "README.md"), "# local uncommitted edit\n");

      const res = await syncOne(wtPath, "main");
      expect(res.status).toBe("conflict");
      expect(res.reason).toContain("restoring stashed changes failed");

      // Unrelated user stash MUST still be intact, and our auto-stash is preserved rather than dropped on conflict.
      const afterList = git("stash list", repoDir);
      expect(afterList).toContain("user manual stash");
      expect(afterList).toContain("devhq workspace sync: auto-stash");
    } finally {
      git("reset --hard HEAD", wtPath);
      git("stash clear", repoDir);
      git(`worktree remove --force ${wtPath}`);
      rmSync(otherClone, { recursive: true, force: true });
    }
  });

  test("syncOne cleanly pops only its own stash when another stash exists on the stack", async () => {
    const wtPath = join(testBase, "wt-stash-own");
    git(`worktree add -b feature/stash-own ${wtPath} main`);
    try {
      writeFileSync(join(repoDir, "user-stash.txt"), "hands off\n");
      git("stash push --include-untracked -m 'keep user stash'", repoDir);

      writeFileSync(join(wtPath, "local-wip.txt"), "my uncommitted file\n");
      const res = await syncOne(wtPath, "main");
      expect(res.status === "synced" || res.status === "up-to-date").toBe(true);
      expect(readFileSync(join(wtPath, "local-wip.txt"), "utf8")).toBe("my uncommitted file\n");
      const list = git("stash list", repoDir);
      expect(list).toContain("keep user stash");
      expect(list).not.toContain("devhq workspace sync: auto-stash");
    } finally {
      git("stash clear", repoDir);
      git(`worktree remove --force ${wtPath}`);
    }
  });
});
