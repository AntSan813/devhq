import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from "fs";
import { join } from "path";
import type { Terminal, TerminalFacts } from "../src/core/agents/terminal";
import { PROJECT_LABEL } from "../src/core/agents/terminal";
import { getDb, resetDbPath, setDbPath } from "../src/core/db";
import type { TerminalBackends } from "../src/core/facts";
import { appendEvent } from "../src/core/ledger/events";
import { createRun } from "../src/core/ledger/runs";
import { cleanProjectName, editProject, PROJECT_TABLES } from "../src/core/project-edit";
import { addWorkspaceRepo, archiveProject, listProjects, registerProject, registerWorkspace } from "../src/core/registry";
import { relabelProject } from "../src/core/session-project";
import { createTicket } from "../src/core/tickets";
import { readArgs, verbNamed, type VerbContext } from "../src/core/verbs";
import { DevhqError } from "../src/ui";
import { setupE2E, makeRepoFixture, stripAnsi } from "./e2e-helpers";
import { cleanupTmpDirs, tmpDir } from "./helpers";

let dir: string;

beforeEach(() => {
  dir = tmpDir();
  setDbPath(join(dir, "test.db"));
});

afterEach(() => {
  resetDbPath();
  cleanupTmpDirs();
});

const CONFIG = `# The shop's own config.
project:
  name: app   # what devhq calls it
  workspaces_dir: ./worktrees
  base_branch: main

services:
  api:
    path: .
    start: bun start
    port: 3000
`;

/** A git repo at `dir/name`, with `config` as its devhq.yaml when given. */
function repoAt(name: string, config?: string): string {
  const repo = join(dir, name);
  mkdirSync(repo, { recursive: true });
  spawnSync("git", ["init", "-q", "-b", "main", repo]);
  if (config !== undefined) writeFileSync(join(repo, "devhq.yaml"), config);
  return repo;
}

const db = () => getDb();
const count = (table: string, where = "1"): number => (db().query(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`).get() as { n: number }).n;
const ofProject = (name: string): Record<string, number> => Object.fromEntries(PROJECT_TABLES.map((t) => [t, count(t, `project = '${name}'`)]));
const totals = (): Record<string, number> => Object.fromEntries([...PROJECT_TABLES, "projects", "views", "receipts", "pr_reviews"].map((t) => [t, count(t)]));

async function refusal(p: Promise<unknown>): Promise<DevhqError> {
  try {
    await p;
  } catch (err) {
    expect(err).toBeInstanceOf(DevhqError);
    return err as DevhqError;
  }
  throw new Error("expected a refusal");
}

/** Project app with a row in every table that belongs to it, and project other, whose folder workspace holds app's repo too. */
function seedApp(): { repo: string; otherRepo: string } {
  const repo = repoAt("app", CONFIG);
  const otherRepo = repoAt("other");
  const now = new Date().toISOString();
  registerWorkspace("app", repo, { dir: join(dir, "ws", "app", "feat"), branch: "feat", index: 1, created_at: now });
  registerWorkspace("other", otherRepo, { dir: join(dir, "ws", "other", "mix"), branch: "mix", index: 1, created_at: now, layout: "folder" });
  const mix = db().query("SELECT uid FROM workspaces WHERE branch = 'mix'").get() as { uid: string };
  addWorkspaceRepo(mix.uid, { project: "app", repo_path: repo, branch: "mix", worktree_dir: join(dir, "ws", "other", "mix", "app") }, {});
  const ticket = createTicket({ project: "app", title: "Aging report importer" });
  createTicket({ project: "other", title: "Not app's" });
  const run = createRun({ ticket_id: ticket.id, project: "app", folder: join(dir, "ws", "app", "feat"), harness: "claude", terminal_backend: "hc", terminal_id: "t1", trust: "ask", started_by: "you" });
  db().run(
    "INSERT INTO receipts (run_id, ticket_id, at, kind, source, ref) VALUES (?, ?, ?, 'test', 'hook', 'r1')",
    [run.id, ticket.id, Date.now()],
  );
  db().run(
    "INSERT INTO agents (ticket_id, workspace_dir, project, tmux_session, tmux_window, claude_session, started_at) VALUES (?, ?, 'app', 'app', 'w1', 's1', ?)",
    [ticket.id, join(dir, "ws", "app", "feat"), Date.now()],
  );
  const pr = db().query(
    "INSERT INTO pull_requests (project, number, head_branch, title, state, url, last_synced_at) VALUES ('app', 7, 'feat', 'Importer', 'OPEN', 'https://github.com/o/app/pull/7', ?) RETURNING id",
  ).get(Date.now()) as { id: number };
  db().run("INSERT INTO pr_reviews (pull_request_id, gh_review_id, author, state, submitted_at) VALUES (?, 1, 'rev', 'APPROVED', ?)", [pr.id, Date.now()]);
  appendEvent({ kind: "ticket.created", actor: "you", project: "app", ticket_id: ticket.id });
  db().run(
    `INSERT INTO views (name, kind, filters, group_by, sort, columns, position, created_at) VALUES
       ('Apps', 'table', '{"project":["app","other"],"not-status":["done"]}', 'none', 'activity', '["slug"]', 10, 0),
       ('Not apps', 'table', '{"not-project":["app"]}', 'none', 'activity', '["slug"]', 11, 0),
       ('Both', 'table', '{"project":["app","shop"]}', 'none', 'activity', '["slug"]', 12, 0)`,
  );
  return { repo, otherRepo };
}

const filtersOf = (name: string): unknown => JSON.parse((db().query("SELECT filters FROM views WHERE name = ?").get(name) as { filters: string }).filters);

// ── The schema it relies on ─────────────────────────────────────────────────

describe("the tables a rename moves", () => {
  test("are every table with a project column, and the projects row has the columns a rename copies", () => {
    const tables = (db().query("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all() as { name: string }[]).map((t) => t.name);
    const columns = (t: string) => (db().query(`SELECT name FROM pragma_table_info('${t}')`).all() as { name: string }[]).map((c) => c.name);
    // A migration that adds a table holding a project's name fails this, so the rename learns to move it.
    expect(tables.filter((t) => t !== "projects" && columns(t).includes("project")).sort()).toEqual([...PROJECT_TABLES].sort());
    expect(columns("projects").sort()).toEqual(["archived_at", "created_at", "name", "repo"]);
  });
});

// ── Renaming ────────────────────────────────────────────────────────────────

describe("editProject: a rename", () => {
  test("moves every row onto the new name in one transaction, foreign keys on, deleting nothing", async () => {
    seedApp();
    const createdAt = (db().query("SELECT created_at FROM projects WHERE name = 'app'").get() as { created_at: number }).created_at;
    const before = ofProject("app");
    const all = totals();
    expect(Object.values(before).every((n) => n > 0)).toBe(true);
    expect((db().query("PRAGMA foreign_keys").get() as { foreign_keys: number }).foreign_keys).toBe(1);

    const edit = await editProject({ name: "app", newName: "shop" }, 1234);

    expect(edit).toMatchObject({ name: "shop", was: "app", changed: true, yamlUpdated: true, yamlRefused: null });
    expect(ofProject("app")).toEqual(Object.fromEntries(PROJECT_TABLES.map((t) => [t, 0])));
    // Every row it had, and the project_renamed event it adds.
    expect(ofProject("shop")).toEqual({ ...before, events: before.events + 1 });
    expect(totals()).toEqual({ ...all, events: all.events + 1 });
    expect(db().query("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(db().query("SELECT name, created_at, archived_at FROM projects WHERE name IN ('app', 'shop')").all()).toEqual([{ name: "shop", created_at: createdAt, archived_at: null }]);
    expect(db().query("SELECT kind, project, ref, at FROM events WHERE kind = 'project_renamed'").all()).toEqual([{ kind: "project_renamed", project: "shop", ref: "app", at: 1234 }]);
    // The other project's folder workspace keeps its own project, and holds shop's repo now.
    expect(db().query("SELECT project FROM workspaces WHERE branch = 'mix'").get()).toEqual({ project: "other" });
    expect(db().query("SELECT project FROM workspace_repos WHERE branch = 'mix' ORDER BY project").all()).toEqual([{ project: "other" }, { project: "shop" }]);
    expect(Object.keys(listProjects()).sort()).toEqual(["other", "shop"]);
  });

  test("renames it in saved views' project filters, each name once, leaving other filters and views as they were", async () => {
    seedApp();
    await editProject({ name: "app", newName: "shop" });
    expect(filtersOf("Apps")).toEqual({ project: ["shop", "other"], "not-status": ["done"] });
    expect(filtersOf("Not apps")).toEqual({ "not-project": ["shop"] });
    expect(filtersOf("Both")).toEqual({ project: ["shop"] });
    expect(filtersOf("Open work")).toEqual({ "not-status": ["done"] });
  });

  test("keeps an archived project archived", async () => {
    registerProject("app", repoAt("app"));
    archiveProject("app");
    await editProject({ name: "app", newName: "shop" });
    expect(listProjects({ includeArchived: true }).shop).toBeDefined();
    expect(listProjects().shop).toBeUndefined();
  });

  test("its devhq.yaml's project.name follows, in place, every comment kept", async () => {
    const { repo } = seedApp();
    await editProject({ name: "app", newName: "shop" });
    expect(readFileSync(join(repo, "devhq.yaml"), "utf8")).toBe(CONFIG.replace("  name: app   # what devhq calls it", "  name: shop   # what devhq calls it"));
  });

  test("a devhq.yaml naming another project, or none, is left as it is; a project whose repo is gone is still renamed", async () => {
    const other = CONFIG.replace("name: app", "name: something-else");
    registerProject("app", repoAt("app", other));
    expect(await editProject({ name: "app", newName: "shop" })).toMatchObject({ changed: true, yamlUpdated: false, yamlRefused: null });
    expect(readFileSync(join(dir, "app", "devhq.yaml"), "utf8")).toBe(other);

    registerProject("bare", repoAt("bare"));
    expect(await editProject({ name: "bare", newName: "plain" })).toMatchObject({ changed: true, yamlUpdated: false, yamlRefused: null });
    expect(existsSync(join(dir, "bare", "devhq.yaml"))).toBe(false);

    const gone = repoAt("gone", CONFIG.replace("name: app", "name: gone"));
    registerProject("gone", gone);
    renameSync(gone, join(dir, "moved-away"));
    expect(await editProject({ name: "gone", newName: "lost", newRepo: gone })).toMatchObject({ name: "lost", repo: gone, changed: true, yamlUpdated: false, yamlRefused: null });
  });

  test("a devhq.yaml it can't edit is said, and the rename stands", async () => {
    const repo = repoAt("app", "project: { name: app, workspaces_dir: ./w, base_branch: main }\n");
    registerProject("app", repo);
    const edit = await editProject({ name: "app", newName: "shop" });
    expect(edit).toMatchObject({ name: "shop", changed: true, yamlUpdated: false });
    expect(edit.yamlRefused).toBe("project.name couldn't be set in place: edit the file by hand.");
    expect(Object.keys(listProjects())).toEqual(["shop"]);

    // A devhq.yaml that is a link out of the repo is refused by the file editor, never written through.
    const outside = join(dir, "outside.yaml");
    writeFileSync(outside, CONFIG);
    const linked = repoAt("linked");
    symlinkSync(outside, join(linked, "devhq.yaml"));
    registerProject("app", linked);
    const viaLink = await editProject({ name: "app", newName: "store" });
    expect(viaLink).toMatchObject({ name: "store", yamlUpdated: false });
    expect(viaLink.yamlRefused).not.toBeNull();
    expect(readFileSync(outside, "utf8")).toBe(CONFIG);
  });

  test("refuses a name another project has, or one that isn't a name, changing nothing", async () => {
    seedApp();
    const all = totals();
    const taken = await refusal(editProject({ name: "app", newName: " other " }));
    expect([taken.code, taken.detail?.field]).toEqual(["PROJECT_EXISTS", "name"]);
    for (const bad of ["", "   ", ".", "..", "a/b", "a\\b", "a\nb", "tab\there"]) {
      const e = await refusal(editProject({ name: "app", newName: bad }));
      expect([bad, e.detail?.field]).toEqual([bad, "name"]);
    }
    expect(totals()).toEqual(all);
    expect(Object.keys(listProjects()).sort()).toEqual(["app", "other"]);
  });

  test("a project it doesn't have is refused", async () => {
    expect((await refusal(editProject({ name: "nope", newName: "x" }))).code).toBe("PROJECT_NOT_FOUND");
  });

  test("names are trimmed; a name with spaces or dots in it is one", () => {
    expect(cleanProjectName("  my app  ")).toBe("my app");
    expect(cleanProjectName("app.v2")).toBe("app.v2");
  });
});

// ── Moving its repo ─────────────────────────────────────────────────────────

describe("editProject: its repo's folder", () => {
  test("moves the project and its repo rows, recording where it was; renaming nothing", async () => {
    const { repo } = seedApp();
    const moved = repoAt("app-moved", CONFIG);
    const edit = await editProject({ name: "app", newRepo: moved }, 99);
    expect(edit).toMatchObject({ name: "app", was: "app", repo: moved, wasRepo: repo, changed: true, yamlUpdated: false });
    expect(listProjects().app.repo).toBe(moved);
    expect(db().query("SELECT DISTINCT repo_path FROM workspace_repos WHERE project = 'app'").all()).toEqual([{ repo_path: moved }]);
    expect(db().query("SELECT kind, project, ref, at FROM events WHERE kind LIKE 'project_%' AND kind != 'project_added'").all()).toEqual([{ kind: "project_moved", project: "app", ref: repo, at: 99 }]);
    expect(readFileSync(join(moved, "devhq.yaml"), "utf8")).toBe(CONFIG);
  });

  test("renamed and moved at once: the new row has the new folder, and so does every repo row", async () => {
    seedApp();
    const moved = repoAt("shop", CONFIG);
    const edit = await editProject({ name: "app", newName: "shop", newRepo: moved });
    expect(edit).toMatchObject({ name: "shop", repo: moved, yamlUpdated: true });
    expect(db().query("SELECT DISTINCT repo_path FROM workspace_repos WHERE project = 'shop'").all()).toEqual([{ repo_path: moved }]);
    expect((db().query("SELECT kind FROM events WHERE kind IN ('project_renamed', 'project_moved') ORDER BY id").all() as { kind: string }[]).map((e) => e.kind)).toEqual(["project_renamed", "project_moved"]);
    expect(readFileSync(join(moved, "devhq.yaml"), "utf8")).toContain("  name: shop   # what devhq calls it");
  });

  test("refuses a folder that isn't there or isn't a git repo, beside the repo field, changing nothing", async () => {
    const { repo } = seedApp();
    const all = totals();
    const missing = await refusal(editProject({ name: "app", newRepo: join(dir, "nowhere") }));
    expect([missing.code, missing.detail?.field]).toEqual(["NOT_FOUND", "repo"]);
    const plain = join(dir, "plain");
    mkdirSync(plain);
    const notGit = await refusal(editProject({ name: "app", newRepo: plain }));
    expect([notGit.code, notGit.detail?.field]).toEqual(["NOT_GIT_REPO", "repo"]);
    // An empty one is no folder, never the one devhq happens to run in.
    const blank = await refusal(editProject({ name: "app", newRepo: "  " }));
    expect([blank.code, blank.detail?.field]).toEqual(["USAGE", "repo"]);
    // Refused before the rename asked with it, too.
    expect((await refusal(editProject({ name: "app", newName: "shop", newRepo: plain }))).code).toBe("NOT_GIT_REPO");
    expect(totals()).toEqual(all);
    expect(listProjects().app.repo).toBe(repo);
  });

  test("the name and folder it has already change nothing, the folder unchecked though it is gone", async () => {
    const repo = repoAt("app");
    registerProject("app", repo);
    renameSync(repo, join(dir, "elsewhere"));
    const all = totals();
    expect(await editProject({ name: "app", newName: "app", newRepo: `${repo}/` })).toMatchObject({ changed: false, yamlUpdated: false });
    expect(totals()).toEqual(all);
  });
});

// ── Live terminals' labels ──────────────────────────────────────────────────

function labelling(terminals: TerminalFacts[], o: { failList?: boolean } = {}): { terminal: Terminal; set: string[] } {
  const set: string[] = [];
  const terminal = {
    id: "hc",
    label: "Herdr Core",
    list: async () => {
      if (o.failList) throw new Error("hc isn't running");
      return terminals;
    },
    setLabel: async (ref: { id: string }, key: string, value: string | null) => void set.push(`${ref.id} ${key}=${value}`),
  } as unknown as Terminal;
  return { terminal, set };
}

const facts = (id: string, labels: Record<string, string>): TerminalFacts => ({ ref: { machine: null, id }, labels }) as unknown as TerminalFacts;

describe("relabelProject", () => {
  test("labels every live terminal of the old name with the new one, and no other", async () => {
    const hc = labelling([facts("t1", { [PROJECT_LABEL]: "app" }), facts("t2", { [PROJECT_LABEL]: " app " }), facts("t3", { [PROJECT_LABEL]: "other" }), facts("t4", {})]);
    const tmux = { id: "tmux", list: async () => [facts("t9", { [PROJECT_LABEL]: "app" })] } as unknown as Terminal;
    expect(await relabelProject({ hc: hc.terminal, tmux }, "app", "shop")).toBe(2);
    expect(hc.set).toEqual([`t1 ${PROJECT_LABEL}=shop`, `t2 ${PROJECT_LABEL}=shop`]);
  });

  test("a backend it can't reach relabels nothing and refuses nothing", async () => {
    const hc = labelling([], { failList: true });
    expect(await relabelProject({ hc: hc.terminal, tmux: hc.terminal }, "app", "shop")).toBe(0);
  });
});

// ── The verbs ───────────────────────────────────────────────────────────────

function ctxWith(backends: TerminalBackends): VerbContext {
  return { actor: "you", actorRef: null, cwd: "/", interactive: null, backends, transcripts: () => null, tidy: { doctor: () => [] }, now: () => 5 };
}

const runVerb = (name: string, args: Record<string, unknown>, ctx: VerbContext) => {
  const verb = verbNamed(name);
  return verb.handler(readArgs(verb, args, (a) => `missing ${a.name}`), ctx);
};

describe("project.edit and project.rename", () => {
  test("rename the project and relabel its live terminals; asking for no change is refused", async () => {
    registerProject("app", repoAt("app", CONFIG));
    const hc = labelling([facts("t1", { [PROJECT_LABEL]: "app" })]);
    const ctx = ctxWith({ hc: hc.terminal, tmux: { id: "tmux", list: async () => [] } as unknown as Terminal });
    expect(await runVerb("project.rename", { project: "app", name: "shop" }, ctx)).toMatchObject({ name: "shop", was: "app", yamlUpdated: true, relabelled: 1 });
    expect(hc.set).toEqual([`t1 ${PROJECT_LABEL}=shop`]);
    const moved = repoAt("moved");
    expect(await runVerb("project.edit", { project: "shop", repo: moved }, ctx)).toMatchObject({ name: "shop", repo: moved, relabelled: 0 });
    expect((await refusal(runVerb("project.edit", { project: "shop" }, ctx))).code).toBe("USAGE");
  });
});

// ── The command line, end to end ────────────────────────────────────────────

describe("e2e: devhq projects edit and rename", () => {
  test("rename and repoint a project, its devhq.yaml following, as text and as one JSON line", () => {
    const e = setupE2E();
    const repo = makeRepoFixture(e.home, "app", { yaml: CONFIG });
    expect(e.run(["projects", "add", repo]).status).toBe(0);

    const edited = e.run(["projects", "edit", "app", "--name", "shop", "--json"]);
    expect(edited.status).toBe(0);
    const json = JSON.parse(edited.stdout.trim().split("\n").at(-1)!);
    expect(json).toMatchObject({ ok: true, name: "shop", was: "app", changed: true, yamlUpdated: true });
    expect(readFileSync(join(repo, "devhq.yaml"), "utf8")).toContain("  name: shop   # what devhq calls it");

    const renamed = e.run(["projects", "rename", "shop", "store"]);
    expect(renamed.status).toBe(0);
    expect(stripAnsi(renamed.stdout)).toContain("Renamed shop to store.");

    const moved = makeRepoFixture(e.home, "store-moved", { yaml: CONFIG.replace("name: app", "name: store") });
    const repointed = e.run(["projects", "edit", "store", "--repo", moved]);
    expect(repointed.status).toBe(0);
    expect(stripAnsi(repointed.stdout)).toContain("store is at");

    const list = stripAnsi(e.run(["projects", "list"]).stdout);
    expect(list).toContain("store");
    expect(list).toContain(moved);
    expect(list).not.toContain("shop");

    const refused = e.run(["projects", "rename", "store", "a/b", "--json"]);
    expect(refused.status).not.toBe(0);
    expect(JSON.parse(refused.stdout.trim())).toMatchObject({ ok: false, error: { code: "PROJECT_NAME_INVALID" } });
    expect(stripAnsi(e.run(["projects", "--help"]).stdout)).toContain("rename <name> <new name>");
  });
});
