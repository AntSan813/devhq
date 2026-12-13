import { describe, expect, setDefaultTimeout, spyOn, test, afterAll, beforeAll } from "bun:test";

setDefaultTimeout(20_000);
import { mkdirSync, readFileSync, realpathSync, writeFileSync, rmSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { sessionOf } from "./helpers";
import {
  isGitRepo,
  fetchOrigin,
  remoteBranchExists,
  localBranchExists,
  worktreeAdd,
  worktreeRemove,
  worktreeList,
  currentBranch,
  uncommittedCount,
  commitsAheadBehind,
  lastCommitTimestamp,
  isBranchMerged,
  checkoutWork,
  checkoutTop,
  fileAtHead,
  ignoredFiles,
  worktreePrune,
  gitAsync,
  setGitAtTerminal,
  commitOf,
  isAncestor,
} from "../src/core/git";

// ── Test repo setup ─────────────────────────────────────────────────────────
// We create a bare repo as "origin" and clone it, so all remote operations work.

let bareDir: string;
let repoDir: string;

function git(args: string, cwd = repoDir) {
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
  if (result.exitCode !== 0) {
    throw new Error(`git ${args} failed: ${result.stderr.toString()}`);
  }
  return result.stdout.toString().trim();
}

beforeAll(() => {
  const rawBase = join(tmpdir(), `ws-git-test-${Date.now()}`);
  mkdirSync(rawBase, { recursive: true });
  const base = realpathSync(rawBase);

  // Create bare "remote" with main as default branch
  bareDir = join(base, "origin.git");
  mkdirSync(bareDir, { recursive: true });
  git("init --bare -b main", bareDir);

  // Create working repo and push to bare
  const seedDir = join(base, "seed");
  mkdirSync(seedDir, { recursive: true });
  git("init -b main", seedDir);
  writeFileSync(join(seedDir, "README.md"), "# test\n");
  git("add .", seedDir);
  git("commit -m 'initial commit'", seedDir);
  git(`remote add origin ${bareDir}`, seedDir);
  git("push -u origin main", seedDir);
  git("branch feature/existing", seedDir);
  git("push origin feature/existing", seedDir);

  // Clone from bare — this is our test repo with a proper origin
  repoDir = join(base, "repo");
  git(`clone ${bareDir} ${repoDir}`, base);
  // Ensure local branch for feature/existing
  git("branch feature/existing origin/feature/existing", repoDir);
});

afterAll(() => {
  // Prune worktrees first to avoid locked refs
  Bun.spawnSync(["git", "-C", repoDir, "worktree", "prune"]);
  const base = join(repoDir, "..");
  rmSync(base, { recursive: true, force: true });
});

// ── isGitRepo ───────────────────────────────────────────────────────────────

describe("isGitRepo", () => {
  test("returns true for a git repository", async () => {
    expect(await isGitRepo(repoDir)).toBe(true);
  });

  test("returns false for a non-git directory", async () => {
    const nonGitDir = join(repoDir, "..", "not-a-repo-" + Date.now());
    mkdirSync(nonGitDir, { recursive: true });
    expect(await isGitRepo(nonGitDir)).toBe(false);
    rmSync(nonGitDir, { recursive: true, force: true });
  });
});

// ── currentBranch ───────────────────────────────────────────────────────────

describe("currentBranch", () => {
  test("returns the current branch name", async () => {
    const branch = await currentBranch(repoDir);
    expect(branch).toBe("main");
  });
});

// ── commitOf, isAncestor ────────────────────────────────────────────────────

describe("commitOf and isAncestor: what a merged line compares (merged.ts)", () => {
  test("a commit's full id, or why git can't say", async () => {
    expect(await commitOf(repoDir, "HEAD")).toEqual({ commit: git("rev-parse HEAD") });
    expect(await commitOf(repoDir, "0123456789abcdef0123456789abcdef01234567")).toMatchObject({ why: expect.any(String) });
  });

  test("yes for itself and an ancestor, no for a descendant, and unknown for a commit this checkout hasn't got", async () => {
    const before = git("rev-parse HEAD");
    git("commit -q --allow-empty -m 'later'");
    const after = git("rev-parse HEAD");
    expect(await isAncestor(repoDir, after, after)).toBe(true);
    expect(await isAncestor(repoDir, before, after)).toBe(true);
    expect(await isAncestor(repoDir, after, before)).toBe(false);
    expect(await isAncestor(repoDir, after, "0123456789abcdef0123456789abcdef01234567")).toBeNull();
    git(`reset -q --hard ${before}`);
  });
});

// ── uncommittedCount ────────────────────────────────────────────────────────

describe("uncommittedCount", () => {
  test("returns 0 for clean repo", async () => {
    const count = await uncommittedCount(repoDir);
    expect(count).toBe(0);
  });

  test("counts uncommitted files", async () => {
    writeFileSync(join(repoDir, "dirty.txt"), "dirty\n");
    const count = await uncommittedCount(repoDir);
    expect(count).toBeGreaterThan(0);

    // Clean up
    rmSync(join(repoDir, "dirty.txt"));
  });

  test("counts each untracked file, even where his config hides them", async () => {
    git("config status.showUntrackedFiles no");
    mkdirSync(join(repoDir, "hidden"));
    writeFileSync(join(repoDir, "hidden", "a.txt"), "a\n");
    writeFileSync(join(repoDir, "hidden", "b.txt"), "b\n");
    try {
      expect(await uncommittedCount(repoDir)).toBe(2);
    } finally {
      rmSync(join(repoDir, "hidden"), { recursive: true });
      git("config --unset status.showUntrackedFiles");
    }
  });
});

// ── localBranchExists ───────────────────────────────────────────────────────

describe("localBranchExists", () => {
  test("returns true for existing branch", async () => {
    expect(await localBranchExists(repoDir, "main")).toBe(true);
  });

  test("returns true for feature branch", async () => {
    expect(await localBranchExists(repoDir, "feature/existing")).toBe(true);
  });

  test("returns false for non-existent branch", async () => {
    expect(await localBranchExists(repoDir, "does-not-exist")).toBe(false);
  });
});

// ── remoteBranchExists ──────────────────────────────────────────────────────

describe("remoteBranchExists", () => {
  test("returns true for remote branch", async () => {
    expect(await remoteBranchExists(repoDir, "main")).toBe(true);
  });

  test("returns true for remote feature branch", async () => {
    expect(await remoteBranchExists(repoDir, "feature/existing")).toBe(true);
  });

  test("returns false for non-existent remote branch", async () => {
    expect(await remoteBranchExists(repoDir, "does-not-exist")).toBe(false);
  });
});

// ── fetchOrigin ─────────────────────────────────────────────────────────────

describe("fetchOrigin", () => {
  test("succeeds with valid remote", async () => {
    // Should not throw
    await fetchOrigin(repoDir);
  });
});

// ── worktree operations ─────────────────────────────────────────────────────

describe("worktree lifecycle", () => {
  const wtPath = () =>
    join(repoDir, "..", `ws-wt-${Date.now()}-${Math.random().toString(36).slice(2)}`);

  test("a failed add never removes a worktree that was already at its path", async () => {
    const path = wtPath();
    await worktreeAdd(repoDir, path, "feature/existing", "main");
    writeFileSync(join(path, "work.txt"), "his\n");
    await expect(worktreeAdd(repoDir, path, `test/again-${Date.now()}`, "main")).rejects.toThrow(/Failed to create worktree/);
    expect(readFileSync(join(path, "work.txt"), "utf8")).toBe("his\n");
    expect((await worktreeList(repoDir)).some((w) => w.branch === "feature/existing")).toBe(true);
    await worktreeRemove(repoDir, path, { force: true });
  });

  test("worktreeList returns main worktree", async () => {
    const list = await worktreeList(repoDir);
    expect(list.length).toBeGreaterThanOrEqual(1);
    expect(list[0].branch).toBe("main");
  });

  test("add and remove worktree for existing local branch", async () => {
    const path = wtPath();

    await worktreeAdd(repoDir, path, "feature/existing", "main");

    const list = await worktreeList(repoDir);
    const added = list.find((w) => w.branch === "feature/existing");
    expect(added).toBeDefined();
    expect(added!.path).toBe(path);

    await worktreeRemove(repoDir, path, { force: true });

    const listAfter = await worktreeList(repoDir);
    const removed = listAfter.find((w) => w.branch === "feature/existing");
    expect(removed).toBeUndefined();
  });

  test("add worktree for new branch from base", async () => {
    const path = wtPath();
    const newBranch = `test/new-${Date.now()}`;

    await worktreeAdd(repoDir, path, newBranch, "main");

    const branch = await currentBranch(path);
    expect(branch).toBe(newBranch);

    // Cleanup
    await worktreeRemove(repoDir, path, { force: true });
    Bun.spawnSync(["git", "-C", repoDir, "branch", "-D", newBranch]);
  });

  test("worktreeAdd fails for invalid base branch", async () => {
    const path = wtPath();
    await expect(
      worktreeAdd(repoDir, path, "test/fail", "nonexistent-base"),
    ).rejects.toThrow(/Failed to create worktree/);
  });
});

// ── commitsAheadBehind / lastCommitTimestamp / isBranchMerged ────────────────
//
// These helpers drive `devhq status` and `devhq cleanup --stale`, so the fixtures
// exercise the real git scenarios they're meant to detect: ahead, behind,
// both, merged via merge-commit, and merged via squash.

describe("commit tracking helpers", () => {
  const wt = (name: string) =>
    join(repoDir, "..", `ws-commits-${name}-${Date.now()}-${Math.random().toString(36).slice(2)}`);

  test("commitsAheadBehind returns 0/0 for a fresh branch off origin/main", async () => {
    const path = wt("even");
    const branch = `test/even-${Date.now()}`;
    await worktreeAdd(repoDir, path, branch, "main");

    const result = await commitsAheadBehind(path, "main");
    expect(result).toEqual({ ahead: 0, behind: 0 });

    await worktreeRemove(repoDir, path, { force: true });
    Bun.spawnSync(["git", "-C", repoDir, "branch", "-D", branch]);
  });

  test("commitsAheadBehind detects ahead commits", async () => {
    const path = wt("ahead");
    const branch = `test/ahead-${Date.now()}`;
    await worktreeAdd(repoDir, path, branch, "main");

    writeFileSync(join(path, "a.txt"), "a\n");
    git("add a.txt", path);
    git("commit -m 'add a'", path);
    writeFileSync(join(path, "b.txt"), "b\n");
    git("add b.txt", path);
    git("commit -m 'add b'", path);

    const result = await commitsAheadBehind(path, "main");
    expect(result).toEqual({ ahead: 2, behind: 0 });

    await worktreeRemove(repoDir, path, { force: true });
    Bun.spawnSync(["git", "-C", repoDir, "branch", "-D", branch]);
  });

  test("commitsAheadBehind detects behind commits after main advances", async () => {
    // Advance main on the bare remote, then check a workspace that forked earlier.
    const path = wt("behind");
    const branch = `test/behind-${Date.now()}`;
    await worktreeAdd(repoDir, path, branch, "main");

    // Advance main in the main repo and push
    git("checkout main", repoDir);
    writeFileSync(join(repoDir, "advance.txt"), "advance\n");
    git("add advance.txt", repoDir);
    git("commit -m 'advance main'", repoDir);
    git("push origin main", repoDir);

    // Fetch in the worktree so origin/main is fresh
    await fetchOrigin(path);

    const result = await commitsAheadBehind(path, "main");
    expect(result).toEqual({ ahead: 0, behind: 1 });

    await worktreeRemove(repoDir, path, { force: true });
    Bun.spawnSync(["git", "-C", repoDir, "branch", "-D", branch]);
  });

  test("lastCommitTimestamp returns a reasonable unix time", async () => {
    const ts = await lastCommitTimestamp(repoDir);
    expect(ts).not.toBeNull();
    const now = Math.floor(Date.now() / 1000);
    // Within the last hour — test repo was just created
    expect(ts!).toBeGreaterThan(now - 3600);
    expect(ts!).toBeLessThanOrEqual(now);
  });

  test("isBranchMerged is false for a branch with unique commits", async () => {
    const path = wt("unmerged");
    const branch = `test/unmerged-${Date.now()}`;
    await worktreeAdd(repoDir, path, branch, "main");

    writeFileSync(join(path, "unique.txt"), "unique\n");
    git("add unique.txt", path);
    git("commit -m 'unique change'", path);

    expect(await isBranchMerged(path, "main")).toBe(false);

    await worktreeRemove(repoDir, path, { force: true });
    Bun.spawnSync(["git", "-C", repoDir, "branch", "-D", branch]);
  });

  test("isBranchMerged is true after a merge commit integrates the branch", async () => {
    const path = wt("merged");
    const branch = `test/merged-${Date.now()}`;
    await worktreeAdd(repoDir, path, branch, "main");

    writeFileSync(join(path, "merge-me.txt"), "merge\n");
    git("add merge-me.txt", path);
    git("commit -m 'merge-me'", path);

    // Merge the branch into main and push
    git("checkout main", repoDir);
    git(`merge --no-ff ${branch} -m 'merge branch'`, repoDir);
    git("push origin main", repoDir);

    // Fetch in the workspace so origin/main catches up
    await fetchOrigin(path);

    expect(await isBranchMerged(path, "main")).toBe(true);

    await worktreeRemove(repoDir, path, { force: true });
    Bun.spawnSync(["git", "-C", repoDir, "branch", "-D", branch]);
  });

  test("isBranchMerged is true for a squash-merged branch (git cherry patch equivalence)", async () => {
    const path = wt("squash");
    const branch = `test/squash-${Date.now()}`;
    await worktreeAdd(repoDir, path, branch, "main");

    writeFileSync(join(path, "squash-me.txt"), "squash-content\n");
    git("add squash-me.txt", path);
    git("commit -m 'squash candidate'", path);

    // Squash-merge into main: pick up the tree changes with a single new commit
    git("checkout main", repoDir);
    writeFileSync(join(repoDir, "squash-me.txt"), "squash-content\n");
    git("add squash-me.txt", repoDir);
    git("commit -m 'squashed from branch'", repoDir);
    git("push origin main", repoDir);

    await fetchOrigin(path);

    expect(await isBranchMerged(path, "main")).toBe(true);

    await worktreeRemove(repoDir, path, { force: true });
    Bun.spawnSync(["git", "-C", repoDir, "branch", "-D", branch]);
  });
});

describe("checkoutWork: a look that can't hold anything up", () => {
  test("a git that doesn't answer in time (a stalled fsmonitor hook) reads as a checkout git can't read, which is at risk", () => {
    const dir = join(tmpdir(), `ws-git-hang-${Date.now()}`);
    mkdirSync(dir, { recursive: true });
    git("init -q -b main", dir);
    writeFileSync(join(dir, "a"), "a\n");
    git("add a && git commit -q -m a", dir);
    const hook = join(dir, "..", `hang-${Date.now()}.sh`);
    writeFileSync(hook, "#!/bin/sh\nsleep 30\n", { mode: 0o755 });
    git(`config core.fsmonitor ${hook}`, dir);
    const at = Date.now();
    const work = checkoutWork(dir, "main", { timeoutMs: 300 });
    expect(Date.now() - at).toBeLessThan(5_000);
    expect(work).toEqual({ readable: false, why: "git status didn't answer within 1 s" });
    rmSync(dir, { recursive: true, force: true });
    rmSync(hook, { force: true });
  });
});

describe("every git call is bounded, and stopped with the watcher (Codex C2)", () => {
  /** A checkout of its own whose `git status` hangs (a stalled fsmonitor hook), and a remote whose fetch hangs. */
  function stalled(): { dir: string; done(): void } {
    const dir = join(tmpdir(), `ws-git-stalled-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    mkdirSync(dir, { recursive: true });
    git("init -q -b main", dir);
    writeFileSync(join(dir, "a"), "a\n");
    git("add a && git commit -q -m a", dir);
    const hook = `${dir}.hang.sh`;
    writeFileSync(hook, "#!/bin/sh\nsleep 30\n", { mode: 0o755 });
    git(`config core.fsmonitor ${hook}`, dir);
    git("config protocol.ext.allow always", dir);
    git(`remote add origin "ext::sleep 30"`, dir);
    return { dir, done: () => (rmSync(dir, { recursive: true, force: true }), rmSync(hook, { force: true })) };
  }
  const stopIn = (ms: number) => {
    const ac = new AbortController();
    setTimeout(() => ac.abort(), ms);
    return ac.signal;
  };

  test("a look that hangs, and a fetch that hangs, let go as soon as the watcher stops", async () => {
    const { dir, done } = stalled();
    try {
      let at = Date.now();
      expect(await uncommittedCount(dir, { signal: stopIn(200) })).toBe(0);
      expect(Date.now() - at).toBeLessThan(5_000);
      at = Date.now();
      const fetched = await fetchOrigin(dir, { signal: stopIn(200) }).then(() => "fetched", (e: Error) => e.message);
      expect(fetched).toStartWith("Failed to fetch from origin");
      expect(Date.now() - at).toBeLessThan(5_000);
    } finally {
      done();
    }
  }, 20_000);

  test("every call it makes has a limit: the sync ones a spawn timeout, the async ones run-bounded's own process group", async () => {
    const sync: { argv: string; timeout: unknown }[] = [];
    const spawned: { argv: string; detached: unknown }[] = [];
    const realSync = Bun.spawnSync;
    const realSpawn = Bun.spawn;
    const syncSpy = spyOn(Bun, "spawnSync").mockImplementation(((cmd: string[], o: { timeout?: number } = {}) => {
      if (cmd[0] === "git") sync.push({ argv: cmd.slice(3).join(" "), timeout: o.timeout });
      return realSync(cmd as never, o as never);
    }) as never);
    const spawnSpy = spyOn(Bun, "spawn").mockImplementation(((cmd: string[], o: { detached?: boolean } = {}) => {
      if (cmd[0] === "git") spawned.push({ argv: cmd.slice(3).join(" "), detached: o.detached });
      return realSpawn(cmd as never, o as never);
    }) as never);
    try {
      fileAtHead(repoDir, "README.md");
      checkoutTop(repoDir);
      checkoutWork(repoDir, "main");
      ignoredFiles(repoDir);
      worktreePrune(repoDir);
      await isGitRepo(repoDir);
      await uncommittedCount(repoDir);
      await isBranchMerged(repoDir, "main");
      await commitsAheadBehind(repoDir, "main");
      await lastCommitTimestamp(repoDir);
      await currentBranch(repoDir);
      await worktreeList(repoDir);
      await localBranchExists(repoDir, "main");
      await remoteBranchExists(repoDir, "main");
      await fetchOrigin(repoDir);
    } finally {
      syncSpy.mockRestore();
      spawnSpy.mockRestore();
    }
    expect(sync.length).toBeGreaterThanOrEqual(5);
    expect(sync.filter((c) => !(typeof c.timeout === "number" && c.timeout > 0))).toEqual([]);
    expect(spawned.length).toBeGreaterThanOrEqual(10);
    expect(spawned.filter((c) => c.detached !== true)).toEqual([]);
  });
});

describe("a command he runs at a terminal waits on git, and leaves git that terminal (Codex's review of S3-fix2, #3 and #4)", () => {
  /** A checkout whose `git status` takes a second: a slow fsmonitor hook, which then gives up, so status goes on. */
  function slow(): { dir: string; done(): void } {
    const dir = join(tmpdir(), `ws-git-slow-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    mkdirSync(dir, { recursive: true });
    git("init -q -b main", dir);
    writeFileSync(join(dir, "a"), "a\n");
    git("add a && git commit -q -m a", dir);
    const hook = `${dir}.slow.sh`;
    writeFileSync(hook, "#!/bin/sh\nsleep 1\nexit 1\n", { mode: 0o755 });
    git(`config core.fsmonitor ${hook}`, dir);
    return { dir, done: () => (rmSync(dir, { recursive: true, force: true }), rmSync(hook, { force: true })) };
  }
  const atTerminal = async <T>(fn: () => Promise<T> | T): Promise<T> => {
    setGitAtTerminal(true);
    try {
      return await fn();
    } finally {
      setGitAtTerminal(false);
    }
  };

  test("a git slower than the watcher's limit is waited for at the terminal, sync and async", async () => {
    const { dir, done } = slow();
    try {
      expect(checkoutWork(dir, "main", { timeoutMs: 300 })).toEqual({ readable: false, why: "git status didn't answer within 1 s" });
      expect((await gitAsync(dir, ["status", "--porcelain"], { timeoutMs: 300 })).ok).toBe(false);
      expect(await atTerminal(() => checkoutWork(dir, "main", { timeoutMs: 300 }))).toMatchObject({ readable: true, uncommitted: [] });
      expect(await atTerminal(() => gitAsync(dir, ["status", "--porcelain"], { timeoutMs: 300 }))).toMatchObject({ ok: true, stdout: "" });
    } finally {
      done();
    }
  }, 20_000);

  test("at the terminal git runs in devhq's own session, so a passphrase or password prompt reaches him; the watcher's has a session of its own", async () => {
    const own = String(sessionOf(process.pid) ?? "");
    // A git alias run by the shell git starts says which session it is in (POSIX getsid works on Linux and macOS).
    const asked = async () =>
      (await gitAsync(repoDir, ["-c", "alias.session=!python3 -c 'import os; print(os.getsid(0))'", "session"])).stdout.trim();
    expect(own).not.toBe("");
    expect(await asked()).not.toBe(own);
    expect(await atTerminal(asked)).toBe(own);
  });

  test.skipIf(!Bun.which("script"))("devhq run at a terminal gives git that terminal; run with no terminal (an agent's, a hook's) it doesn't", () => {
    const dir = join(tmpdir(), `ws-git-cli-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    const bin = join(dir, "bin");
    const empty = join(dir, "empty");
    mkdirSync(bin, { recursive: true });
    mkdirSync(empty);
    // A git that says, before it runs the real one, whether it leads a session of its own and has a terminal for stdin.
    const seen = join(dir, "seen");
    writeFileSync(
      join(bin, "git"),
      `#!/bin/sh\n{ [ "$(python3 -c 'import os; print(os.getsid(0))')" = "$$" ] && echo own-session || echo devhq-session; [ -t 0 ] && echo terminal || echo no-terminal; } >> '${seen}'\nexec '${Bun.which("git")}' "$@"\n`,
      { mode: 0o755 },
    );
    const entry = join(import.meta.dir, "..", "src", "index.ts");
    const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, HOME: dir, DEVHQ_HOME: dir };
    // devhq init asks git first whether it is in a repository; here it isn't, so it stops there.
    const firstGit = () => readFileSync(seen, "utf8").split("\n").slice(0, 2);
    const scriptArgv =
      process.platform === "darwin"
        ? ["script", "-q", "/dev/null", process.execPath, "run", entry, "init"]
        : ["script", "-qec", `'${process.execPath}' run '${entry}' init`, "/dev/null"];
    try {
      Bun.spawnSync(scriptArgv, { cwd: empty, env, stdin: "ignore" });
      expect(firstGit()).toEqual(["devhq-session", "terminal"]);
      rmSync(seen);
      Bun.spawnSync([process.execPath, "run", entry, "init"], { cwd: empty, env, stdin: "ignore" });
      expect(firstGit()).toEqual(["own-session", "no-terminal"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);
});
