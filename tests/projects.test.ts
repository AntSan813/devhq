import { describe, expect, test, beforeEach, afterEach } from "bun:test";
import { mkdirSync, writeFileSync } from "fs";
import { join } from "path";
import { spawnSync } from "child_process";
import { tmpDir, cleanupTmpDirs, captureOutput } from "./helpers";
import { setDbPath, resetDbPath } from "../src/core/db";
import { loadRegistry, registerProject } from "../src/core/registry";
import { run } from "../src/commands/projects";
import { stripAnsi } from "../src/ui";

let testDir: string;

function makeRepo(parent: string, name: string, opts: { yaml?: string } = {}): string {
  const dir = join(parent, name);
  mkdirSync(dir, { recursive: true });
  spawnSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
  spawnSync(
    "git",
    ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "init"],
    { cwd: dir },
  );
  if (opts.yaml !== undefined) {
    writeFileSync(join(dir, "devhq.yaml"), opts.yaml);
    spawnSync("git", ["add", "devhq.yaml"], { cwd: dir });
    spawnSync(
      "git",
      ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", "add devhq.yaml"],
      { cwd: dir },
    );
  }
  return dir;
}

const VALID_YAML = `project:
  name: myapp
  workspaces_dir: ./worktrees
  base_branch: main
services:
  api:
    start: bun start
    port: 3000
`;

beforeEach(() => {
  testDir = tmpDir();
  setDbPath(join(testDir, "test.db"));
});

afterEach(() => {
  resetDbPath();
  cleanupTmpDirs();
});

describe("projects add (path)", () => {
  test("registers an existing repo by path, name from devhq.yaml", async () => {
    const repo = makeRepo(testDir, "myapp", { yaml: VALID_YAML });
    const out = captureOutput(() => {});
    await run(["add", repo]);
    const registry = loadRegistry();
    expect(registry.projects.myapp).toBeDefined();
    expect(registry.projects.myapp.repo).toBe(repo);
    expect(out).not.toContain("error");
  });

  test("falls back to repo basename when devhq.yaml is missing", async () => {
    const repo = makeRepo(testDir, "no-config-repo");
    await run(["add", repo]);
    const registry = loadRegistry();
    expect(registry.projects["no-config-repo"]).toBeDefined();
  });

  test("--name overrides project name", async () => {
    const repo = makeRepo(testDir, "myapp", { yaml: VALID_YAML });
    await run(["add", repo, "--name", "custom-name"]);
    const registry = loadRegistry();
    expect(registry.projects["custom-name"]).toBeDefined();
    expect(registry.projects.myapp).toBeUndefined();
  });

  test("idempotent re-add at same path (no prompt)", async () => {
    const repo = makeRepo(testDir, "myapp", { yaml: VALID_YAML });
    await run(["add", repo]);
    await run(["add", repo]); // should silently confirm "already registered"
    const registry = loadRegistry();
    expect(Object.keys(registry.projects)).toEqual(["myapp"]);
  });

  test("rejects non-existent path", async () => {
    expect(run(["add", "/does/not/exist"])).rejects.toThrow(/does not exist/);
  });

  test("rejects path that isn't a git repo", async () => {
    const dir = join(testDir, "not-git");
    mkdirSync(dir);
    expect(run(["add", dir])).rejects.toThrow(/Not a git repository/);
  });

  test("rejects unknown flag", async () => {
    const repo = makeRepo(testDir, "myapp", { yaml: VALID_YAML });
    expect(run(["add", repo, "--bogus"])).rejects.toThrow(/Unknown flag/);
  });
});

describe("projects add (URL via local file://)", () => {
  test("clones a local file:// remote into --dir", async () => {
    const upstream = makeRepo(testDir, "upstream", { yaml: VALID_YAML });
    const target = join(testDir, "cloned");
    await run(["add", `file://${upstream}`, "--dir", target]);
    const registry = loadRegistry();
    expect(registry.projects.myapp).toBeDefined();
    expect(registry.projects.myapp.repo).toBe(target);
  });

  test("refuses to clone into a non-empty directory", async () => {
    const upstream = makeRepo(testDir, "upstream", { yaml: VALID_YAML });
    const target = join(testDir, "occupied");
    mkdirSync(target);
    writeFileSync(join(target, "x"), "x");
    expect(
      run(["add", `file://${upstream}`, "--dir", target]),
    ).rejects.toThrow(/exists and is not empty/);
  });
});

describe("projects list", () => {
  test("prints empty hint when no projects", async () => {
    const out = captureOutput(() => {});
    let captured = "";
    captured = await captureAsync(() => run(["list"]));
    expect(stripAnsi(captured)).toContain("No active projects registered");
  });

  test("renders a table with one row per project", async () => {
    const repo = makeRepo(testDir, "myapp", { yaml: VALID_YAML });
    registerProject("myapp", repo);
    registerProject("other", "/missing/path");
    const out = await captureAsync(() => run(["list"]));
    const plain = stripAnsi(out);
    expect(plain).toContain("NAME");
    expect(plain).toContain("myapp");
    expect(plain).toContain("other");
    expect(plain).toContain("ok"); // myapp dir exists
    expect(plain).toContain("missing"); // other dir does not
  });

  test("hides archived projects unless --archived is passed", async () => {
    const repo = makeRepo(testDir, "myapp", { yaml: VALID_YAML });
    registerProject("myapp", repo);
    registerProject("ghost", "/missing/path");
    const { archiveProject } = await import("../src/core/registry");
    archiveProject("ghost");

    const plain = stripAnsi(await captureAsync(() => run(["list"])));
    expect(plain).toContain("myapp");
    expect(plain).not.toContain("ghost");

    const plainAll = stripAnsi(await captureAsync(() => run(["list", "--archived"])));
    expect(plainAll).toContain("myapp");
    expect(plainAll).toContain("ghost");
    expect(plainAll).toContain("archived");
  });
});

describe("projects rm", () => {
  test("non-existent project errors", async () => {
    expect(run(["rm", "ghost"])).rejects.toThrow(/Project not found/);
  });

  test("missing argument errors", async () => {
    expect(run(["rm"])).rejects.toThrow(/projects rm/);
  });
});

describe("projects help / unknown sub", () => {
  test("with no subcommand prints usage", async () => {
    const out = await captureAsync(() => run([]));
    expect(stripAnsi(out)).toContain("devhq projects");
    expect(stripAnsi(out)).toContain("add <url|path>");
  });

  test("--help prints usage", async () => {
    const out = await captureAsync(() => run(["--help"]));
    expect(stripAnsi(out)).toContain("devhq projects");
  });

  test("unknown subcommand throws", async () => {
    expect(run(["bogus"])).rejects.toThrow(/Unknown subcommand/);
  });
});

// ── helper ─────────────────────────────────────────────────────────────────

/**
 * captureOutput in helpers.ts is sync-only; this awaits the promise while the
 * stdout patch is in place.
 */
async function captureAsync(fn: () => Promise<void>): Promise<string> {
  const chunks: string[] = [];
  const origLog = console.log;
  const origError = console.error;
  const origWrite = process.stdout.write.bind(process.stdout);

  console.log = (...args: unknown[]) => {
    chunks.push(args.map(String).join(" ") + "\n");
  };
  console.error = (...args: unknown[]) => {
    chunks.push(args.map(String).join(" ") + "\n");
  };
  process.stdout.write = ((data: string | Uint8Array) => {
    chunks.push(String(data));
    return true;
  }) as typeof process.stdout.write;

  try {
    await fn();
  } finally {
    console.log = origLog;
    console.error = origError;
    process.stdout.write = origWrite;
  }
  return chunks.join("");
}
