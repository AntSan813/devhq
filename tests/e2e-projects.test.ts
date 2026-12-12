import { describe, expect, setDefaultTimeout, test, afterEach } from "bun:test";

setDefaultTimeout(20_000);
import { existsSync, mkdirSync, writeFileSync } from "fs";
import { join } from "path";
import { spawnSync } from "child_process";
import { tmpDir, cleanupTmpDirs } from "./helpers";
import { setupE2E, makeRepoFixture, makeBareRemote, stripAnsi, MINIMAL_YAML } from "./e2e-helpers";

afterEach(() => cleanupTmpDirs());

describe("e2e: devhq projects add (path)", () => {
  test("registers an existing repo from a path", () => {
    const e = setupE2E();
    const repo = makeRepoFixture(e.home, "myapp", { yaml: MINIMAL_YAML });
    const r = e.run(["projects", "add", repo]);
    expect(r.status).toBe(0);
    expect(stripAnsi(r.stdout)).toMatch(/Registered/);

    const list = e.run(["projects", "list"]);
    expect(list.status).toBe(0);
    expect(stripAnsi(list.stdout)).toContain("e2e-app");
  });

  test("rejects non-git directories", () => {
    const e = setupE2E();
    const dir = tmpDir();
    const r = e.run(["projects", "add", dir]);
    expect(r.status).not.toBe(0);
    expect(stripAnsi(r.stdout + r.stderr)).toMatch(/Not a git repository/);
  });

  test("rejects nonexistent paths", () => {
    const e = setupE2E();
    const r = e.run(["projects", "add", "/definitely/not/here"]);
    expect(r.status).not.toBe(0);
    expect(stripAnsi(r.stdout + r.stderr)).toMatch(/does not exist/);
  });
});

describe("e2e: devhq projects add (URL via file://)", () => {
  test("clones a local file:// remote into --dir", () => {
    const e = setupE2E();
    const upstream = makeRepoFixture(e.home, "upstream", { yaml: MINIMAL_YAML });
    const target = join(e.home, "cloned");
    const r = e.run(["projects", "add", `file://${upstream}`, "--dir", target]);
    expect(r.status).toBe(0);
    expect(existsSync(join(target, ".git"))).toBe(true);
    expect(existsSync(join(target, "devhq.yaml"))).toBe(true);

    const list = e.run(["projects", "list"]);
    expect(stripAnsi(list.stdout)).toContain(target);
  });

  test("refuses to clone into a non-empty directory", () => {
    const e = setupE2E();
    const upstream = makeRepoFixture(e.home, "upstream", { yaml: MINIMAL_YAML });
    const occupied = join(e.home, "occupied");
    mkdirSync(occupied);
    writeFileSync(join(occupied, "x"), "x");
    const r = e.run(["projects", "add", `file://${upstream}`, "--dir", occupied]);
    expect(r.status).not.toBe(0);
    expect(stripAnsi(r.stdout + r.stderr)).toMatch(/exists and is not empty/);
  });
});

describe("e2e: devhq projects rm", () => {
  test("rm archives the project (recoverable via unarchive)", () => {
    const e = setupE2E();
    const repo = makeRepoFixture(e.home, "doomed", { yaml: MINIMAL_YAML });
    e.run(["projects", "add", repo]);

    const r = e.run(["projects", "rm", "e2e-app"], { input: "y\n" });
    expect(r.status).toBe(0);
    expect(stripAnsi(r.stdout)).toContain("Archived");

    // Default list omits archived rows
    const list = e.run(["projects", "list"]);
    expect(stripAnsi(list.stdout)).toContain("No active projects registered");

    // ...but --archived surfaces them
    const listAll = e.run(["projects", "list", "--archived"]);
    expect(stripAnsi(listAll.stdout)).toContain("e2e-app");
    expect(stripAnsi(listAll.stdout)).toContain("archived");

    // unarchive restores it
    const restore = e.run(["projects", "unarchive", "e2e-app"]);
    expect(restore.status).toBe(0);
    const after = e.run(["projects", "list"]);
    expect(stripAnsi(after.stdout)).toContain("e2e-app");

    // repo dir on disk is unaffected
    expect(existsSync(repo)).toBe(true);
  });

  test("rm with declined confirmation keeps the project", () => {
    const e = setupE2E();
    const repo = makeRepoFixture(e.home, "stay", { yaml: MINIMAL_YAML });
    e.run(["projects", "add", repo]);

    const r = e.run(["projects", "rm", "e2e-app"], { input: "n\n" });
    expect(r.status).not.toBe(0);
    const list = e.run(["projects", "list"]);
    expect(stripAnsi(list.stdout)).toContain("e2e-app");
  });

  test("rm of nonexistent project errors", () => {
    const e = setupE2E();
    const r = e.run(["projects", "rm", "ghost"]);
    expect(r.status).not.toBe(0);
    expect(stripAnsi(r.stdout + r.stderr)).toMatch(/Project not found/);
  });
});

describe("e2e: tab completion --list reflects subprocess state", () => {
  test("--list projects matches what was registered", () => {
    const e = setupE2E();
    const a = makeRepoFixture(e.home, "alpha", { yaml: yaml("alpha") });
    const b = makeRepoFixture(e.home, "beta", { yaml: yaml("beta") });
    e.run(["projects", "add", a]);
    e.run(["projects", "add", b]);
    const r = e.run(["completion", "--list", "projects"]);
    expect(r.status).toBe(0);
    expect(r.stdout.trim().split("\n").sort()).toEqual(["alpha", "beta"]);
  });

  test("--list commands always returns the static list", () => {
    const e = setupE2E();
    const r = e.run(["completion", "--list", "commands"]);
    expect(r.status).toBe(0);
    const cmds = r.stdout.trim().split("\n");
    expect(cmds).toContain("init");
    expect(cmds).toContain("projects");
    expect(cmds).toContain("ticket");
  });
});

function yaml(name: string): string {
  return `project:
  name: ${name}
  workspaces_dir: ./worktrees
  base_branch: main
services:
  api:
    path: .
    start: bun start
    port: 3000
`;
}
