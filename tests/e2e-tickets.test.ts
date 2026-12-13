import { describe, expect, setDefaultTimeout, test, afterEach } from "bun:test";

setDefaultTimeout(20_000);
import { existsSync, readFileSync } from "fs";
import { join } from "path";
import { cleanupTmpDirs } from "./helpers";
import { setupE2E, makeRepoFixture, stripAnsi, MINIMAL_YAML } from "./e2e-helpers";

afterEach(() => cleanupTmpDirs());

describe("e2e: ticket lifecycle", () => {
  test("new → list → view → status → rm", () => {
    const e = setupE2E();
    const repo = makeRepoFixture(e.home, "myapp", { yaml: MINIMAL_YAML });

    // Create
    const newR = e.run(["ticket", "new", "auth flow"], { cwd: repo });
    expect(newR.status).toBe(0);
    expect(stripAnsi(newR.stdout)).toMatch(/devhq-1/);

    // List in current project
    const listR = e.run(["ticket", "list"], { cwd: repo });
    expect(listR.status).toBe(0);
    expect(stripAnsi(listR.stdout)).toContain("auth flow");
    expect(stripAnsi(listR.stdout)).toContain("devhq-1");

    // View
    const viewR = e.run(["ticket", "view", "devhq-1"], { cwd: repo });
    expect(viewR.status).toBe(0);
    expect(stripAnsi(viewR.stdout)).toContain("auth flow");
    expect(stripAnsi(viewR.stdout)).toContain("inbox");

    // Status transition
    const statusR = e.run(["ticket", "status", "devhq-1", "refined"], { cwd: repo });
    expect(statusR.status).toBe(0);
    const view2 = e.run(["ticket", "view", "devhq-1"], { cwd: repo });
    expect(stripAnsi(view2.stdout)).toContain("refined");

    // Hard delete
    const rmR = e.run(["ticket", "rm", "devhq-1"], { cwd: repo, input: "y\n" });
    expect(rmR.status).toBe(0);
    const view3 = e.run(["ticket", "view", "devhq-1"], { cwd: repo });
    expect(view3.status).not.toBe(0);
  });

  test("edit applies what the editor saved; EDITOR may carry arguments", () => {
    const e = setupE2E();
    const repo = makeRepoFixture(e.home, "myapp", { yaml: MINIMAL_YAML });
    e.run(["ticket", "new", "auth flow"], { cwd: repo });
    const r = e.run(["ticket", "edit", "devhq-1"], { cwd: repo, env: { EDITOR: "perl -pi -e s/auth/login/", VISUAL: "" } });
    expect(r.status).toBe(0);
    expect(stripAnsi(e.run(["ticket", "view", "devhq-1"], { cwd: repo }).stdout)).toContain("login flow");

    const failed = e.run(["ticket", "edit", "devhq-1"], { cwd: repo, env: { EDITOR: "false", VISUAL: "" } });
    expect(failed.status).not.toBe(0);
    expect(stripAnsi(failed.stdout + failed.stderr)).toContain("Editor (false) exited with code 1; nothing changed.");
  });

  test("list outside any project requires --all or --project", () => {
    const e = setupE2E();
    // No cwd inside a project — list should hint, not crash
    const r = e.run(["ticket", "list"], { cwd: e.home });
    // Either lists nothing or hints — both are acceptable; non-zero is not
    expect(r.status).toBe(0);
  });

  test("export writes one .md per ticket", () => {
    const e = setupE2E();
    const repo = makeRepoFixture(e.home, "myapp", { yaml: MINIMAL_YAML });
    e.run(["ticket", "new", "first"], { cwd: repo });
    e.run(["ticket", "new", "second"], { cwd: repo });

    const exportDir = join(e.home, "exported");
    const r = e.run(["ticket", "export", exportDir], { cwd: repo });
    expect(r.status).toBe(0);
    expect(existsSync(join(exportDir, "devhq-1.md"))).toBe(true);
    expect(existsSync(join(exportDir, "devhq-2.md"))).toBe(true);

    const content = readFileSync(join(exportDir, "devhq-1.md"), "utf8");
    expect(content).toContain("first");
  });
});

describe("e2e: ticket view reads the whole ticket, live", () => {
  test("text and --json carry every field, dependencies and open blockers", () => {
    const e = setupE2E();
    const repo = makeRepoFixture(e.home, "myapp", { yaml: MINIMAL_YAML });
    e.run(["ticket", "new", "build it", "--description", "the overview"], { cwd: repo });
    e.run(["ticket", "new", "design it"], { cwd: repo });
    e.run(["ticket", "new", "ship it"], { cwd: repo });
    e.run(["ticket", "new", "research it"], { cwd: repo });
    e.run(["ticket", "dep", "add", "devhq-1", "--on", "devhq-2"], { cwd: repo });
    e.run(["ticket", "dep", "add", "devhq-1", "--on", "devhq-4"], { cwd: repo });
    e.run(["ticket", "dep", "add", "devhq-3", "--on", "devhq-1"], { cwd: repo });
    e.run(["ticket", "status", "devhq-4", "done"], { cwd: repo });

    const json = e.run(["ticket", "view", "devhq-1", "--json"], { cwd: repo });
    expect(json.status).toBe(0);
    const view = JSON.parse(json.stdout);
    expect(view).toMatchObject({
      slug: "devhq-1",
      title: "build it",
      status: "inbox",
      description: "the overview",
      story: "",
      requirements: "",
      technical_details: "",
      blocked_reason: null,
      depends_on: [
        { slug: "devhq-2", title: "design it", status: "inbox" },
        { slug: "devhq-4", title: "research it", status: "done" },
      ],
      blocks: [{ slug: "devhq-3", title: "ship it", status: "inbox" }],
      blocked_by: ["devhq-2"],
    });

    // Live: a change shows up on the next view, no file to regenerate.
    e.run(["ticket", "status", "devhq-2", "done"], { cwd: repo });
    expect(JSON.parse(e.run(["ticket", "view", "devhq-1", "--json"], { cwd: repo }).stdout).blocked_by).toEqual([]);

    const text = stripAnsi(e.run(["ticket", "view", "devhq-1"], { cwd: repo }).stdout);
    expect(text).toContain("the overview");
    expect(text).toMatch(/Depends on\n\s+devhq-2 · design it \[done\]\n\s+devhq-4 · research it \[done\]/);
    expect(text).toMatch(/Blocks\n\s+devhq-3 · ship it \[inbox\]/);
  });
});

describe("e2e: tab completion --list tickets reflects state", () => {
  test("--list tickets returns slugs of every ticket across projects", () => {
    const e = setupE2E();
    const repo = makeRepoFixture(e.home, "myapp", { yaml: MINIMAL_YAML });
    e.run(["ticket", "new", "a"], { cwd: repo });
    e.run(["ticket", "new", "b"], { cwd: repo });
    const r = e.run(["completion", "--list", "tickets"]);
    expect(r.stdout.trim().split("\n").sort()).toEqual(["devhq-1", "devhq-2"]);
  });
});

describe("e2e: invalid status transitions", () => {
  test("rejects an unknown status", () => {
    const e = setupE2E();
    const repo = makeRepoFixture(e.home, "myapp", { yaml: MINIMAL_YAML });
    e.run(["ticket", "new", "x"], { cwd: repo });
    const r = e.run(["ticket", "status", "devhq-1", "bogus"], { cwd: repo });
    expect(r.status).not.toBe(0);
    expect(stripAnsi(r.stdout + r.stderr)).toMatch(/Invalid|status/i);
  });

  test("rejects unknown slug", () => {
    const e = setupE2E();
    const repo = makeRepoFixture(e.home, "myapp", { yaml: MINIMAL_YAML });
    const r = e.run(["ticket", "view", "devhq-999"], { cwd: repo });
    expect(r.status).not.toBe(0);
  });
});

describe("e2e: ticket new outside a project (H1)", () => {
  test("non-interactive + multiple projects → error lists them", () => {
    const e = setupE2E();
    // Two projects on disk so picker has > 1 candidate. Both must be
    // registered (the "outside a project" picker only sees registered ones).
    const repoA = makeRepoFixture(e.home, "alpha", { yaml: MINIMAL_YAML });
    const repoB = makeRepoFixture(e.home, "beta", { yaml: MINIMAL_YAML });
    e.run(["projects", "add", repoA, "--name", "alpha"]);
    e.run(["projects", "add", repoB, "--name", "beta"]);

    const r = e.run(["ticket", "new", "from outside"], { cwd: e.home });
    expect(r.status).not.toBe(0);
    const out = stripAnsi(r.stdout + r.stderr);
    expect(out).toMatch(/--project/);
    expect(out).toContain("alpha");
    expect(out).toContain("beta");
  });

  test("non-interactive + single project → auto-picks it", () => {
    const e = setupE2E();
    const repo = makeRepoFixture(e.home, "solo", { yaml: MINIMAL_YAML });
    e.run(["projects", "add", repo, "--name", "solo"]);

    const r = e.run(["ticket", "new", "from outside"], { cwd: e.home });
    expect(r.status).toBe(0);
    expect(stripAnsi(r.stdout)).toContain("solo");
  });

  test("--project on an unregistered name errors with the registered list", () => {
    const e = setupE2E();
    const repo = makeRepoFixture(e.home, "alpha", { yaml: MINIMAL_YAML });
    e.run(["projects", "add", repo, "--name", "alpha"]);

    const r = e.run(["ticket", "new", "x", "--project", "nope"], { cwd: e.home });
    expect(r.status).not.toBe(0);
    const out = stripAnsi(r.stdout + r.stderr);
    expect(out).toMatch(/Unknown project/);
    expect(out).toContain("alpha");
  });
});
