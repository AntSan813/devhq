import { describe, expect, setDefaultTimeout, test, afterEach } from "bun:test";

setDefaultTimeout(20_000);
import { Database } from "bun:sqlite";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "fs";
import { join } from "path";
import { spawnSync } from "child_process";
import { cleanupTmpDirs, freePort, freePortRange, PORT_SERVER, waitForPortServer } from "./helpers";
import { setupE2E, makeRepoFixture, stripAnsi } from "./e2e-helpers";
import { rawPR } from "./fake-github";
import { makeStandins } from "./standins";

afterEach(() => cleanupTmpDirs());

const TWO_SVC_YAML = `project:
  name: e2e-app
  workspaces_dir: ./worktrees
  base_branch: main
  max_workspaces: 5
services:
  api:
    path: .
    start: bun start
    port: 3000
    addressable: true
  db:
    path: .
    start: docker compose up
    port: 5432
`;

describe("e2e: workspace lifecycle", () => {
  test("create → list → cleanup", () => {
    const e = setupE2E();
    const repo = makeRepoFixture(e.home, "myapp", { yaml: TWO_SVC_YAML, withOrigin: true });
    // The .env devhq writes the allocated port into is git's to ignore, as a real repo's is.
    writeFileSync(join(repo, ".gitignore"), ".env\n");
    const git = (...args: string[]) => spawnSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "-C", repo, ...args]);
    git("add", ".gitignore");
    git("commit", "-q", "-m", "ignore .env");
    git("push", "-q", "origin", "main");

    const create = e.run(["workspace", "create", "feature-a", "--no-template"], { cwd: repo });
    expect(create.status).toBe(0);
    // A folder workspace: the project's worktree inside, beside devhq's own files and the agent primer.
    const wsDir = join(repo, "worktrees", "feature-a");
    const checkout = join(wsDir, "e2e-app");
    expect(readdirSync(wsDir).sort()).toEqual([".devhq", "AGENTS.md", "CLAUDE.md", "NOTES.md", "e2e-app", "shots"]);
    expect(existsSync(join(wsDir, ".devhq", "workspace.json"))).toBe(true);
    expect(spawnSync("git", ["-C", checkout, "rev-parse", "--abbrev-ref", "HEAD"], { encoding: "utf8" }).stdout.trim()).toBe(
      "feature-a",
    );
    // The state is outside the checkout, so its .gitignore is left alone.
    expect(spawnSync("git", ["-C", checkout, "status", "--porcelain"], { encoding: "utf8" }).stdout).toBe("");

    // The new workspace has an identity and one repo row, its checkout.
    const identity = () => {
      const db = new Database(join(e.home, ".devhq", "devhq.db"));
      try {
        return db
          .prepare(
            `SELECT w.uid, w.layout, w.removed_at, r.worktree_dir, r.repo_path, r.branch
               FROM workspaces w LEFT JOIN workspace_repos r ON r.workspace_uid = w.uid`,
          )
          .all() as {
          uid: string;
          layout: string;
          removed_at: number | null;
          worktree_dir: string;
          repo_path: string;
          branch: string;
        }[];
      } finally {
        db.close();
      }
    };
    const rows = identity();
    expect(rows).toHaveLength(1);
    expect(rows[0].uid).toMatch(/^[0-9a-f]{16}$/);
    expect(rows[0]).toMatchObject({ layout: "folder", removed_at: null, worktree_dir: checkout, repo_path: repo, branch: "feature-a" });

    const list = e.run(["workspace", "list"], { cwd: repo });
    expect(list.status).toBe(0);
    expect(stripAnsi(list.stdout)).toContain("feature-a");

    // From inside its checkout, a command acts on the workspace, not on the checkout.
    const urls = e.run(["service", "urls"], { cwd: checkout });
    expect(urls.status).toBe(0);
    expect(stripAnsi(urls.stdout)).toContain("api.feature-a.");

    const cleanup = e.run(["workspace", "cleanup", "feature-a"], { cwd: repo, input: "y\n" });
    expect(cleanup.status).toBe(0);
    expect(existsSync(wsDir)).toBe(false);
    expect(spawnSync("git", ["-C", repo, "worktree", "list"], { encoding: "utf8" }).stdout).not.toContain("feature-a");
    // Its row stays as a tombstone, so its runs and history still resolve.
    expect(identity()).toEqual([{ ...rows[0], removed_at: expect.any(Number) }]);
    expect(stripAnsi(e.run(["workspace", "list"], { cwd: repo }).stdout)).not.toContain("feature-a");
  });

  test("two workspaces of the same project get different addressable ports", () => {
    const e = setupE2E();
    const repo = makeRepoFixture(e.home, "myapp", { yaml: TWO_SVC_YAML, withOrigin: true });

    e.run(["workspace", "create", "branch-a", "--no-template"], { cwd: repo });
    e.run(["workspace", "create", "branch-b", "--no-template"], { cwd: repo });

    const aUrls = stripAnsi(e.run(["service", "urls", "-w", "branch-a"], { cwd: repo }).stdout);
    const bUrls = stripAnsi(e.run(["service", "urls", "-w", "branch-b"], { cwd: repo }).stdout);

    // urls output looks like: "api  https://api.branch-a.dev.localhost  → 127.0.0.1:30000"
    const aPorts = (aUrls.match(/127\.0\.0\.1:(\d+)/g) ?? []).map((m) => m.split(":")[1]);
    const bPorts = (bUrls.match(/127\.0\.0\.1:(\d+)/g) ?? []).map((m) => m.split(":")[1]);
    expect(aPorts.length).toBeGreaterThan(0);
    expect(bPorts.length).toBeGreaterThan(0);
    // Per-workspace port allocation: branch-a's ports should not overlap with branch-b's.
    for (const p of aPorts) expect(bPorts).not.toContain(p);
  });

  test("two projects with one branch name get their own slugs, and a bare branch is ambiguous", () => {
    const e = setupE2E();
    const yaml = (name: string) => TWO_SVC_YAML.replace("name: e2e-app", `name: ${name}`);
    const alpha = makeRepoFixture(e.home, "alpha", { yaml: yaml("alpha"), withOrigin: true });
    const beta = makeRepoFixture(e.home, "beta", { yaml: yaml("beta"), withOrigin: true });
    expect(e.run(["workspace", "create", "feat", "--no-template"], { cwd: alpha }).status).toBe(0);
    expect(e.run(["workspace", "create", "feat", "--no-template"], { cwd: beta }).status).toBe(0);

    // The first keeps the branch's slug; the second gets the project added.
    const caddyfile = readFileSync(join(e.home, ".devhq", "Caddyfile"), "utf8");
    expect(caddyfile.match(/^https:\/\/\S+ \{$/gm)?.sort()).toEqual([
      "https://api.feat-beta.dev.localhost {",
      "https://api.feat.dev.localhost {",
    ]);

    const bare = e.run(["service", "urls", "-w", "feat"], { cwd: e.home });
    expect(bare.status).not.toBe(0);
    expect(stripAnsi(bare.stdout + bare.stderr)).toContain("several projects: alpha, beta");
    const claude = e.run(["claude", "feat"], { cwd: e.home });
    expect(claude.status).not.toBe(0);
    expect(stripAnsi(claude.stdout + claude.stderr)).toContain("--project");
    // With --project it launches Claude in beta's workspace (the stand-in, never the real one).
    const s = makeStandins();
    const launched = e.run(["claude", "feat", "--project", "beta"], { cwd: e.home, env: s.env });
    expect(launched.status).toBe(0);
    expect(s.calls("claude").map((c) => c.cwd)).toEqual([join(beta, "worktrees", "feat")]);

    const urls = e.run(["service", "urls", "-w", "feat", "--project", "beta"], { cwd: e.home });
    expect(urls.status).toBe(0);
    expect(stripAnsi(urls.stdout)).toContain("https://api.feat-beta.dev.localhost");
  });

  test("rejects branch names with slashes", () => {
    const e = setupE2E();
    const repo = makeRepoFixture(e.home, "myapp", { yaml: TWO_SVC_YAML, withOrigin: true });
    const r = e.run(["workspace", "create", "feature/x"], { cwd: repo });
    expect(r.status).not.toBe(0);
    expect(stripAnsi(r.stdout + r.stderr)).toMatch(/must not contain/i);
  });

  test("create from outside a project errors", () => {
    const e = setupE2E();
    const r = e.run(["workspace", "create", "feature-x"], { cwd: e.home });
    expect(r.status).not.toBe(0);
  });
});

describe("e2e: workspace create outside a project (H1)", () => {
  test("--project <name> creates the workspace from anywhere", () => {
    const e = setupE2E();
    const repo = makeRepoFixture(e.home, "myapp", {
      yaml: TWO_SVC_YAML,
      withOrigin: true,
    });
    // Register so --project resolves it
    e.run(["projects", "add", repo, "--name", "myapp"]);

    const r = e.run(
      ["workspace", "create", "feature-z", "--project", "myapp", "--no-template"],
      { cwd: e.home },
    );
    expect(r.status).toBe(0);
    expect(existsSync(join(repo, "worktrees", "feature-z"))).toBe(true);
  });

  test("--project on an unknown name errors with the registered list", () => {
    const e = setupE2E();
    const repo = makeRepoFixture(e.home, "myapp", {
      yaml: TWO_SVC_YAML,
      withOrigin: true,
    });
    e.run(["projects", "add", repo, "--name", "myapp"]);

    const r = e.run(
      ["workspace", "create", "feature-z", "--project", "ghost", "--no-template"],
      { cwd: e.home },
    );
    expect(r.status).not.toBe(0);
    expect(stripAnsi(r.stdout + r.stderr)).toMatch(/Unknown project/);
  });

  test("non-interactive + multiple projects → error lists candidates", () => {
    const e = setupE2E();
    const repoA = makeRepoFixture(e.home, "alpha", {
      yaml: TWO_SVC_YAML,
      withOrigin: true,
    });
    const repoB = makeRepoFixture(e.home, "beta", {
      yaml: TWO_SVC_YAML,
      withOrigin: true,
    });
    e.run(["projects", "add", repoA, "--name", "alpha"]);
    e.run(["projects", "add", repoB, "--name", "beta"]);

    const r = e.run(["workspace", "create", "feature-z", "--no-template"], { cwd: e.home });
    expect(r.status).not.toBe(0);
    const out = stripAnsi(r.stdout + r.stderr);
    expect(out).toMatch(/--project/);
    expect(out).toContain("alpha");
    expect(out).toContain("beta");
  });

  test("non-interactive + single project → auto-picks it", () => {
    const e = setupE2E();
    const repo = makeRepoFixture(e.home, "solo", {
      yaml: TWO_SVC_YAML,
      withOrigin: true,
    });
    e.run(["projects", "add", repo, "--name", "solo"]);

    const r = e.run(["workspace", "create", "feature-z", "--no-template"], { cwd: e.home });
    expect(r.status).toBe(0);
    expect(existsSync(join(repo, "worktrees", "feature-z"))).toBe(true);
  });
});

describe("e2e: --ticket linking", () => {
  test("--new-ticket creates a ticket and auto-transitions to in_progress", () => {
    const e = setupE2E();
    const repo = makeRepoFixture(e.home, "myapp", { yaml: TWO_SVC_YAML, withOrigin: true });

    const create = e.run(
      ["workspace", "create", "feature-link", "--new-ticket", "wire it up", "--no-template"],
      { cwd: repo },
    );
    expect(create.status).toBe(0);

    const view = e.run(["ticket", "view", "devhq-1"], { cwd: repo });
    expect(view.status).toBe(0);
    expect(stripAnsi(view.stdout)).toContain("in_progress");
    expect(stripAnsi(view.stdout)).toContain("wire it up");
  });
});

describe("e2e: tab completion --list workspaces reflects state", () => {
  test("--list workspaces lists branches across all projects", () => {
    const e = setupE2E();
    const repo = makeRepoFixture(e.home, "myapp", { yaml: TWO_SVC_YAML, withOrigin: true });
    e.run(["workspace", "create", "branch-x", "--no-template"], { cwd: repo });
    e.run(["workspace", "create", "branch-y", "--no-template"], { cwd: repo });
    const r = e.run(["completion", "--list", "workspaces"]);
    expect(r.stdout.trim().split("\n").sort()).toEqual(["branch-x", "branch-y"]);
  });
});

describe("e2e: the workspace verbs take --json", () => {
  const json = (r: { stdout: string }) => JSON.parse(r.stdout.trim().split("\n").at(-1)!);

  test("create, list, ls, status, convert and cleanup each print one JSON line, their steps on stderr", () => {
    const e = setupE2E();
    const repo = makeRepoFixture(e.home, "myapp", { yaml: TWO_SVC_YAML, withOrigin: true });
    const wsDir = join(repo, "worktrees", "feat");

    const create = e.run(["workspace", "create", "feat", "--no-template", "--json"], { cwd: repo });
    expect(create.status).toBe(0);
    expect(create.stdout.trim().split("\n")).toHaveLength(1);
    expect(json(create)).toMatchObject({
      ok: true,
      outcome: "created",
      workspace: { project: "e2e-app", branch: "feat", dir: wsDir, layout: "folder", checkout: join(wsDir, "e2e-app") },
      services: ["api", "db"],
    });
    expect(stripAnsi(create.stderr)).toContain("Add the worktree");
    expect(stripAnsi(create.stderr)).toContain("Workspace ready");

    for (const words of [["list"], ["ls"]]) {
      const listed = json(e.run(["workspace", ...words, "--json"]));
      expect(listed.projects).toEqual([
        { name: "e2e-app", repo, workspaces: [expect.objectContaining({ branch: "feat", dir: wsDir, present: true, services: [{ name: "api", running: false }, { name: "db", running: false }] })] },
      ]);
    }
    expect(json(e.run(["workspace", "status", "--no-fetch", "--json"])).projects).toEqual([
      { project: "e2e-app", baseBranch: "main", workspaces: [expect.objectContaining({ branch: "feat", state: expect.any(String), servicesUp: 0, servicesTotal: 2 })] },
    ]);
    expect(json(e.run(["workspace", "convert", "feat", "--back", "--json"]))).toMatchObject({ ok: true, workspace: { layout: "worktree" }, repo: wsDir });

    // Asked of no one under --json: --stale with nothing merged has nothing to remove; a named one is removed.
    expect(json(e.run(["workspace", "cleanup", "--stale", "--json"]))).toMatchObject({ ok: true, stale: true, candidates: [], removed: [] });
    // Its .env, which this repo doesn't ignore, is work: kept, saying so, unless --force.
    expect(json(e.run(["workspace", "cleanup", "feat", "-y", "--json"]))).toMatchObject({ ok: false, error: { code: "WORKSPACE_HAS_WORK" } });
    const gone = e.run(["workspace", "cleanup", "feat", "-y", "--force", "--json"]);
    expect(gone.status).toBe(0);
    expect(json(gone)).toMatchObject({ ok: true, removed: [{ project: "e2e-app", branch: "feat", dir: wsDir, folderWasMissing: false, lostLines: expect.arrayContaining([expect.stringContaining(".env")]) }] });
    expect(existsSync(wsDir)).toBe(false);
    expect(json(e.run(["workspace", "cleanup", "feat", "--json"]))).toMatchObject({ ok: false, error: { code: "WORKSPACE_NOT_FOUND" } });
  });

  test("a folder already where a create would go is refused, not asked about, under --json", () => {
    const e = setupE2E();
    const repo = makeRepoFixture(e.home, "myapp", { yaml: TWO_SVC_YAML, withOrigin: true });
    expect(e.run(["workspace", "create", "feat", "--no-template"], { cwd: repo }).status).toBe(0);
    const again = e.run(["workspace", "create", "feat", "--no-template", "--json"], { cwd: repo });
    expect(again.status).not.toBe(0);
    expect(json(again)).toMatchObject({ ok: false, error: { code: "WORKSPACE_EXISTS" } });
  });
});

describe("e2e: workspace convert", () => {
  test("--back makes a folder workspace a lone worktree and convert makes it a folder again, at the same path", () => {
    const e = setupE2E();
    const repo = makeRepoFixture(e.home, "myapp", { yaml: TWO_SVC_YAML, withOrigin: true });
    expect(e.run(["workspace", "create", "feat", "--no-template"], { cwd: repo }).status).toBe(0);
    const wsDir = join(repo, "worktrees", "feat");
    const urls = () => stripAnsi(e.run(["service", "urls", "-w", "feat"]).stdout);
    const before = urls();
    expect(before).toContain("api.feat.");

    const back = e.run(["workspace", "convert", "feat", "--back"]);
    expect(back.status).toBe(0);
    expect(stripAnsi(back.stdout)).toContain(`feat is a lone worktree again, at ${wsDir}`);
    expect(spawnSync("git", ["-C", wsDir, "rev-parse", "--show-toplevel"], { encoding: "utf8" }).stdout.trim()).toBe(wsDir);

    const again = e.run(["workspace", "convert", "feat"]);
    expect(again.status).toBe(0);
    expect(stripAnsi(again.stdout)).toContain(`feat is a folder workspace; its repo is ${join(wsDir, "e2e-app")}`);
    expect(urls()).toBe(before);

    const twice = e.run(["workspace", "convert", "feat"]);
    expect(twice.status).toBe(1);
    expect(stripAnsi(twice.stdout + twice.stderr)).toContain("feat is already a folder workspace.");
  });
});

describe("e2e: workspace add-repo", () => {
  test("adds another project's worktree on the workspace's branch, with ports of its own", () => {
    const e = setupE2E();
    const app = makeRepoFixture(e.home, "myapp", { yaml: TWO_SVC_YAML, withOrigin: true });
    const other = makeRepoFixture(e.home, "other", {
      yaml: TWO_SVC_YAML.replace("name: e2e-app", "name: other"),
      withOrigin: true,
    });
    expect(e.run(["projects", "add", other]).status).toBe(0);
    expect(e.run(["workspace", "create", "feat", "--no-template"], { cwd: app }).status).toBe(0);

    const added = e.run(["workspace", "add-repo", "feat", "other"]);
    expect(added.status).toBe(0);
    const checkout = join(app, "worktrees", "feat", "other");
    expect(stripAnsi(added.stdout)).toContain(`feat now holds other at ${checkout}`);
    expect(spawnSync("git", ["-C", checkout, "rev-parse", "--abbrev-ref", "HEAD"], { encoding: "utf8" }).stdout.trim()).toBe("feat");
    const port = Number(stripAnsi(added.stdout).match(/api\s+:(\d+)/)![1]);
    expect(readFileSync(join(checkout, ".env"), "utf8")).toBe(`PORT=${port}\n`);

    const again = e.run(["workspace", "add-repo", "feat", "other"]);
    expect(again.status).toBe(1);
    expect(stripAnsi(again.stdout + again.stderr)).toContain("feat already holds other's repo.");
  });
});

describe("e2e: cleanup edge cases", () => {
  test("cleanup of a workspace that doesn't exist errors", () => {
    const e = setupE2E();
    const repo = makeRepoFixture(e.home, "myapp", { yaml: TWO_SVC_YAML, withOrigin: true });
    const r = e.run(["workspace", "cleanup", "ghost"], { cwd: repo });
    expect(r.status).not.toBe(0);
  });
});

describe("e2e: ws alias retired", () => {
  test("'ws create' is no longer accepted — points users at 'workspace'", () => {
    const e = setupE2E();
    const repo = makeRepoFixture(e.home, "myapp", { yaml: TWO_SVC_YAML, withOrigin: true });
    const r = e.run(["ws", "create", "ws-alias-test", "--no-template"], { cwd: repo });
    expect(r.status).not.toBe(0);
    expect(stripAnsi(r.stdout + r.stderr)).toMatch(/Unknown command: ws/);
  });
});

describe("e2e: --project flag on workspace commands", () => {
  // Two projects with distinct names baked into their devhq.yaml so the
  // registry name and the config project.name stay aligned.
  function yamlNamed(name: string): string {
    return TWO_SVC_YAML.replace("name: e2e-app", `name: ${name}`);
  }

  test("workspace list --project <name> filters to one project", () => {
    const e = setupE2E();
    const repoA = makeRepoFixture(e.home, "alpha", { yaml: yamlNamed("alpha"), withOrigin: true });
    const repoB = makeRepoFixture(e.home, "beta", { yaml: yamlNamed("beta"), withOrigin: true });
    e.run(["projects", "add", repoA]);
    e.run(["projects", "add", repoB]);
    const createA = e.run(["workspace", "create", "feat-a", "--project", "alpha", "--no-template"], { cwd: e.home });
    expect(createA.status).toBe(0);
    const createB = e.run(["workspace", "create", "feat-b", "--project", "beta", "--no-template"], { cwd: e.home });
    expect(createB.status).toBe(0);

    const all = stripAnsi(e.run(["workspace", "list"], { cwd: e.home }).stdout);
    expect(all).toContain("feat-a");
    expect(all).toContain("feat-b");

    const onlyAlpha = stripAnsi(
      e.run(["workspace", "list", "--project", "alpha"], { cwd: e.home }).stdout,
    );
    expect(onlyAlpha).toContain("feat-a");
    expect(onlyAlpha).not.toContain("feat-b");
  });

  test("workspace sync --project <name> picks the project explicitly", () => {
    const e = setupE2E();
    const repoA = makeRepoFixture(e.home, "alpha", { yaml: yamlNamed("alpha"), withOrigin: true });
    const repoB = makeRepoFixture(e.home, "beta", { yaml: yamlNamed("beta"), withOrigin: true });
    e.run(["projects", "add", repoA]);
    e.run(["projects", "add", repoB]);

    // Without --project, sync errors on multi-project (the AMBIGUOUS_PROJECT branch).
    const ambiguous = e.run(["workspace", "sync"], { cwd: e.home });
    expect(ambiguous.status).not.toBe(0);
    expect(stripAnsi(ambiguous.stdout + ambiguous.stderr)).toMatch(/--project/);

    // With --project, it scopes cleanly.
    const scoped = e.run(["workspace", "sync", "--project", "alpha"], { cwd: e.home });
    expect(scoped.status).toBe(0);
    expect(stripAnsi(scoped.stdout)).toContain("alpha");
  });

  test("workspace cleanup --stale --project <name> scopes the sweep", () => {
    const e = setupE2E();
    const repoA = makeRepoFixture(e.home, "alpha", { yaml: yamlNamed("alpha"), withOrigin: true });
    const repoB = makeRepoFixture(e.home, "beta", { yaml: yamlNamed("beta"), withOrigin: true });
    e.run(["projects", "add", repoA]);
    e.run(["projects", "add", repoB]);
    e.run(["workspace", "create", "feat-a", "--project", "alpha", "--no-template"], { cwd: e.home });
    e.run(["workspace", "create", "feat-b", "--project", "beta", "--no-template"], { cwd: e.home });

    // Dry-run scoped to alpha only — beta's workspace shouldn't appear.
    const r = e.run(
      ["workspace", "cleanup", "--stale", "--project", "alpha", "--dry-run"],
      { cwd: e.home },
    );
    expect(r.status).toBe(0);
    const out = stripAnsi(r.stdout);
    // feat-a is fresh-and-merged-vacuously → may or may not appear depending
    // on staleness rules; what matters is feat-b NEVER does (different project).
    expect(out).not.toContain("feat-b");
  });

  test("workspace cleanup --project unknown errors", () => {
    const e = setupE2E();
    const repo = makeRepoFixture(e.home, "myapp", { yaml: yamlNamed("myapp"), withOrigin: true });
    e.run(["projects", "add", repo]);
    e.run(["workspace", "create", "feat-x", "--no-template"], { cwd: repo });
    const r = e.run(
      ["workspace", "cleanup", "feat-x", "--project", "ghost"],
      { cwd: e.home, input: "y\n" },
    );
    expect(r.status).not.toBe(0);
    expect(stripAnsi(r.stdout + r.stderr)).toMatch(/Unknown project/);
  });
});

describe("e2e: WIP cap", () => {
  const CAP_TWO = TWO_SVC_YAML.replace("max_workspaces: 5", "max_workspaces: 2");

  test("cap fires when branches have commits ahead of base", () => {
    const e = setupE2E();
    const repo = makeRepoFixture(e.home, "myapp", { yaml: CAP_TWO, withOrigin: true });

    e.run(["workspace", "create", "branch-a", "--no-template"], { cwd: repo });
    e.run(["workspace", "create", "branch-b", "--no-template"], { cwd: repo });

    // Make a commit in each so they're "in flight" (ahead of base).
    for (const b of ["branch-a", "branch-b"]) {
      spawnSync(
        "git",
        ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "wip"],
        { cwd: join(repo, "worktrees", b) },
      );
    }

    const r = e.run(["workspace", "create", "branch-c", "--no-template"], { cwd: repo });
    expect(r.status).not.toBe(0);
    const out = stripAnsi(r.stdout + r.stderr);
    expect(out).toMatch(/WIP cap reached/);
    expect(out).toContain("branch-a");
    expect(out).toContain("branch-b");
  });

  test("merged-but-not-cleaned workspaces don't count toward the cap", () => {
    // Reproduces the dashboard headache from PR landings: after a PR merges,
    // its workspace lingers in the registry until cleaned. Without this fix,
    // the merged branch keeps blocking new work — the user has to manually
    // run 'workspace cleanup' before they can scope the next ticket.
    const e = setupE2E();
    const repo = makeRepoFixture(e.home, "myapp", { yaml: CAP_TWO, withOrigin: true });

    e.run(["workspace", "create", "merged-a", "--no-template"], { cwd: repo });
    e.run(["workspace", "create", "merged-b", "--no-template"], { cwd: repo });

    // Make a commit on each, push to origin, then merge those commits into main
    // upstream. After fetching, the local branches show as fully merged.
    for (const b of ["merged-a", "merged-b"]) {
      const wsDir = join(repo, "worktrees", b);
      spawnSync(
        "git",
        ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", `${b}: work`],
        { cwd: wsDir },
      );
      spawnSync("git", ["push", "-q", "-u", "origin", b], { cwd: wsDir });
    }
    // Merge each into main upstream so isBranchMerged returns true after fetch.
    spawnSync("git", ["fetch", "-q", "origin"], { cwd: repo });
    for (const b of ["merged-a", "merged-b"]) {
      spawnSync("git", ["merge", "-q", "--no-edit", `origin/${b}`], { cwd: repo });
    }
    spawnSync("git", ["push", "-q", "origin", "main"], { cwd: repo });

    // Cap was full; both branches now resolve as merged → freed.
    const r = e.run(["workspace", "create", "fresh-c", "--no-template"], { cwd: repo });
    expect(r.status).toBe(0);
    expect(existsSync(join(repo, "worktrees", "fresh-c"))).toBe(true);
  });
});

describe("e2e: a service at the checkout root", () => {
  test(
    "its allocated port in the checkout's .env and the main repo's secrets both reach it",
    async () => {
      // Ports nothing holds: the default range's first, 30000, may be another suite's.
      const ports = freePortRange(10);
      const e = setupE2E({ ports });
      const yaml = `project:
  name: rooted
  workspaces_dir: ./worktrees
  base_branch: main
services:
  web:
    path: .
    port: ${freePort()}
    addressable: true
    start: "${process.execPath} ${PORT_SERVER} {{port}}"
    env:
      GREETING: "hello-{{$SECRET}}"
`;
      const repo = makeRepoFixture(e.home, "rooted", { yaml, withOrigin: true });
      // The secrets file lives in the main checkout only (untracked, so no worktree gets it).
      writeFileSync(join(repo, ".env"), "SECRET=s3cr3t\n");
      expect(e.run(["workspace", "create", "feat", "--no-template"], { cwd: repo }).status).toBe(0);
      // A new workspace's checkout is its project's folder inside the workspace folder.
      const checkout = join(repo, "worktrees", "feat", "rooted");
      // create seeds the allocated port into the root service's .env: the checkout's root .env.
      const seeded = readFileSync(join(checkout, ".env"), "utf8").match(/^PORT=(\d+)$/m);
      expect(seeded).not.toBeNull();
      const port = Number(seeded![1]);
      expect(port).toBe(ports.from);
      try {
        expect(e.run(["service", "start", "-w", "feat"]).status).toBe(0);
        expect(await waitForPortServer(port)).toMatchObject({ port, PORT: String(port), greeting: "hello-s3cr3t" });
      } finally {
        e.run(["service", "stop", "-w", "feat"]);
      }
    },
    30_000,
  );
});

describe("e2e: a finished workspace isn't synced (MERGED-3)", () => {
  test(
    "workspace sync and workspace cd leave a squash-merged workspace as it is, saying skipped (merged); with work since, cd syncs it",
    () => {
      const e = setupE2E();
      const repo = makeRepoFixture(e.home, "app", { yaml: TWO_SVC_YAML, withOrigin: true });
      const git = (cwd: string, ...args: string[]) => spawnSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "-C", cwd, ...args], { encoding: "utf8" }).stdout.trim();
      // The .env devhq writes the ports into is git's to ignore, so the checkout is clean.
      writeFileSync(join(repo, ".gitignore"), ".env\n");
      git(repo, "add", ".gitignore");
      git(repo, "commit", "-q", "-m", "ignore .env");
      git(repo, "push", "-q", "origin", "main");
      expect(e.run(["projects", "add", repo]).status).toBe(0);
      expect(e.run(["workspace", "create", "done", "--no-template"], { cwd: repo }).status).toBe(0);
      const checkout = join(repo, "worktrees", "done", "e2e-app");
      writeFileSync(join(checkout, "done.txt"), "done\n");
      git(checkout, "add", "done.txt");
      git(checkout, "commit", "-q", "-m", "Done");
      git(checkout, "push", "-q", "-u", "origin", "done");
      // GitHub squash-merges it as #7 and deletes its branch; `pr sync` stores that, as the poller would.
      const merger = join(e.home, "merger");
      git(e.home, "clone", "-q", join(e.home, "app-remote.git"), merger);
      git(merger, "merge", "-q", "--squash", "origin/done");
      git(merger, "commit", "-q", "-m", "Done (#7)");
      git(merger, "push", "-q", "origin", "main");
      git(merger, "push", "-q", "origin", "--delete", "done");
      const head = git(checkout, "rev-parse", "HEAD");
      const s = makeStandins({ gh: { answers: [{ args: ["pr", "list", "--head", "done"], stdout: JSON.stringify([rawPR(7, "done", "MERGED", { headRefOid: head })]) }] } });
      expect(e.run(["pr", "sync"], { env: s.env }).status).toBe(0);

      // An identity for git, so a merge it was told to make would be made.
      const who = { GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
      const synced = e.run(["workspace", "sync", "--project", "e2e-app"], { cwd: e.home, env: who });
      expect(synced.status).toBe(0);
      expect(stripAnsi(synced.stdout + synced.stderr)).toContain("skipped (merged)");
      const cd = e.run(["workspace", "cd", "done"], { cwd: e.home, env: who });
      expect(cd.status).toBe(0);
      expect(stripAnsi(cd.stderr)).toContain("sync skipped (merged)");
      expect(git(checkout, "rev-parse", "HEAD")).toBe(head);

      // Its next piece, committed: no longer finished, so synced.
      writeFileSync(join(checkout, "next.txt"), "next\n");
      git(checkout, "add", "next.txt");
      git(checkout, "commit", "-q", "-m", "Next");
      const again = e.run(["workspace", "cd", "done"], { cwd: e.home, env: who });
      expect(stripAnsi(again.stderr)).toContain("synced with origin/main");
    },
    90_000,
  );
});
