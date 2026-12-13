import { describe, expect, test, afterEach } from "bun:test";
import { Database } from "bun:sqlite";
import { spawnSync } from "child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "fs";
import { basename, dirname, join } from "path";
import { tmpDir, cleanupTmpDirs, filesIn, writeAndDie, writeAndHold } from "./helpers";
import { setupE2E, stripAnsi } from "./e2e-helpers";
import { buildV1Database, V1_SCHEMA, type V1Fixture } from "./fixtures";
import { appliedVersionsOf, closing, copyUntouched, getDb, loadMigrations, readUntouched, resetDbPath, setDbPath } from "../src/core/db";
import { rehearse } from "../src/core/rehearse";
import { DevhqError } from "../src/ui";

afterEach(() => cleanupTmpDirs());

const LATEST = loadMigrations().at(-1)!.version;

// ── Source states ───────────────────────────────────────────────────────────

/**
 * A v1 database in WAL mode with no -wal or -shm beside it: what a devhq that
 * closed cleanly leaves. Built elsewhere and copied in, so no connection in
 * this process has the file open.
 */
function cleanSource(dir = tmpDir()): { dir: string; path: string; fixture: V1Fixture } {
  const scratch = tmpDir();
  const fixture = buildV1Database(join(scratch, "build.db"));
  const path = join(dir, "devhq.db");
  const build = new Database(fixture.path, { readonly: true });
  build.run("VACUUM INTO ?", [path]);
  build.close();
  // VACUUM INTO writes a rollback-journal file; v1's files are WAL mode.
  const wal = new Database(path);
  wal.exec("PRAGMA journal_mode = WAL");
  wal.close();
  expect(readdirSync(dir).filter((f) => f.startsWith("devhq.db"))).toEqual(["devhq.db"]);
  return { dir, path, fixture: { ...fixture, path } };
}

/** SQL adding `n` tickets, which a writer then leaves in the -wal. */
const tickets = (n: number): string =>
  "INSERT INTO tickets (project, title, created_at, updated_at) VALUES ('hearth', 'wal only', 1, 1);\n".repeat(n);

/** Run `read`, checking that every file in `dir` is as it was, byte for byte, the -shm too, and that none appeared. */
function untouchedBy<T>(dir: string, read: () => T): T {
  const before = filesIn(dir);
  const result = read();
  expect(filesIn(dir)).toEqual(before);
  return result;
}

const ticketsIn = (path: string): number =>
  readUntouched(path, (db) => (db.query("SELECT COUNT(*) AS n FROM tickets").get() as { n: number }).n);

const quietly = <T>(fn: () => T): T => {
  const orig = console.error;
  console.error = () => {};
  try {
    return fn();
  } finally {
    console.error = orig;
  }
};

// ── readUntouched ───────────────────────────────────────────────────────────

describe("readUntouched", () => {
  test("a missing file is DB_NOT_FOUND", () => {
    let thrown: unknown;
    try {
      readUntouched(join(tmpDir(), "nope.db"), () => null);
    } catch (err) {
      thrown = err;
    }
    expect((thrown as DevhqError).code).toBe("DB_NOT_FOUND");
  });

  test("a database closed cleanly: reads it, and no file changes or appears", () => {
    const { dir, path, fixture } = cleanSource();
    expect(untouchedBy(dir, () => ticketsIn(path))).toBe(fixture.counts.tickets);
    expect(readdirSync(dir)).toEqual(["devhq.db"]);
  });

  test("a database a writer died on: reads the commits only in its -wal, and its -wal and -shm stay as they were", () => {
    const { dir, path, fixture } = cleanSource();
    writeAndDie(path, tickets(3));
    expect(readdirSync(dir).sort()).toEqual(["devhq.db", "devhq.db-shm", "devhq.db-wal"]);
    expect(untouchedBy(dir, () => ticketsIn(path))).toBe(fixture.counts.tickets + 3);
  });

  test("a -wal without its -shm: reads its commits, and creates no -shm", () => {
    const { dir, path, fixture } = cleanSource();
    writeAndDie(path, tickets(2));
    rmSync(`${path}-shm`);
    expect(untouchedBy(dir, () => ticketsIn(path))).toBe(fixture.counts.tickets + 2);
    expect(readdirSync(dir).sort()).toEqual(["devhq.db", "devhq.db-wal"]);
  });

  test("a database a live process has open: reads its commits, and no file of it changes, the -shm the writer shares included", async () => {
    const { dir, path, fixture } = cleanSource();
    const writer = await writeAndHold(path, tickets(1));
    try {
      expect(readdirSync(dir).sort()).toEqual(["devhq.db", "devhq.db-shm", "devhq.db-wal"]);
      expect(untouchedBy(dir, () => ticketsIn(path))).toBe(fixture.counts.tickets + 1);
    } finally {
      await writer.release();
    }
  });

  test("a writer died mid-transaction in rollback mode: reads the database as it was before, its journal left for its owner", () => {
    const dir = tmpDir();
    const path = join(dir, "other.db");
    const setup = new Database(path);
    setup.exec("PRAGMA journal_mode = DELETE; CREATE TABLE notes (body BLOB);");
    setup.exec("WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 400) INSERT INTO notes SELECT zeroblob(1000) FROM n;");
    setup.close();
    // A cache of two pages spills the transaction's pages into the file itself, their originals saved in the journal.
    const r = spawnSync(
      process.execPath,
      ["-e", `import { Database } from "bun:sqlite";
        const db = new Database(process.env.DEVHQ_TEST_DB);
        db.exec("PRAGMA cache_size = 2; BEGIN; UPDATE notes SET body = randomblob(1000);");
        process.kill(process.pid, "SIGKILL");`],
      { encoding: "utf8", env: { ...process.env, DEVHQ_TEST_DB: path } },
    );
    expect(r.signal).toBe("SIGKILL");
    expect(readdirSync(dir).sort()).toEqual(["other.db", "other.db-journal"]);
    const unchanged = untouchedBy(dir, () =>
      readUntouched(path, (db) => (db.query("SELECT COUNT(*) AS n FROM notes WHERE body = zeroblob(1000)").get() as { n: number }).n),
    );
    // The file alone holds most of the uncommitted update.
    expect(unchanged).toBe(400);
  });

  test("the ledger getDb has open in this process is read through SQLite, which keeps getDb's lock on the file", () => {
    const path = join(tmpDir(), "devhq.db");
    setDbPath(path);
    try {
      getDb();
      // A process's POSIX fcntl locks on a file: closing any descriptor on it would drop them all.
      // Linux exposes the lock table in /proc/locks; on macOS, a child probing with non-blocking
      // fcntl.lockf(LOCK_EX | LOCK_NB) fails with BlockingIOError iff our lock is still held.
      const { ino } = statSync(path);
      const holdsLock = () => {
        if (existsSync("/proc/locks")) {
          return readFileSync("/proc/locks", "utf8")
            .split("\n")
            .some((line) => {
              const [, , , , pid, file] = line.trim().split(/\s+/);
              return pid === String(process.pid) && file?.endsWith(`:${ino}`);
            });
        }
        const probe = spawnSync(
          "python3",
          [
            "-c",
            "import fcntl, os, sys\nfd = os.open(sys.argv[1], os.O_RDWR)\ntry:\n  fcntl.lockf(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)\n  print('free')\nexcept BlockingIOError:\n  print('locked')",
            path,
          ],
          { encoding: "utf8" },
        );
        return probe.status === 0 && probe.stdout.trim() === "locked";
      };
      expect(holdsLock()).toBe(true);
      expect(readUntouched(path, (db) => appliedVersionsOf(db).at(-1))).toBe(LATEST);
      expect(holdsLock()).toBe(true);
    } finally {
      resetDbPath();
    }
  });

  test("a copy whose files changed while it was read is never used: it copies again, and gets the database after the change", () => {
    const { path, fixture } = cleanSource();
    writeAndDie(path, tickets(1));
    let commits = 0;
    // A writer commits just after the -wal is read the first time, before the second read.
    const copy = copyUntouched(path, tmpDir(), (file) => {
      const bytes = readFileSync(file);
      if (file.endsWith("-wal") && commits++ === 0) writeAndDie(path, tickets(1));
      return bytes;
    });
    const n = closing(new Database(copy), (db) => (db.query("SELECT COUNT(*) AS n FROM tickets").get() as { n: number }).n);
    expect(n).toBe(fixture.counts.tickets + 2);
  });

  test("a database that changes on every try is refused, DB_BUSY, rather than read as no moment of it", () => {
    const { path } = cleanSource();
    writeAndDie(path, tickets(1));
    let thrown: unknown;
    try {
      copyUntouched(path, tmpDir(), (file) => {
        const bytes = readFileSync(file);
        if (file.endsWith("-wal")) writeAndDie(path, tickets(1));
        return bytes;
      });
    } catch (err) {
      thrown = err;
    }
    expect((thrown as DevhqError).code).toBe("DB_BUSY");
  });

  test("a database written all the while is read as one moment of it each time, or not at all", async () => {
    const { path, fixture } = cleanSource();
    // Commits, and checkpoints every few pages, so the file and its -wal both keep changing.
    const writer = Bun.spawn(
      [process.execPath, "-e", `import { Database } from "bun:sqlite";
        const db = new Database(process.env.DEVHQ_TEST_DB);
        db.exec("PRAGMA busy_timeout = 5000; PRAGMA wal_autocheckpoint = 4");
        console.log("writing");
        const until = Date.now() + 1500;
        for (let i = 0; Date.now() < until; i++) {
          db.run("INSERT INTO tickets (project, title, created_at, updated_at) VALUES ('hearth', ?, 1, 1)", ["live " + i + " " + "x".repeat(i % 900)]);
          Bun.sleepSync(1);
        }`],
      { env: { ...process.env, DEVHQ_TEST_DB: path }, stdout: "pipe", stderr: "inherit" },
    );
    try {
      const reader = writer.stdout.getReader();
      await reader.read();
      reader.releaseLock();
      const seen: number[] = [];
      let busy = 0;
      while (writer.exitCode === null) {
        try {
          const read = readUntouched(path, (db) => ({
            n: (db.query("SELECT COUNT(*) AS n FROM tickets").get() as { n: number }).n,
            check: (db.query("PRAGMA integrity_check").get() as { integrity_check: string }).integrity_check,
          }));
          expect(read.check).toBe("ok");
          seen.push(read.n);
        } catch (err) {
          if ((err as DevhqError).code !== "DB_BUSY") throw err;
          busy++;
        }
        await Bun.sleep(5);
      }
      expect(await writer.exited).toBe(0);
      expect(seen.length).toBeGreaterThan(3);
      expect(seen[0]).toBeGreaterThanOrEqual(fixture.counts.tickets);
      // No read went back in time, as one taking a file from after a checkpoint and the -wal from before could.
      expect(seen).toEqual([...seen].sort((a, b) => a - b));
    } finally {
      writer.kill();
      await writer.exited;
    }
  });
});

// ── rehearse ────────────────────────────────────────────────────────────────

describe("rehearse", () => {
  test("on a v1 database: counts match, every workspace gets an identity, every check passes", () => {
    const { path, fixture } = cleanSource();
    const report = quietly(() => rehearse(path));

    expect(report.ok).toBe(true);
    expect(report.schemaBefore).toBe(V1_SCHEMA);
    expect(report.schemaAfter).toBe(LATEST);
    expect(report.applied).toEqual(loadMigrations().filter((m) => m.version > V1_SCHEMA).map((m) => m.version));
    for (const [table, n] of Object.entries(fixture.counts)) {
      expect(report.tables.find((t) => t.table === table)).toEqual({ table, before: n, after: n });
    }
    expect(report.checks.map((c) => c.name)).toEqual([
      "source is a devhq database",
      "migrations apply",
      "backup taken before migrating",
      "row counts unchanged",
      "every workspace has a uid",
      "every workspace has exactly one repo row",
      "repo rows match their workspace",
      "every agent became an ended run",
      "integrity check",
      "no new foreign key violations",
    ]);
    expect(report.checks.every((c) => c.ok)).toBe(true);
    expect(report.checks.find((c) => c.name === "every agent became an ended run")?.detail).toBe(
      `${fixture.counts.agents} agents, ${fixture.counts.agents} runs`,
    );
    expect(report.copy).toBeNull();
  });

  test("lists the tables the migrations add after the source's, with no count before", () => {
    const { path, fixture } = cleanSource();
    const report = quietly(() => rehearse(path));
    const added = report.tables.filter((t) => t.before === null);
    expect(added).toEqual([
      // Sorted by name, as the snapshot reads them.
      { table: "briefs", before: null, after: 0 },
      { table: "checks", before: null, after: 0 },
      { table: "devices", before: null, after: 0 },
      { table: "pairing_codes", before: null, after: 0 },
      { table: "receipts", before: null, after: 0 },
      { table: "runs", before: null, after: fixture.counts.agents },
      { table: "task_messages", before: null, after: 0 },
      { table: "tasks", before: null, after: 0 },
      { table: "views", before: null, after: 6 },
      { table: "voyage_folders", before: null, after: 0 },
      { table: "voyages", before: null, after: 0 },
      { table: "walkthroughs", before: null, after: 0 },
      { table: "workspace_repos", before: null, after: fixture.counts.workspaces },
    ]);
    expect(report.tables.slice(0, report.tables.length - added.length).every((t) => t.before !== null)).toBe(true);
  });

  test("fails, naming it, when an agent can't become a run", () => {
    const { path } = cleanSource();
    // An agent whose ticket row is gone (only possible with foreign keys off).
    const raw = new Database(path);
    raw.run(
      `INSERT INTO agents (id, ticket_id, workspace_dir, project, tmux_session, tmux_window, claude_session, status, started_at)
       VALUES (40, 999, '/gone/ws', 'devhq', 's', 'w', 'c', 'stopped', 1)`,
    );
    raw.close();

    const report = quietly(() => rehearse(path));

    expect(report.ok).toBe(false);
    const failed = report.checks.filter((c) => !c.ok);
    expect(failed.map((c) => c.name)).toEqual(["every agent became an ended run"]);
    expect(failed[0].detail).toBe("no run: agent 40 (its ticket 999 is missing)");
  });

  test("doesn't judge the runs backfill of a database that already had it", () => {
    const { path } = cleanSource();
    const kept = quietly(() => rehearse(path, { keep: true }));
    // v1 after a rollback: it writes agents that never become runs.
    const raw = new Database(kept.copy!);
    raw.run(
      `INSERT INTO agents (ticket_id, workspace_dir, project, tmux_session, tmux_window, claude_session, status, started_at)
       VALUES (4, '/x', 'devhq', 's', 'w', 'c', 'running', 1)`,
    );
    raw.close();
    const report = quietly(() => rehearse(kept.copy!));
    rmSync(join(kept.copy!, ".."), { recursive: true, force: true });

    expect(report.ok).toBe(true);
    expect(report.checks.some((c) => c.name === "every agent became an ended run")).toBe(false);
  });

  test("never writes to a cleanly closed WAL source, and creates nothing beside it", () => {
    const { dir, path } = cleanSource();
    untouchedBy(dir, () => quietly(() => rehearse(path)));
  });

  test("a source a devhq died on, left with -wal and -shm: reads the -wal's rows, and every file stays as it was, byte for byte", () => {
    const { dir, path, fixture } = cleanSource();
    writeAndDie(path, tickets(3));
    expect(readdirSync(dir).sort()).toEqual(["devhq.db", "devhq.db-shm", "devhq.db-wal"]);

    const report = untouchedBy(dir, () => quietly(() => rehearse(path)));

    expect(report.ok).toBe(true);
    expect(report.tables.find((t) => t.table === "tickets")).toEqual({
      table: "tickets",
      before: fixture.counts.tickets + 3,
      after: fixture.counts.tickets + 3,
    });
  });

  test("a source a live devhq is writing: sees its uncheckpointed commits, and every file stays as it was, the -shm included", async () => {
    const { dir, path, fixture } = cleanSource();
    const writer = await writeAndHold(path, tickets(1));
    try {
      expect(readdirSync(dir).sort()).toEqual(["devhq.db", "devhq.db-shm", "devhq.db-wal"]);
      const report = untouchedBy(dir, () => quietly(() => rehearse(path)));
      expect(report.ok).toBe(true);
      expect(report.tables.find((t) => t.table === "tickets")?.before).toBe(fixture.counts.tickets + 1);
    } finally {
      await writer.release();
    }
  });

  test("the source's schema is unchanged afterwards", () => {
    const { path } = cleanSource();
    quietly(() => rehearse(path));
    expect(readUntouched(path, (db) => appliedVersionsOf(db).at(-1))).toBe(V1_SCHEMA);
  });

  test("removes its temp folders, the source's copy's too, or keeps the migrated copy with keep", () => {
    const { path } = cleanSource();
    writeAndDie(path, tickets(1));
    // A temp folder of this test's own: another suite running at the same time rehearses too.
    const temp = tmpDir();
    const before = process.env.TMPDIR;
    process.env.TMPDIR = temp;
    try {
      quietly(() => rehearse(path));
      expect(readdirSync(temp)).toEqual([]);

      const kept = quietly(() => rehearse(path, { keep: true }));
      expect(kept.copy).not.toBeNull();
      expect(readdirSync(temp)).toEqual([basename(dirname(kept.copy!))]);
      const copy = new Database(kept.copy!, { readonly: true });
      expect(appliedVersionsOf(copy).at(-1)).toBe(LATEST);
      copy.close();
    } finally {
      if (before === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = before;
    }
  });

  test("an up-to-date database applies nothing and needs no backup", () => {
    const { path } = cleanSource();
    const kept = quietly(() => rehearse(path, { keep: true }));
    const report = quietly(() => rehearse(kept.copy!));
    rmSync(join(kept.copy!, ".."), { recursive: true, force: true });

    expect(report.ok).toBe(true);
    expect(report.applied).toEqual([]);
    expect(report.checks.some((c) => c.name === "backup taken before migrating")).toBe(false);
  });

  test("fails when a workspace would end up without its repo row", () => {
    const { path } = cleanSource();
    // A workspace whose project row is gone (only possible with foreign keys
    // off): the migration skips its repo row, and the rehearsal must say so.
    const raw = new Database(path);
    raw.run("INSERT INTO workspaces (dir, project, branch, idx, created_at) VALUES ('/gone/ws', 'gone', 'x', 1, '2026-11-01')");
    raw.close();

    const report = quietly(() => rehearse(path));

    expect(report.ok).toBe(false);
    const failed = report.checks.filter((c) => !c.ok);
    expect(failed.map((c) => c.name)).toEqual(["every workspace has exactly one repo row"]);
    expect(failed[0].detail).toContain("/gone/ws (its project row is missing)");
  });

  test("fails a file that isn't a devhq database", () => {
    const dir = tmpDir();
    const path = join(dir, "other.db");
    const db = new Database(path);
    db.exec("CREATE TABLE notes (body TEXT); INSERT INTO notes VALUES ('hi');");
    db.close();
    const report = quietly(() => rehearse(path));
    expect(report.ok).toBe(false);
    expect(report.checks.find((c) => c.name === "source is a devhq database")?.ok).toBe(false);
  });
});

// ── devhq db (CLI) ──────────────────────────────────────────────────────────

describe("devhq db (CLI)", () => {
  /** A temp HOME whose ~/.devhq/devhq.db is the v1 fixture, with config.yaml and Caddyfile. */
  function homeWithV1Db() {
    const e = setupE2E();
    const devhqDir = join(e.home, ".devhq");
    mkdirSync(devhqDir, { recursive: true });
    const { path } = cleanSource(devhqDir);
    writeFileSync(join(devhqDir, "config.yaml"), "base_domain: dev.localhost\n");
    writeFileSync(join(devhqDir, "Caddyfile"), "# routes\n");
    return { e, devhqDir, path };
  }

  test("rehearse --json prints exactly one JSON line on stdout and exits 0", () => {
    const { path } = cleanSource();
    const e = setupE2E();
    const r = e.run(["db", "rehearse", path, "--json"]);
    expect(r.status).toBe(0);
    const lines = r.stdout.split("\n").filter((l) => l !== "");
    expect(lines).toHaveLength(1);
    const report = JSON.parse(lines[0]);
    expect(report.ok).toBe(true);
    expect(report.schemaBefore).toBe(V1_SCHEMA);
    // The human report went to stderr.
    expect(stripAnsi(r.stderr)).toContain("Every check passed");
  });

  test("rehearse exits non-zero when a check fails, still with one JSON line", () => {
    const { path } = cleanSource();
    const raw = new Database(path);
    raw.run("INSERT INTO workspaces (dir, project, branch, idx, created_at) VALUES ('/gone/ws', 'gone', 'x', 1, '2026-11-01')");
    raw.close();
    const e = setupE2E();
    const r = e.run(["db", "rehearse", path, "--json"]);
    expect(r.status).not.toBe(0);
    const lines = r.stdout.split("\n").filter((l) => l !== "");
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]).ok).toBe(false);
    expect(stripAnsi(r.stderr)).toContain("Rehearsal failed: 1 check failed.");
  });

  test("rehearse defaults to ~/.devhq/devhq.db and leaves it unmigrated", () => {
    const { e, devhqDir, path } = homeWithV1Db();
    writeAndDie(path, tickets(1));
    const before = filesIn(devhqDir);
    const r = e.run(["db", "rehearse"]);
    expect(r.status).toBe(0);
    expect(stripAnsi(r.stdout)).toContain(`Rehearsal of ${path}`);
    // No file in ~/.devhq changed or appeared: no migration, no backup, no
    // -wal/-shm. (The CLI's log folder isn't a file, so it's not compared.)
    const after = filesIn(devhqDir);
    expect(after).toEqual(before);
    expect(existsSync(join(devhqDir, "backups"))).toBe(false);
  });

  test("backup copies the database, config.yaml and Caddyfile without migrating anything, or changing a file there", () => {
    const { e, devhqDir, path } = homeWithV1Db();
    writeAndDie(path, tickets(2));
    const before = filesIn(devhqDir);
    expect(Object.keys(before)).toEqual(["Caddyfile", "config.yaml", "devhq.db", "devhq.db-shm", "devhq.db-wal"]);

    const r = e.run(["db", "backup", "--json"]);
    expect(r.status).toBe(0);
    const lines = r.stdout.split("\n").filter((l) => l !== "");
    expect(lines).toHaveLength(1);
    const { ok, source, backup } = JSON.parse(lines[0]);
    expect(ok).toBe(true);
    expect(source).toBe(path);
    expect(backup).toMatch(new RegExp(`^${join(devhqDir, "backups")}/devhq-manual-\\d{8}-\\d{6}\\.db$`));

    const stem = backup.slice(0, -".db".length);
    expect(readFileSync(`${stem}.config.yaml`, "utf8")).toBe("base_domain: dev.localhost\n");
    expect(readFileSync(`${stem}.Caddyfile`, "utf8")).toBe("# routes\n");
    const copy = new Database(backup, { readonly: true });
    expect(appliedVersionsOf(copy).at(-1)).toBe(V1_SCHEMA);
    // The commits only in the -wal are in the backup too.
    expect((copy.query("SELECT COUNT(*) AS n FROM tickets WHERE title = 'wal only'").get() as { n: number }).n).toBe(2);
    copy.close();
    expect(filesIn(devhqDir)).toEqual(before);
  });

  test("--json errors are still exactly one JSON line on stdout, with the explanation on stderr", () => {
    const e = setupE2E();
    const jsonLine = (r: { stdout: string }) => {
      const lines = r.stdout.split("\n").filter((l) => l !== "");
      expect(lines).toHaveLength(1);
      return JSON.parse(lines[0]);
    };

    const missing = e.run(["db", "rehearse", join(tmpDir(), "nope.db"), "--json"]);
    expect(missing.status).not.toBe(0);
    expect(jsonLine(missing)).toMatchObject({ ok: false, error: { code: "DB_NOT_FOUND" } });

    const notDb = join(tmpDir(), "notes.txt");
    writeFileSync(notDb, "not a database at all, just some text that is long enough to have a header");
    const garbage = e.run(["db", "rehearse", notDb, "--json"]);
    expect(garbage.status).not.toBe(0);
    expect(jsonLine(garbage)).toMatchObject({ ok: false, error: { code: "DB_ERROR" } });

    const usage = e.run(["db", "backup", "extra", "--json"]);
    expect(usage.status).not.toBe(0);
    expect(jsonLine(usage)).toMatchObject({ ok: false, error: { code: "USAGE" } });

    const noDb = e.run(["db", "backup", "--json"]);
    expect(noDb.status).not.toBe(0);
    expect(jsonLine(noDb)).toMatchObject({ ok: false, error: { code: "DB_NOT_FOUND" } });
  });

  test("an unknown flag is a usage error", () => {
    const e = setupE2E();
    const r = e.run(["db", "rehearse", "--force"]);
    expect(r.status).not.toBe(0);
    expect(stripAnsi(r.stderr + r.stdout)).toContain("Unknown flag: --force");
  });
});
