import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";

setDefaultTimeout(20_000);
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, readdirSync } from "fs";
import { join } from "path";
import { cleanupTmpDirs } from "./helpers";
import { applyMigrations } from "./db-test-helpers";
import { setupE2E, stripAnsi, type E2E } from "./e2e-helpers";
import { appliedVersionsOf, loadMigrations } from "../src/core/db";

afterEach(() => cleanupTmpDirs());

const shipped = () => loadMigrations().map((m) => m.version);
const STEPS = "devhq db backup, then devhq db rehearse, then devhq db migrate";

/** An e2e home whose ledger an older devhq left at schema 12, holding a project. */
function olderHome(): { e: E2E; path: string } {
  const e = setupE2E();
  mkdirSync(join(e.home, ".devhq"), { recursive: true });
  const path = join(e.home, ".devhq", "devhq.db");
  applyMigrations(path, 12);
  const db = new Database(path);
  db.exec("PRAGMA journal_mode = WAL");
  db.run("INSERT INTO projects (name, repo, created_at) VALUES ('app', '/r/app', 1)");
  db.close();
  return { e, path };
}

function schemaOf(path: string): number[] {
  const db = new Database(path, { readonly: true });
  try {
    return appliedVersionsOf(db);
  } finally {
    db.close();
  }
}

/** stdout as the one JSON line --json promises. */
function jsonLine(r: { stdout: string }): Record<string, any> {
  const lines = r.stdout.split("\n").filter((l) => l !== "");
  expect(lines).toHaveLength(1);
  return JSON.parse(lines[0]);
}

describe("an existing database with pending migrations", () => {
  test("every command but db, doctor and help refuses with exit 1, naming the migrations and the three steps; nothing migrates", () => {
    const { e, path } = olderHome();
    const pending = loadMigrations().filter((m) => m.version > 12);
    for (const args of [["watch", "--once"], ["ticket", "list", "--all"], [], ["view", "list"], ["watch", "install"]]) {
      const r = e.run(args);
      const out = stripAnsi(r.stdout + r.stderr);
      expect({ args, status: r.status }).toEqual({ args, status: 1 });
      for (const m of pending) expect(out).toContain(m.file);
      expect(out).toContain(STEPS);
    }
    // --json keeps its one line.
    const json = e.run(["ticket", "list", "--json"]);
    expect(json.status).toBe(1);
    expect(jsonLine(json)).toMatchObject({ ok: false, error: { code: "DB_NEEDS_MIGRATION" } });

    expect(schemaOf(path)).toEqual(shipped().filter((v) => v <= 12));
    expect(existsSync(join(e.home, ".devhq", "backups"))).toBe(false);
    // The watcher's unit wasn't written either: the refusal comes before any command runs.
    expect(existsSync(join(e.home, ".config", "systemd"))).toBe(false);
  });

  test("ruling 10: devhq serve refuses with the old-database banner's sentence and devhq db migrate, the details beneath", () => {
    const { e, path } = olderHome();
    const r = e.run(["serve", "--port", "1"]);
    const out = stripAnsi(r.stdout + r.stderr);
    expect(r.status).toBe(1);
    expect(out).toContain("This database is from an older devhq. The service won't start until you upgrade it.");
    expect(out).toContain("devhq db migrate");
    expect(out.replace(/\s+/g, " ")).toContain(`${path} is at schema 0012`);
    expect(schemaOf(path)).toEqual(shipped().filter((v) => v <= 12));
  });

  test("help, completion, doctor, db backup and db rehearse still run, and leave the schema as it was", () => {
    const { e, path } = olderHome();
    expect(e.run(["help"]).status).toBe(0);
    expect(e.run(["completion", "zsh"]).status).toBe(0);
    expect(e.run(["db", "--help"]).status).toBe(0);
    const doctor = jsonLine(e.run(["doctor", "--json"], { env: { SHELL: "/bin/sh" } }));
    const database = doctor.checks.find((c: { name: string }) => c.name === "database");
    expect(database).toMatchObject({ state: "failed", fix: expect.stringContaining("devhq db migrate") });
    expect(jsonLine(e.run(["db", "backup", "--json"])).ok).toBe(true);
    const rehearsal = e.run(["db", "rehearse", "--json"]);
    expect(rehearsal.status).toBe(0);
    expect(jsonLine(rehearsal).ok).toBe(true);
    expect(schemaOf(path)).toEqual(shipped().filter((v) => v <= 12));
  }, 30_000);

  test("devhq db migrate backs it up, applies them, prints what it did; then commands run, and a second migrate has nothing to do", () => {
    const { e, path } = olderHome();
    const r = e.run(["db", "migrate", "--json"]);
    expect(r.status).toBe(0);
    const line = jsonLine(r);
    const backups = join(e.home, ".devhq", "backups");
    expect(line).toEqual({
      ok: true,
      path,
      from: 12,
      to: shipped().at(-1),
      applied: shipped().filter((v) => v > 12),
      backup: expect.stringMatching(/\/devhq-pre-0013-\d{8}-\d{6}\.db$/),
    });
    expect(line.backup.startsWith(backups + "/")).toBe(true);
    expect(schemaOf(line.backup)).toEqual(shipped().filter((v) => v <= 12));
    expect(schemaOf(path)).toEqual(shipped());
    expect(stripAnsi(r.stderr)).toContain(`Backed up ${path} to ${line.backup}`);

    expect(e.run(["ticket", "list", "--all"]).status).toBe(0);
    const again = e.run(["db", "migrate"]);
    expect(again.status).toBe(0);
    expect(stripAnsi(again.stdout)).toContain("already at schema");
    expect(readdirSync(backups).filter((f) => f.endsWith(".db"))).toHaveLength(1);
  });

  test("human db migrate says what it applied and where the backup is", () => {
    const { e, path } = olderHome();
    const out = stripAnsi(e.run(["db", "migrate"]).stdout);
    expect(out).toContain(`Backed up ${path} to `);
    for (const m of loadMigrations().filter((m) => m.version > 12)) expect(out).toContain(m.file);
    expect(out).toContain(`schema 0012 → ${String(shipped().at(-1)).padStart(4, "0")}`);
  });
});

describe("a brand-new database", () => {
  test("is created by the first command that needs one, with no backup", () => {
    const e = setupE2E();
    const r = e.run(["ticket", "list", "--all"]);
    expect(r.status).toBe(0);
    const path = join(e.home, ".devhq", "devhq.db");
    expect(schemaOf(path)).toEqual(shipped());
    expect(existsSync(join(e.home, ".devhq", "backups"))).toBe(false);
  });

  test("db migrate on a home with no database refuses, and makes none", () => {
    const e = setupE2E();
    const r = e.run(["db", "migrate"]);
    expect(r.status).toBe(1);
    expect(stripAnsi(r.stdout + r.stderr)).toContain("No database at");
    expect(existsSync(join(e.home, ".devhq", "devhq.db"))).toBe(false);
  });
});
