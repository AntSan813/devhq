/**
 * devhq's git hooks in real temp repos: the chain to the repo's own hooks,
 * the co-author trailer, the secret scan (a stand-in TruffleHog, and the
 * real one when it is installed), and the pre-push wall an older devhq
 * wrote, gone at the next install.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "fs";
import { join } from "path";
import { readConfig } from "../src/core/config";
import { CLIENT_HOOKS, hookFiles, hooksDirOf, installGitHooks, MANAGED_MARK } from "../src/core/githooks";
import { registerProject } from "../src/core/registry";
import { createWorkspace } from "../src/core/workspace-create";
import { getWorkspaceByDir, type Workspace } from "../src/core/workspaces";
import { tmpDir } from "./helpers";
import { STANDIN_BIN } from "./standins";
import { git, setupWorld, teardownWorld, type World } from "./workspace-fixtures";

let world: World;
beforeEach(() => {
  world = setupWorld();
});
afterEach(() => {
  teardownWorld();
});

/** A PATH with git, sh and jq but no TruffleHog, and with `extra` first. */
const pathWith = (extra?: string) => [extra, "/usr/bin", "/bin"].filter(Boolean).join(":");

/** git in `cwd` as a hook sees the world: this env only, no agent unless said. */
function run(cwd: string, args: string[], env: Record<string, string> = {}) {
  const r = spawnSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "-C", cwd, ...args], {
    encoding: "utf8",
    env: { HOME: world.dir, PATH: pathWith(), ...env },
  });
  return { status: r.status, out: r.stdout, err: r.stderr };
}

async function workspace(): Promise<{ ws: Workspace; checkout: string; repo: string; remote: string }> {
  const { repo, config } = world.project("app");
  const { workspace: ws } = await createWorkspace({ projectRoot: repo, config, branch: "feat" });
  const checkout = join(ws.dir, "app");
  writeFileSync(join(checkout, "a.txt"), "a\n");
  git(checkout, "add", "a.txt");
  git(checkout, "commit", "-q", "-m", "work");
  return { ws, checkout, repo, remote: join(world.dir, "app-remote.git") };
}

const remoteSha = (remote: string, branch: string) => spawnSync("git", ["-C", remote, "rev-parse", "--verify", "-q", `refs/heads/${branch}`], { encoding: "utf8" }).stdout.trim();

describe("the hooks' files", () => {
  test("every hook git runs by name, each marked as devhq's, beside the chain they share; pre-push only runs the repo's own", () => {
    const files = hookFiles();
    expect(Object.keys(files).sort()).toEqual(["devhq-chain.sh", ...CLIENT_HOOKS].sort());
    for (const text of Object.values(files)) expect(text).toContain(MANAGED_MARK);
    expect(files["post-checkout"]).toContain('devhq_chain post-checkout "$@"');
    expect(files["pre-push"]).toBe(files["post-checkout"].replaceAll("post-checkout", "pre-push"));
  });
});

describe("installing them", () => {
  test("create points the worktree's own hooks path at the workspace's githooks/; the main checkout is untouched", async () => {
    const { ws, checkout, repo } = await workspace();
    const dir = hooksDirOf(ws);
    expect(dir).toBe(join(ws.dir, ".devhq", "githooks"));
    expect(run(checkout, ["config", "core.hooksPath"]).out.trim()).toBe(dir);
    expect(run(repo, ["config", "core.hooksPath"]).status).toBe(1);
    expect(run(repo, ["config", "--local", "extensions.worktreeConfig"]).out.trim()).toBe("true");
    expect(existsSync(join(dir, "pre-push"))).toBe(true);
    // Nothing of it shows in the checkout.
    expect(git(checkout, "status", "--porcelain")).toBe("");
  });

  test("its undo takes back the files and every setting it changed; a worktree with a hooks path of its own is left", async () => {
    const { ws, checkout, repo } = await workspace();
    git(checkout, "config", "--worktree", "--unset", "core.hooksPath");
    git(repo, "config", "--local", "--unset", "extensions.worktreeConfig");
    const dir = hooksDirOf(ws);
    spawnSync("rm", ["-rf", dir]);
    const install = installGitHooks(getWorkspaceByDir(ws.dir)!);
    expect(install.installed).toEqual([checkout]);
    install.undo();
    expect(existsSync(dir)).toBe(false);
    expect(run(checkout, ["config", "core.hooksPath"]).status).toBe(1);
    expect(run(repo, ["config", "--local", "extensions.worktreeConfig"]).status).toBe(1);

    git(repo, "config", "--local", "extensions.worktreeConfig", "true");
    git(checkout, "config", "--worktree", "core.hooksPath", "/his/hooks");
    expect(installGitHooks(getWorkspaceByDir(ws.dir)!).skipped).toEqual([`${checkout}: it has a hooks path of its own (/his/hooks)`]);
    expect(run(checkout, ["config", "core.hooksPath"]).out.trim()).toBe("/his/hooks");
  });

  test("worktree settings he turned on himself, in any spelling git takes, are his: left as written, and not taken back by an undo", async () => {
    const { ws, checkout, repo } = await workspace();
    git(checkout, "config", "--worktree", "--unset", "core.hooksPath");
    git(repo, "config", "--local", "extensions.worktreeConfig", "yes");
    const install = installGitHooks(getWorkspaceByDir(ws.dir)!);
    expect(install.installed).toEqual([checkout]);
    expect(run(repo, ["config", "--local", "extensions.worktreeConfig"]).out.trim()).toBe("yes");
    install.undo();
    expect(run(repo, ["config", "--local", "extensions.worktreeConfig"]).out.trim()).toBe("yes");
    expect(run(checkout, ["config", "core.hooksPath"]).status).toBe(1);
  });
});

describe("two creates in one project at once", () => {
  test("the one that turned worktree settings on fails: its undo leaves them on, since the other's hooks rely on them", async () => {
    const { repo, config } = world.project("app");
    expect(run(repo, ["config", "--local", "extensions.worktreeConfig"]).status).toBe(1);
    let other: Workspace | null = null;
    const failed = await createWorkspace(
      { projectRoot: repo, config, branch: "first" },
      {
        onStep: async (step) => {
          if (step !== "write the agent primer") return;
          // The first has turned them on and installed its hooks; the second, made now, finds them on.
          other = (await createWorkspace({ projectRoot: repo, config, branch: "second" })).workspace;
          throw new Error("the first create fails here");
        },
      },
    ).catch((err: unknown) => err);
    expect(String(failed)).toContain("the first create fails here");
    expect(getWorkspaceByDir(join(config.project.workspaces_dir, "first"))).toBeNull();
    expect(run(repo, ["config", "--local", "extensions.worktreeConfig"]).out.trim()).toBe("true");
    const checkout = join(other!.dir, "app");
    expect(run(checkout, ["config", "core.hooksPath"]).out.trim()).toBe(hooksDirOf(other!));
    expect(run(repo, ["config", "core.hooksPath"]).status).toBe(1);
  });

  test("with no other worktree relying on them, the failed create's undo turns them off again", async () => {
    const { repo, config } = world.project("app");
    const failed = await createWorkspace(
      { projectRoot: repo, config, branch: "alone" },
      {
        onStep: (step) => {
          if (step === "write the agent primer") throw new Error("it fails here");
        },
      },
    ).catch((err: unknown) => err);
    expect(String(failed)).toContain("it fails here");
    expect(run(repo, ["config", "--local", "extensions.worktreeConfig"]).status).toBe(1);
  });
});

describe("installing them leaves the repo's other checkouts working", () => {
  /** git in `dir` works as the checkout it is: status runs, and the top it names is `dir` itself, not another checkout's. */
  const works = (dir: string) => {
    const status = run(dir, ["status", "--porcelain"]);
    return { dir, status: status.status, err: status.err, top: run(dir, ["rev-parse", "--show-toplevel"]).out.trim() };
  };
  const working = (dir: string) => ({ dir, status: 0, err: "", top: realpathSync(dir) });

  /** Two worktrees of his beside `repo`'s, made before devhq's. */
  const siblings = (repo: string): string[] =>
    ["sib1", "sib2"].map((b) => {
      const dir = join(world.dir, b);
      git(repo, "worktree", "add", "-q", "-b", b, dir);
      return dir;
    });

  /** The project's checkout as a worktree of a bare repo (`git clone --bare`, then `git worktree add`), its bare repo saying so in `bare`'s spelling. */
  function bareLayout(bare: string): { main: string; common: string } {
    const { repo: seed } = world.project("app");
    const common = join(world.dir, "app.git");
    git(world.dir, "clone", "-q", "--bare", seed, common);
    git(common, "config", "core.bare", bare);
    git(common, "config", "remote.origin.url", join(world.dir, "app-remote.git"));
    git(common, "config", "remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*");
    git(common, "fetch", "-q", "origin");
    const main = join(world.dir, "app-main");
    git(common, "worktree", "add", "-q", main, "main");
    registerProject("app", main);
    return { main, common };
  }

  async function create(projectRoot: string) {
    const { workspace: ws } = await createWorkspace({ projectRoot, config: readConfig(projectRoot).config, branch: "feat" });
    return { ws, checkout: join(ws.dir, "app") };
  }

  test("core.bare = false, as every clone has it: installed, and the main checkout and his two worktrees still work", async () => {
    const { repo } = world.project("app");
    git(repo, "config", "core.bare", "false");
    const sibs = siblings(repo);
    const { ws, checkout } = await create(repo);
    expect(run(checkout, ["config", "core.hooksPath"]).out.trim()).toBe(hooksDirOf(ws));
    expect(run(repo, ["config", "--type=bool", "extensions.worktreeConfig"]).out.trim()).toBe("true");
    for (const dir of [repo, ...sibs, checkout]) expect(works(dir)).toEqual(working(dir));
  });

  test("a bare repo's core.bare = yes: not installed, and why; the bare repo stays bare and every checkout of it still works", async () => {
    const { main, common } = bareLayout("yes");
    const sibs = siblings(main);
    const { ws, checkout } = await create(main);
    expect(run(common, ["rev-parse", "--is-bare-repository"]).out.trim()).toBe("true");
    for (const dir of [main, ...sibs, checkout]) expect(works(dir)).toEqual(working(dir));
    expect(run(checkout, ["config", "core.hooksPath"]).status).toBe(1);
    expect(run(common, ["config", "--local", "extensions.worktreeConfig"]).status).toBe(1);
    const again = installGitHooks(getWorkspaceByDir(ws.dir)!);
    expect(again.installed).toEqual([]);
    expect(again.skipped).toEqual([expect.stringMatching(new RegExp(`^${checkout}: its repo's shared config says core.bare is true`))]);
  });

  test("core.worktree in the shared config (a submodule's, a separate git folder's): not installed, and every checkout still works in its own folder", async () => {
    const { repo } = world.project("app");
    git(repo, "init", "-q", `--separate-git-dir=${join(world.dir, "app-gitdir")}`);
    git(repo, "config", "core.worktree", repo);
    const sibs = siblings(repo);
    writeFileSync(join(sibs[0], "mine.txt"), "his\n");
    const { ws, checkout } = await create(repo);
    for (const dir of [repo, ...sibs, checkout]) expect(works(dir)).toEqual(working(dir));
    expect(run(sibs[0], ["status", "--porcelain"]).out).toBe("?? mine.txt\n");
    expect(run(checkout, ["config", "core.hooksPath"]).status).toBe(1);
    expect(installGitHooks(getWorkspaceByDir(ws.dir)!).skipped).toEqual([
      expect.stringMatching(new RegExp(`^${checkout}: its repo's shared config sets core.worktree \\(${repo}\\)`)),
    ]);
  });
});

describe("a workspace with an older blocking pre-push hook", () => {
  test("the next install writes the plain chain over it, and a push to a base branch goes", async () => {
    const { ws, checkout, remote } = await workspace();
    const wall = join(hooksDirOf(ws), "pre-push");
    writeFileSync(wall, "#!/bin/sh\n# devhq-managed-git-hook: pre-push.\necho 'blocked' >&2\nexit 1\n");
    chmodSync(wall, 0o755);
    expect(run(checkout, ["push", "origin", "HEAD:main"]).status).toBe(1);

    expect(installGitHooks(getWorkspaceByDir(ws.dir)!).skipped).toEqual([]);
    expect(readFileSync(wall, "utf8")).toBe(hookFiles()["pre-push"]);
    expect(run(checkout, ["push", "origin", "HEAD:main"]).status).toBe(0);
    expect(remoteSha(remote, "main")).toBe(git(checkout, "rev-parse", "HEAD").trim());
  });
});

describe("the chain to the repo's own hooks", () => {
  /** A hook of his that writes what it was given into `log`. */
  const hisHook = (dir: string, name: string, log: string, exit = 0) => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, name), `#!/bin/sh\n{ echo "args: $*"; cat; } >> ${log}\nexit ${exit}\n`);
    chmodSync(join(dir, name), 0o755);
  };

  test("the repo's .git/hooks pre-push runs through devhq's, with its arguments and the refs on stdin; its refusal stands", async () => {
    const { checkout, repo, remote } = await workspace();
    const log = join(world.dir, "his.log");
    hisHook(join(repo, ".git", "hooks"), "pre-push", log);
    expect(run(checkout, ["push", "origin", "feat"]).status).toBe(0);
    const said = readFileSync(log, "utf8");
    expect(said).toContain(`args: origin ${remote}`);
    expect(said).toMatch(/^refs\/heads\/feat [0-9a-f]{40} refs\/heads\/feat [0-9a-f]{40}$/m);

    hisHook(join(repo, ".git", "hooks"), "pre-push", log, 1);
    writeFileSync(join(checkout, "b.txt"), "b\n");
    git(checkout, "add", "b.txt");
    git(checkout, "commit", "-q", "-m", "more");
    expect(run(checkout, ["push", "origin", "feat"]).status).toBe(1);
  });

  test("a hooks path set in a file his config includes is the one chained: the repo's include.path, and his global includeIf", async () => {
    const { checkout, remote } = await workspace();
    const log = join(world.dir, "included.log");
    const hooks = join(world.dir, "included-hooks");
    hisHook(hooks, "pre-push", log, 17);
    const included = join(world.dir, "hooks.gitconfig");
    writeFileSync(included, `[core]\n\thooksPath = ${hooks}\n`);
    git(checkout, "config", "--local", "include.path", included);
    const pushed = run(checkout, ["push", "origin", "feat"]);
    expect([pushed.status, readFileSync(log, "utf8")]).toEqual([1, expect.stringContaining(`args: origin ${remote}`)]);
    expect(remoteSha(remote, "feat")).toBe("");

    // The same file, reached only through his global config, for the repos under this folder.
    git(checkout, "config", "--local", "--unset", "include.path");
    writeFileSync(join(world.dir, ".gitconfig"), `[includeIf "gitdir:${world.dir}/"]\n\tpath = ${included}\n`);
    writeFileSync(log, "");
    expect(run(checkout, ["push", "origin", "feat"]).status).toBe(1);
    expect(readFileSync(log, "utf8")).toContain(`args: origin ${remote}`);
    expect(remoteSha(remote, "feat")).toBe("");
  });

  test("a hooks path the repo sets itself (husky's), relative to the checkout, is the one chained; hooks devhq has nothing for run too", async () => {
    const { checkout } = await workspace();
    const log = join(world.dir, "husky.log");
    hisHook(join(checkout, ".husky"), "post-commit", log);
    git(checkout, "config", "--local", "core.hooksPath", ".husky");
    writeFileSync(join(checkout, "c.txt"), "c\n");
    git(checkout, "add", "c.txt");
    expect(run(checkout, ["commit", "-q", "-m", "c"]).status).toBe(0);
    expect(readFileSync(log, "utf8")).toContain("args: ");
  });
});

describe("commit-msg: the co-author trailer", () => {
  async function commitAs(env: Record<string, string>, message = "change") {
    const { checkout, repo } = await workspace();
    writeFileSync(join(checkout, "d.txt"), "d\n");
    git(checkout, "add", "d.txt");
    expect(run(checkout, ["commit", "-q", "-m", message], env).status).toBe(0);
    return { body: git(checkout, "log", "-1", "--format=%B").trim(), checkout, repo };
  }

  test("an agent's commit names it: Codex, Claude, or an agent devhq can't name", async () => {
    expect((await commitAs({ DEVHQ_LAUNCH_ID: "L1", CODEX_THREAD_ID: "x" })).body).toBe("change\n\nCo-Authored-By: Codex <agent@devhq.invalid>");
  });

  test("Claude's, by the variable it sets", async () => {
    expect((await commitAs({ DEVHQ_LAUNCH_ID: "L1", CLAUDECODE: "1" })).body).toEndWith("Co-Authored-By: Claude <noreply@anthropic.com>");
  });

  test("one already there is kept, any case; his own commits get none", async () => {
    expect((await commitAs({ DEVHQ_LAUNCH_ID: "L1" }, "change\n\nCo-authored-by: Someone <s@x>")).body).toBe("change\n\nCo-authored-by: Someone <s@x>");
  });

  test("his commit, with no launch id, has no trailer; the repo's own commit-msg still runs and sees the message", async () => {
    const { checkout, repo } = await workspace();
    const log = join(world.dir, "msg.log");
    writeFileSync(join(repo, ".git", "hooks", "commit-msg"), `#!/bin/sh\ncat "$1" >> ${log}\n`);
    chmodSync(join(repo, ".git", "hooks", "commit-msg"), 0o755);
    writeFileSync(join(checkout, "e.txt"), "e\n");
    git(checkout, "add", "e.txt");
    expect(run(checkout, ["commit", "-q", "-m", "mine"]).status).toBe(0);
    expect(git(checkout, "log", "-1", "--format=%B").trim()).toBe("mine");
    expect(run(checkout, ["commit", "-q", "--allow-empty", "-m", "agent's"], { DEVHQ_LAUNCH_ID: "L1" }).status).toBe(0);
    expect(readFileSync(log, "utf8")).toContain("agent's\n\nCo-Authored-By: An agent <agent@devhq.invalid>");
  });
});

describe("pre-commit: the secret scan", () => {
  /** A stand-in trufflehog: a finding for every staged file holding SECRET, as the real one reports it (183 with --fail). */
  function standinTrufflehog(): string {
    const bin = tmpDir();
    writeFileSync(
      join(bin, "trufflehog"),
      `#!/bin/sh
dir=$(eval echo "\\$$#")
found=0
for f in $(grep -rl SECRET "$dir"); do
  echo "{\\"SourceMetadata\\":{\\"Data\\":{\\"Filesystem\\":{\\"file\\":\\"$f\\",\\"line\\":2}}},\\"DetectorName\\":\\"Stand-in\\",\\"Raw\\":\\"the-value\\"}"
  found=1
done
[ $found -eq 1 ] && exit 183
exit 0
`,
    );
    chmodSync(join(bin, "trufflehog"), 0o755);
    return bin;
  }

  const stage = (checkout: string, name: string, text: string) => {
    mkdirSync(join(checkout, name, ".."), { recursive: true });
    writeFileSync(join(checkout, name), text);
    git(checkout, "add", name);
  };

  test("a finding refuses the commit, naming its file, line and detector and never its value", async () => {
    const { checkout } = await workspace();
    const env = { PATH: pathWith(standinTrufflehog()) };
    stage(checkout, "src/config.ts", "x\nSECRET\n");
    stage(checkout, "ok.txt", "fine\n");
    const r = run(checkout, ["commit", "-q", "-m", "leak"], env);
    expect(r.status).toBe(1);
    expect(r.err).toContain("  src/config.ts:2 Stand-in");
    expect(r.err).not.toContain("the-value");
    // The scan read what is staged, not what is on disk.
    writeFileSync(join(checkout, "src/config.ts"), "x\n");
    expect(run(checkout, ["commit", "-q", "-m", "leak"], env).status).toBe(1);
    git(checkout, "add", "src/config.ts");
    expect(run(checkout, ["commit", "-q", "-m", "clean"], env).status).toBe(0);
  });

  test("with no TruffleHog it says so once, and doesn't block", async () => {
    const { checkout } = await workspace();
    stage(checkout, "f.txt", "SECRET\n");
    const first = run(checkout, ["commit", "-q", "-m", "one"]);
    expect([first.status, first.err]).toEqual([0, expect.stringContaining("TruffleHog isn't installed")]);
    stage(checkout, "g.txt", "g\n");
    const second = run(checkout, ["commit", "-q", "-m", "two"]);
    expect([second.status, second.err]).toEqual([0, ""]);
  });

  test("an agent's commit is scanned as his are, and the hook reports nothing to devhq (its scan receipt went with Receipts, acme-223)", async () => {
    const { checkout } = await workspace();
    const agent = (path: string) => ({ DEVHQ_LAUNCH_ID: "L-scan", CLAUDECODE: "1", PATH: path });
    const withScanner = pathWith(standinTrufflehog());
    stage(checkout, "ok.txt", "fine\n");
    expect(run(checkout, ["commit", "-q", "-m", "agent's"], agent(withScanner)).status).toBe(0);
    stage(checkout, "leak.ts", "SECRET\n");
    expect(run(checkout, ["commit", "-q", "-m", "agent's"], agent(withScanner)).status).toBe(1);
    git(checkout, "rm", "-q", "--cached", "leak.ts");
    stage(checkout, "more.txt", "more\n");
    expect(run(checkout, ["commit", "-q", "-m", "agent's"], agent(pathWith())).status).toBe(0);
    expect(hookFiles()["pre-commit"]).not.toContain("agent hook");
  }, 30_000);

  // The machine's own, behind the stand-in the run's PATH starts with.
  const real = Bun.which("trufflehog", { PATH: (process.env.PATH ?? "").split(":").filter((dir) => dir !== STANDIN_BIN).join(":") }) ?? "";
  test.skipIf(!real)("the real TruffleHog, offline: a live-looking key is refused by its detector", async () => {
    const { checkout } = await workspace();
    // Built here, so this file holds no key a scanner would flag.
    const key = ["sk", "live", "51H8x2LKj3l4m5n6o7p8q9r0s1t2u3v4w5x6y7z8A9B0C1D2E3F4G5H6I7J8K9L0M"].join("_");
    stage(checkout, "pay.py", `stripe = "${key}"\n`);
    const r = run(checkout, ["commit", "-q", "-m", "key"], { PATH: pathWith(join(real, "..")) });
    expect(r.status).toBe(1);
    expect(r.err).toContain("  pay.py:1 Stripe");
    expect(r.err).not.toContain(key);
  }, 60_000);
});
