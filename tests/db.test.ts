import { describe, expect, test, afterEach } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpDir, cleanupTmpDirs } from "./helpers";
import { applyMigrations } from "./db-test-helpers";
import {
  getDb,
  setDbPath,
  resetDbPath,
  appliedVersions,
  appliedVersionsOf,
  applyMigration,
  backupDatabase,
  backupStamp,
  configureConnection,
  loadMigrations,
  migrateDatabase,
} from "../src/core/db";
import { DevhqError } from "../src/ui";

afterEach(() => {
  resetDbPath();
  cleanupTmpDirs();
});

const shippedVersions = () => loadMigrations().map((m) => m.version);

describe("db migrations", () => {
  test("opens a fresh database and applies migrations", () => {
    const dir = tmpDir();
    setDbPath(join(dir, "test.db"));

    const db = getDb();
    expect(db).toBeDefined();
    expect(appliedVersions()).toEqual(shippedVersions());
  });

  test("migrations are numbered 1..N with no gaps", () => {
    const versions = shippedVersions();
    const all = Array.from({ length: versions.at(-1)! }, (_, i) => i + 1);
    expect(versions).toEqual(all);
  });

  test("reusing the connection does not re-apply migrations", () => {
    const dir = tmpDir();
    setDbPath(join(dir, "test.db"));

    getDb();
    const v1 = appliedVersions();
    getDb();
    const v2 = appliedVersions();
    expect(v1).toEqual(v2);
  });

  test("re-opening an existing database does not re-apply migrations", () => {
    const dir = tmpDir();
    const path = join(dir, "test.db");
    setDbPath(path);
    getDb();

    // Force close and re-open
    resetDbPath();
    setDbPath(path);
    expect(appliedVersions()).toEqual(shippedVersions());
  });

  test("creates parent directory if missing", () => {
    const dir = tmpDir();
    const path = join(dir, "nested", "deeper", "test.db");
    setDbPath(path);
    expect(() => getDb()).not.toThrow();
  });

  test("tickets table exists after migration", () => {
    const dir = tmpDir();
    setDbPath(join(dir, "test.db"));
    const db = getDb();

    const result = db.prepare(
      "SELECT name FROM sqlite_master WHERE type='table' AND name='tickets'",
    ).get();
    expect(result).toBeDefined();
  });
});

describe("opening a database never migrates one that holds data", () => {
  // A database left at schema 8 by an older devhq. In WAL mode, as every
  // devhq since v1 leaves its database.
  function existingDb(): { devhqDir: string; path: string } {
    const devhqDir = tmpDir();
    const path = join(devhqDir, "devhq.db");
    applyMigrations(path, 8);
    const db = new Database(path);
    db.exec("PRAGMA journal_mode = WAL");
    db.run("INSERT INTO projects (name, repo, created_at) VALUES ('app', '/r/app', 1)");
    db.close();
    return { devhqDir, path };
  }

  const schemaOf = (path: string) => {
    const raw = new Database(path, { readonly: true });
    try {
      return appliedVersionsOf(raw);
    } finally {
      raw.close();
    }
  };

  test("getDb refuses an existing database with pending migrations, naming them and the three steps, and changes nothing", () => {
    const { devhqDir, path } = existingDb();
    setDbPath(path);

    let thrown: unknown;
    try {
      getDb();
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(DevhqError);
    const e = thrown as DevhqError;
    expect(e.code).toBe("DB_NEEDS_MIGRATION");
    const pending = loadMigrations().filter((m) => m.version > 8);
    for (const m of pending) expect(e.message).toContain(m.file);
    expect(e.detail?.hint).toBe("devhq db backup, then devhq db rehearse, then devhq db migrate");

    expect(schemaOf(path)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(existsSync(join(devhqDir, "backups"))).toBe(false);
    // Every later open refuses the same way: nothing was cached half-open.
    expect(() => getDb()).toThrow(/devhq db migrate|0009/);
  });

  test("a fresh database is created at the current schema, with no backup", () => {
    const devhqDir = tmpDir();
    setDbPath(join(devhqDir, "devhq.db"));
    const { stderr } = quietly(() => getDb());
    expect(appliedVersions()).toEqual(shippedVersions());
    expect(existsSync(join(devhqDir, "backups"))).toBe(false);
    expect(stderr).toBe("");
  });

  test("an up-to-date database opens with no backup and no output", () => {
    const devhqDir = tmpDir();
    const path = join(devhqDir, "devhq.db");
    setDbPath(path);
    getDb();
    resetDbPath();
    setDbPath(path);
    const { stderr } = quietly(() => getDb());
    expect(existsSync(join(devhqDir, "backups"))).toBe(false);
    expect(stderr).toBe("");
  });

  test("several devhqs opening a brand-new database at once all get it whole, none refused half-way", async () => {
    const path = join(tmpDir(), "devhq.db");
    const script = `
      import { getDb, setDbPath, appliedVersions } from ${JSON.stringify(join(import.meta.dir, "..", "src", "core", "db.ts"))};
      setDbPath(process.env.DEVHQ_TEST_DB);
      getDb();
      console.log(appliedVersions().at(-1));
    `;
    const results = await Promise.all(
      Array.from({ length: 6 }, async () => {
        const p = Bun.spawn([process.execPath, "-e", script], {
          env: { ...process.env, DEVHQ_TEST_DB: path },
          stdout: "pipe",
          stderr: "pipe",
        });
        const [code, out, err] = await Promise.all([p.exited, new Response(p.stdout).text(), new Response(p.stderr).text()]);
        return { code, out: out.trim(), err: err.trim() };
      }),
    );
    const latest = String(shippedVersions().at(-1));
    for (const r of results) expect(r).toEqual({ code: 0, out: latest, err: "" });
    expect(schemaOf(path)).toEqual(shippedVersions());
  }, 30_000);

  describe("migrateDatabase: devhq db migrate", () => {
    test("backs up an existing database, with config.yaml and Caddyfile, then applies, and says what it did", () => {
      const { devhqDir, path } = existingDb();
      writeFileSync(join(devhqDir, "config.yaml"), "base_domain: dev.localhost\n");
      writeFileSync(join(devhqDir, "Caddyfile"), "# routes\n");

      const { value: result, stderr } = quietly(() => migrateDatabase(path));

      const backups = readdirSync(join(devhqDir, "backups")).sort();
      expect(backups).toHaveLength(3);
      const dbFile = backups.find((f) => f.endsWith(".db"))!;
      expect(dbFile).toMatch(/^devhq-pre-0009-\d{8}-\d{6}\.db$/);
      const stem = dbFile.slice(0, -".db".length);
      expect(backups).toContain(`${stem}.config.yaml`);
      expect(backups).toContain(`${stem}.Caddyfile`);
      expect(readFileSync(join(devhqDir, "backups", `${stem}.Caddyfile`), "utf8")).toBe("# routes\n");
      expect(result).toEqual({
        path,
        before: [1, 2, 3, 4, 5, 6, 7, 8],
        after: shippedVersions(),
        applied: shippedVersions().filter((v) => v > 8),
        backup: join(devhqDir, "backups", dbFile),
      });
      // The caller prints what it did; the library prints nothing.
      expect(stderr).toBe("");

      // The backup is the pre-migration database, data included.
      const backup = new Database(join(devhqDir, "backups", dbFile), { readonly: true });
      expect(appliedVersionsOf(backup)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
      expect(backup.prepare("SELECT name FROM projects").all()).toEqual([{ name: "app" }]);
      backup.close();

      expect(schemaOf(path)).toEqual(shippedVersions());
      setDbPath(path);
      expect(appliedVersions()).toEqual(shippedVersions());
    });

    test("skips config.yaml and Caddyfile when they don't exist", () => {
      const { devhqDir, path } = existingDb();
      migrateDatabase(path);
      const backups = readdirSync(join(devhqDir, "backups"));
      expect(backups).toHaveLength(1);
      expect(backups[0]).toEndWith(".db");
    });

    test("an up-to-date database: nothing applied, no backup", () => {
      const devhqDir = tmpDir();
      const path = join(devhqDir, "devhq.db");
      setDbPath(path);
      getDb();
      resetDbPath();
      expect(migrateDatabase(path)).toEqual({ path, before: shippedVersions(), after: shippedVersions(), applied: [], backup: null });
      expect(existsSync(join(devhqDir, "backups"))).toBe(false);
    });

    test("a missing database is refused, not created", () => {
      const path = join(tmpDir(), "devhq.db");
      expect(() => migrateDatabase(path)).toThrow(/No database at/);
      expect(existsSync(path)).toBe(false);
    });

    test("a failed backup applies no migration", () => {
      const { devhqDir, path } = existingDb();
      // A plain file where the backups folder should go makes the backup fail.
      writeFileSync(join(devhqDir, "backups"), "");

      let thrown: unknown;
      try {
        migrateDatabase(path);
      } catch (err) {
        thrown = err;
      }
      expect(thrown).toBeInstanceOf(DevhqError);
      expect((thrown as DevhqError).code).toBe("BACKUP_FAILED");
      expect(schemaOf(path)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);

      // Once the cause is gone, it backs up and migrates.
      rmSync(join(devhqDir, "backups"));
      migrateDatabase(path);
      expect(schemaOf(path)).toEqual(shippedVersions());
      expect(readdirSync(join(devhqDir, "backups"))).toHaveLength(1);
    });

    test("several devhqs migrating an old database at once all succeed, and every backup is a real pre-migration copy", async () => {
      const { devhqDir, path } = existingDb();
      const script = `
        import { migrateDatabase } from ${JSON.stringify(join(import.meta.dir, "..", "src", "core", "db.ts"))};
        console.log(JSON.stringify(migrateDatabase(process.env.DEVHQ_TEST_DB)));
      `;
      const results = await Promise.all(
        Array.from({ length: 6 }, async () => {
          const p = Bun.spawn([process.execPath, "-e", script], {
            env: { ...process.env, DEVHQ_TEST_DB: path },
            stdout: "pipe",
            stderr: "pipe",
          });
          const [code, out, err] = await Promise.all([p.exited, new Response(p.stdout).text(), new Response(p.stderr).text()]);
          return { code, err: err.trim(), applied: code === 0 ? (JSON.parse(out).applied as number[]) : null };
        }),
      );
      for (const r of results) expect({ code: r.code, err: r.err }).toEqual({ code: 0, err: "" });
      // Each migration was applied once, by whichever devhq got there first.
      expect(results.flatMap((r) => r.applied!).sort((a, b) => a - b)).toEqual(shippedVersions().filter((v) => v > 8));
      expect(schemaOf(path)).toEqual(shippedVersions());
      const backups = readdirSync(join(devhqDir, "backups")).filter((f) => f.endsWith(".db"));
      expect(backups.length).toBeGreaterThanOrEqual(1);
      for (const b of backups) {
        const copy = new Database(join(devhqDir, "backups", b), { readonly: true });
        expect({ b, schema: appliedVersionsOf(copy).at(-1) }).toEqual({ b, schema: 8 });
        copy.close();
      }
    }, 30_000);
  });
});

function quietly<T>(fn: () => T): { value: T; stderr: string } {
  const lines: string[] = [];
  const orig = console.error;
  console.error = (...args: unknown[]) => lines.push(args.map(String).join(" "));
  try {
    return { value: fn(), stderr: lines.join("\n") };
  } finally {
    console.error = orig;
  }
}

describe("backups and applying one migration", () => {
  test("two backups in the same second get different names", () => {
    const devhqDir = tmpDir();
    const db = new Database(join(devhqDir, "devhq.db"));
    db.exec("CREATE TABLE t (a); INSERT INTO t VALUES (1);");
    writeFileSync(join(devhqDir, "Caddyfile"), "# routes\n");
    const at = new Date("2026-11-24T08:15:03Z");
    const first = backupDatabase(db, devhqDir, "manual", at);
    const second = backupDatabase(db, devhqDir, "manual", at);
    db.close();
    expect(first).toEndWith("/devhq-manual-20261124-081503.db");
    expect(second).toEndWith("/devhq-manual-20261124-081503-2.db");
    expect(readdirSync(join(devhqDir, "backups")).sort()).toEqual([
      "devhq-manual-20261124-081503-2.Caddyfile",
      "devhq-manual-20261124-081503-2.db",
      "devhq-manual-20261124-081503.Caddyfile",
      "devhq-manual-20261124-081503.db",
    ]);
  });

  test("a backup that fails part-way leaves nothing behind", () => {
    const devhqDir = tmpDir();
    const db = new Database(join(devhqDir, "devhq.db"));
    db.exec("CREATE TABLE t (a)");
    db.exec("BEGIN"); // VACUUM INTO refuses to run inside a transaction
    expect(() => backupDatabase(db, devhqDir, "manual")).toThrow(/transaction/);
    db.exec("ROLLBACK");
    db.close();
    expect(readdirSync(join(devhqDir, "backups"))).toEqual([]);
  });

  test("a migration another devhq already applied is skipped, not re-run", () => {
    const devhqDir = tmpDir();
    const path = join(devhqDir, "devhq.db");
    applyMigrations(path, 8);
    const db = new Database(path);
    const m9 = loadMigrations().find((m) => m.version === 9)!;
    applyMigration(db, m9);
    // 0009 adds a column: running its SQL twice would fail.
    expect(() => applyMigration(db, m9)).not.toThrow();
    expect(appliedVersionsOf(db)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
    db.close();
  });

  test("switching a database to WAL waits for another devhq's lock instead of failing", async () => {
    // Not yet in WAL mode: a brand-new file, or one another tool made. The
    // switch rewrites its header, asking for the write lock while holding a
    // read lock, which SQLite refuses at once (busy_timeout doesn't apply)
    // when another connection has the write lock.
    const path = join(tmpDir(), "devhq.db");
    const setup = new Database(path);
    setup.run("CREATE TABLE t (a)");
    setup.close();

    const holdMs = 1000;
    const holder = Bun.spawn(
      [
        process.execPath,
        "-e",
        `import { Database } from "bun:sqlite";
         const db = new Database(${JSON.stringify(path)});
         // As every devhq's connection does: its COMMIT waits out the read lock each retry of the switch takes.
         db.exec("PRAGMA busy_timeout = 5000");
         db.exec("BEGIN IMMEDIATE");
         console.log("locked");
         await Bun.sleep(${holdMs});
         const releasedAt = Date.now();
         db.exec("COMMIT");
         console.log(releasedAt);`,
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    const lines = holder.stdout.pipeThrough(new TextDecoderStream()).getReader();
    expect((await lines.read()).value?.trim()).toBe("locked");

    const db = new Database(path);
    const startedAt = Date.now();
    configureConnection(db);
    const doneAt = Date.now();
    expect((db.query("PRAGMA journal_mode").get() as { journal_mode: string }).journal_mode).toBe("wal");
    db.close();

    expect(await holder.exited).toBe(0);
    const releasedAt = Number((await lines.read()).value?.trim());
    expect(startedAt).toBeLessThan(releasedAt);
    expect(doneAt).toBeGreaterThanOrEqual(releasedAt);
  }, 15_000);

  test("backupStamp formats UTC as yyyymmdd-HHMMSS", () => {
    expect(backupStamp(new Date("2026-11-24T08:15:03.456Z"))).toBe("20261124-081503");
  });
});
