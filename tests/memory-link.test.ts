/**
 * `devhq project link-memory` and the projects.json edit it makes, against
 * a scratch ~/.agents in a temp home: never the real one.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { lstatSync, mkdirSync, readFileSync, readdirSync, statSync, symlinkSync, writeFileSync, chmodSync } from "fs";
import { join } from "path";
import { resetDbPath, setDbPath } from "../src/core/db";
import { takeFileLock } from "../src/core/file-lock";
import { linkMemory } from "../src/core/memory-link";
import { memoryEntry, withEntry } from "../src/core/memory-map";
import { registerProject, registerWorkspace } from "../src/core/registry";
import { resetUserConfigPath, setUserConfigPath } from "../src/core/user-config";
import { setupE2E, stripAnsi } from "./e2e-helpers";
import { cleanupTmpDirs, tmpDir } from "./helpers";

let home: string;
let file: string;

beforeEach(() => {
  home = tmpDir();
  setDbPath(join(home, ".devhq", "devhq.db"));
  setUserConfigPath(join(home, ".devhq", "config.yaml"));
  mkdirSync(join(home, ".agents", "memory"), { recursive: true });
  file = join(home, ".agents", "memory", "projects.json");
});

afterEach(() => {
  resetDbPath();
  resetUserConfigPath();
  cleanupTmpDirs();
});

/** A project whose devhq.yaml puts its workspaces at ~/workspaces/<name>. */
function project(name: string): string {
  const repo = join(home, "projects", name);
  mkdirSync(repo, { recursive: true });
  writeFileSync(
    join(repo, "devhq.yaml"),
    `project:\n  name: ${name}\n  workspaces_dir: ${join(home, "workspaces", name)}\nservices:\n  web:\n    path: .\n    start: x\n    port: 3000\n`,
  );
  registerProject(name, repo);
  return repo;
}

describe("the entry (shared with doctor)", () => {
  const H = "/home/me";
  const app = { name: "app", repo: "/home/me/projects/app", workspacesDir: "/home/me/workspaces/app" };

  test("an unmapped project gets its own name; a partly mapped one extends the name it has; a workspace elsewhere is added", () => {
    expect(memoryEntry(app, [], {}, H)).toEqual({ mappedAs: [], missing: [app.repo, app.workspacesDir], key: "app", dirs: ["~/projects/app", "~/workspaces/app"] });
    expect(memoryEntry(app, [], { shared: ["~/projects/app"] }, H)).toMatchObject({ key: "shared", dirs: ["~/projects/app", "~/workspaces/app"] });
    expect(memoryEntry(app, [{ project: "app", dir: "/srv/odd", machine: null }, { project: "app", dir: "/far", machine: "box" }], { app: ["~/projects/app", "~/workspaces/app"] }, H)).toMatchObject({
      missing: ["/srv/odd"],
      dirs: ["~/projects/app", "~/workspaces/app", "/srv/odd"],
    });
    expect(memoryEntry(app, [], { tools: ["~/projects", "~/workspaces"] }, H)).toEqual({ mappedAs: ["tools"], missing: [], key: "tools", dirs: null });
  });
});

describe("editing projects.json's text", () => {
  test("a new entry goes after the last, indented like it; the rest of his file is left byte for byte", () => {
    const text = `{\n    "zeta": ["~/z"],\n    "alpha": [\n        "~/a",\n        "~/b"\n    ]\n}\n`;
    const out = withEntry(text, "app", ["~/projects/app"]);
    expect(out).toBe(`{\n    "zeta": ["~/z"],\n    "alpha": [\n        "~/a",\n        "~/b"\n    ],\n    "app": [\n        "~/projects/app"\n    ]\n}\n`);
  });

  test("an entry it extends keeps its style: on one line, or a folder a line", () => {
    expect(withEntry(`{\n  "app": ["~/p"],\n  "b": []\n}\n`, "app", ["~/p", "~/w"])).toBe(`{\n  "app": ["~/p", "~/w"],\n  "b": []\n}\n`);
    expect(withEntry(`{\n  "app": [\n    "~/p"\n  ]\n}`, "app", ["~/p", "~/w"])).toBe(`{\n  "app": [\n    "~/p",\n    "~/w"\n  ]\n}`);
  });

  test("an empty object, a name with quotes, and a folder with a backslash come out as JSON that reads back exactly", () => {
    expect(JSON.parse(withEntry("{}\n", "app", ["~/p"]))).toEqual({ app: ["~/p"] });
    const odd = withEntry(`{"we\\"ird": ["~/x,]"]}`, "a\\b", ['~/q"r']);
    expect(JSON.parse(odd)).toEqual({ 'we"ird': ["~/x,]"], "a\\b": ['~/q"r'] });
  });
});

describe("linkMemory", () => {
  test("it adds the project's repo and workspaces folders, shows the lines before and after, and writes whole", () => {
    project("app");
    writeFileSync(file, `{\n  "notes": ["~/notes"]\n}\n`);
    const r = linkMemory("app", { home });
    expect(r).toEqual({
      project: "app",
      path: file,
      key: "app",
      before: null,
      after: '"app": ["~/projects/app", "~/workspaces/app"]',
      adds: ["~/projects/app", "~/workspaces/app"],
      written: true,
    });
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ notes: ["~/notes"], app: ["~/projects/app", "~/workspaces/app"] });
    // No temp file is left beside it.
    expect(readdirSync(join(home, ".agents", "memory"))).toEqual(["projects.json"]);
    // A second run has nothing to add, and writes nothing.
    expect(linkMemory("app", { home })).toMatchObject({ before: null, after: null, adds: [], written: false });
  });

  test("--dry-run shows the change and writes nothing; a workspace outside its folders is added to the name it already has", () => {
    project("app");
    registerWorkspace("app", join(home, "projects", "app"), { dir: "/srv/app-odd", branch: "odd", index: 0, created_at: new Date().toISOString() });
    const before = `{\n  "shared": ["~/projects/app", "~/workspaces/app"]\n}\n`;
    writeFileSync(file, before);
    expect(linkMemory("app", { home, dryRun: true })).toMatchObject({
      key: "shared",
      before: '"shared": ["~/projects/app", "~/workspaces/app"]',
      after: '"shared": ["~/projects/app", "~/workspaces/app", "/srv/app-odd"]',
      adds: ["/srv/app-odd"],
      written: false,
    });
    expect(readFileSync(file, "utf8")).toBe(before);
  });

  test("a symlinked projects.json stays a link, its target written with its mode", () => {
    project("app");
    const target = join(home, "dotfiles-projects.json");
    writeFileSync(target, "{}\n");
    chmodSync(target, 0o600);
    symlinkSync(target, file);
    linkMemory("app", { home });
    expect(lstatSync(file).isSymbolicLink()).toBe(true);
    expect(JSON.parse(readFileSync(target, "utf8"))).toHaveProperty("app");
    expect(statSync(target).mode & 0o777).toBe(0o600);
  });

  test("no projects.json, one that isn't a map of folder lists, or an unknown project is refused, and nothing is written", () => {
    project("app");
    expect(() => linkMemory("app", { home })).toThrow("There's no");
    writeFileSync(file, `{"app": "~/p"}`);
    expect(() => linkMemory("app", { home })).toThrow("isn't a map of project names to folder lists");
    expect(readFileSync(file, "utf8")).toBe(`{"app": "~/p"}`);
    expect(() => linkMemory("nope", { home })).toThrow("Unknown project: nope");
  });
});

describe("devhq project link-memory, run several at once", () => {
  test("each takes its turn and reads the file afresh, so every one that says it wrote has its entry there", async () => {
    const e = setupE2E();
    setDbPath(join(e.home, ".devhq", "devhq.db"));
    home = e.home;
    mkdirSync(join(e.home, ".agents", "memory"), { recursive: true });
    const path = join(e.home, ".agents", "memory", "projects.json");
    writeFileSync(path, "{}\n");
    const names = ["p0", "p1", "p2", "p3", "p4", "p5"];
    for (const n of names) project(n);
    const entry = join(import.meta.dir, "..", "src", "index.ts");
    const runs = names.map((n) =>
      Bun.spawn([process.execPath, "run", entry, "project", "link-memory", n, "--json"], {
        env: { ...process.env, HOME: e.home, DEVHQ_HOME: e.home },
        stdout: "pipe",
        stderr: "pipe",
      }),
    );
    const said = await Promise.all(runs.map(async (p) => ({ code: await p.exited, out: await new Response(p.stdout).text() })));
    expect(said.map((s) => [s.code, JSON.parse(s.out).written])).toEqual(names.map(() => [0, true]));
    expect(Object.keys(JSON.parse(readFileSync(path, "utf8"))).sort()).toEqual(names);
  }, 60_000);

  test("one that waits longer than a moment for the lock is refused, saying who holds it, and writes nothing", () => {
    project("app");
    writeFileSync(file, "{}\n");
    const held = takeFileLock(join(home, ".devhq", "locks", "link-memory.lock"), { what: "devhq project link-memory other" });
    if (!("held" in held)) throw new Error("the lock should be free");
    try {
      expect(() => linkMemory("app", { home })).toThrow(`Another devhq is changing ${file} (\`devhq project link-memory other\`, pid ${process.pid})`);
    } finally {
      held.held.release();
    }
    expect(readFileSync(file, "utf8")).toBe("{}\n");
    expect(linkMemory("app", { home }).written).toBe(true);
  }, 30_000);
});

describe("devhq project link-memory", () => {
  test("from the command line: the diff, then written into the scratch HOME's ~/.agents; doctor then passes it", () => {
    const e = setupE2E();
    setDbPath(join(e.home, ".devhq", "devhq.db"));
    home = e.home;
    mkdirSync(join(e.home, ".agents", "memory"), { recursive: true });
    const path = join(e.home, ".agents", "memory", "projects.json");
    writeFileSync(path, "{}\n");
    project("app");
    const env = { DEVHQ_HOME: e.home };
    const doctorBefore = JSON.parse(e.run(["doctor", "--json"], { env }).stdout);
    const memoryCheck = (d: { checks: { name: string; state: string; fix?: string }[] }) => d.checks.find((c) => c.name === "memory")!;
    expect(memoryCheck(doctorBefore)).toMatchObject({ state: "failed", fix: expect.stringContaining("devhq project link-memory app") });

    const dry = e.run(["project", "link-memory", "app", "--dry-run"], { env });
    expect(dry.status).toBe(0);
    expect(stripAnsi(dry.stdout)).toContain(`+ "app": ["~/projects/app", "~/workspaces/app"]`);
    expect(readFileSync(path, "utf8")).toBe("{}\n");

    const r = e.run(["project", "link-memory", "app", "--json"], { env });
    expect(JSON.parse(r.stdout)).toMatchObject({ ok: true, written: true, key: "app" });
    expect(stripAnsi(r.stderr)).toContain(`+ "app": ["~/projects/app", "~/workspaces/app"]`);
    expect(memoryCheck(JSON.parse(e.run(["doctor", "--json"], { env }).stdout)).state).toBe("passed");
  });
});
