import { describe, expect, test, beforeEach, afterEach } from "bun:test";
import { mkdirSync, writeFileSync } from "fs";
import { spawnSync } from "child_process";
import { join } from "path";
import { tmpDir, cleanupTmpDirs } from "./helpers";
import { setDbPath, resetDbPath } from "../src/core/db";
import {
  registerProject,
  registerWorkspace,
} from "../src/core/registry";
import { getMergedWorkspaceCount } from "../src/core/stale";

// ── Setup ────────────────────────────────────────────────────────────────────

let testDir: string;

beforeEach(() => {
  testDir = tmpDir();
  setDbPath(join(testDir, "test.db"));
});

afterEach(() => {
  resetDbPath();
  cleanupTmpDirs();
});

// ── Fixtures ─────────────────────────────────────────────────────────────────

const MIN_YAML = `project:
  name: app
  workspaces_dir: ./worktrees
  base_branch: main
services:
  api:
    path: .
    start: bun start
    port: 3000
`;

/**
 * Build a project with a real git repo + worktrees so isBranchMerged sees real
 * cherries. Returns the project root and a helper to create worktrees.
 */
function buildRepoWithWorktree(opts: {
  parent: string;
  name: string;
  branch: string;
  /** When true, the branch is fast-forward-merged into main before this returns. */
  merged: boolean;
}): { repo: string; wsDir: string } {
  const repo = join(opts.parent, opts.name);
  mkdirSync(repo, { recursive: true });

  const git = (...args: string[]) =>
    spawnSync(
      "git",
      ["-C", repo, "-c", "user.email=t@t", "-c", "user.name=t", ...args],
      { encoding: "utf8" },
    );

  spawnSync("git", ["init", "-q", "-b", "main", repo]);
  writeFileSync(join(repo, "devhq.yaml"), MIN_YAML);
  git("add", "devhq.yaml");
  git("commit", "-q", "-m", "init");

  const wsDir = join(repo, "worktrees", opts.branch);
  git("worktree", "add", "-q", wsDir, "-b", opts.branch);

  // Add at least one commit on the branch so it's a real branch, not just
  // a label on main. Otherwise `git cherry main <branch>` returns nothing
  // either way and the merge classification depends on ref equality alone.
  const file = join(wsDir, "feature.md");
  writeFileSync(file, "# feature\n");
  spawnSync(
    "git",
    [
      "-C",
      wsDir,
      "-c",
      "user.email=t@t",
      "-c",
      "user.name=t",
      "add",
      "feature.md",
    ],
    { encoding: "utf8" },
  );
  spawnSync(
    "git",
    [
      "-C",
      wsDir,
      "-c",
      "user.email=t@t",
      "-c",
      "user.name=t",
      "commit",
      "-q",
      "-m",
      `feat: ${opts.branch}`,
    ],
    { encoding: "utf8" },
  );

  if (opts.merged) {
    // Fast-forward main onto the branch so isBranchMerged() returns true.
    git("merge", "--ff-only", opts.branch);
  }

  // isBranchMerged() compares HEAD against origin/<base>, so the test fixture
  // needs a real remote with main pushed for "merged" cases.
  const remote = join(opts.parent, `${opts.name}-remote.git`);
  spawnSync("git", ["init", "-q", "--bare", "-b", "main", remote]);
  git("remote", "add", "origin", remote);
  git("push", "-q", "-u", "origin", "main");

  return { repo, wsDir };
}

// ── Tests ────────────────────────────────────────────────────────────────────

describe("getMergedWorkspaceCount", () => {
  test("returns 0 when no projects are registered", async () => {
    const summary = await getMergedWorkspaceCount();
    expect(summary.count).toBe(0);
    expect(summary.sample).toEqual([]);
  });

  test("returns 0 when registered workspaces have unmerged branches", async () => {
    const { repo, wsDir } = buildRepoWithWorktree({
      parent: testDir,
      name: "app",
      branch: "feature-x",
      merged: false,
    });
    registerProject("app", repo);
    registerWorkspace("app", repo, {
      dir: wsDir,
      branch: "feature-x",
      index: 1,
      created_at: new Date().toISOString(),
    });

    const summary = await getMergedWorkspaceCount();
    expect(summary.count).toBe(0);
  });

  test("counts merged workspaces and includes a sample", async () => {
    const a = buildRepoWithWorktree({
      parent: testDir,
      name: "app",
      branch: "feature-merged",
      merged: true,
    });
    registerProject("app", a.repo);
    registerWorkspace("app", a.repo, {
      dir: a.wsDir,
      branch: "feature-merged",
      index: 1,
      created_at: new Date().toISOString(),
    });

    const summary = await getMergedWorkspaceCount();
    expect(summary.count).toBe(1);
    expect(summary.sample).toEqual([
      { project: "app", branch: "feature-merged", dir: a.wsDir },
    ]);
  });

  test("sample is capped at 3 even when more are merged", async () => {
    const repo = join(testDir, "multi");
    mkdirSync(repo, { recursive: true });
    spawnSync("git", ["init", "-q", "-b", "main", repo]);
    writeFileSync(join(repo, "devhq.yaml"), MIN_YAML);
    spawnSync(
      "git",
      [
        "-C",
        repo,
        "-c",
        "user.email=t@t",
        "-c",
        "user.name=t",
        "add",
        "devhq.yaml",
      ],
      { encoding: "utf8" },
    );
    spawnSync(
      "git",
      [
        "-C",
        repo,
        "-c",
        "user.email=t@t",
        "-c",
        "user.name=t",
        "commit",
        "-q",
        "-m",
        "init",
      ],
      { encoding: "utf8" },
    );
    registerProject("multi", repo);

    for (let i = 1; i <= 5; i++) {
      const branch = `feat-${i}`;
      const wsDir = join(repo, "worktrees", branch);
      spawnSync("git", ["-C", repo, "worktree", "add", "-q", wsDir, "-b", branch]);
      writeFileSync(join(wsDir, `${branch}.md`), branch);
      spawnSync(
        "git",
        [
          "-C",
          wsDir,
          "-c",
          "user.email=t@t",
          "-c",
          "user.name=t",
          "add",
          ".",
        ],
      );
      spawnSync(
        "git",
        [
          "-C",
          wsDir,
          "-c",
          "user.email=t@t",
          "-c",
          "user.name=t",
          "commit",
          "-q",
          "-m",
          `feat ${i}`,
        ],
      );
      // Merge into main via no-ff so all five remain reachable in cherry.
      spawnSync(
        "git",
        [
          "-C",
          repo,
          "-c",
          "user.email=t@t",
          "-c",
          "user.name=t",
          "merge",
          "--no-ff",
          "-q",
          "-m",
          `merge ${branch}`,
          branch,
        ],
      );
      registerWorkspace("multi", repo, {
        dir: wsDir,
        branch,
        index: i,
        created_at: new Date().toISOString(),
      });
    }

    // Same remote-required setup as buildRepoWithWorktree: isBranchMerged
    // uses origin/<base>, so push main once at the end.
    const remote = join(testDir, "multi-remote.git");
    spawnSync("git", ["init", "-q", "--bare", "-b", "main", remote]);
    spawnSync("git", ["-C", repo, "remote", "add", "origin", remote]);
    spawnSync("git", ["-C", repo, "push", "-q", "-u", "origin", "main"]);

    const summary = await getMergedWorkspaceCount();
    expect(summary.count).toBe(5);
    expect(summary.sample.length).toBe(3);
  });

  test("skips workspaces whose dirs no longer exist", async () => {
    registerProject("ghost", "/nonexistent/repo");
    registerWorkspace("ghost", "/nonexistent/repo", {
      dir: "/nonexistent/ws",
      branch: "ghost-branch",
      index: 1,
      created_at: new Date().toISOString(),
    });

    const summary = await getMergedWorkspaceCount();
    expect(summary.count).toBe(0);
  });
});
