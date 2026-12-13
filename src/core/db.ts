import { Database } from "bun:sqlite";
import { randomBytes } from "crypto";
import { closeSync, copyFileSync, existsSync, fsyncSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { basename, dirname, join, resolve } from "path";
import { devhqDir } from "./paths";
import { DevhqError } from "../ui";

const DEFAULT_DB_PATH = join(devhqDir(), "devhq.db");
const MIGRATIONS_DIR = join(import.meta.dir, "..", "db", "migrations");

/** Files of the devhq dir that every backup copies beside the database. */
const BACKED_UP_FILES = ["config.yaml", "Caddyfile"];

/**
 * How long a connection waits for another devhq's lock before failing with
 * "database is locked". Several devhq processes (the dashboard, agent hooks,
 * the watcher, the CLI) routinely open the file at once, including the first
 * time one creates it.
 */
const BUSY_TIMEOUT_MS = 5000;

let _db: Database | null = null;
let _dbPath = DEFAULT_DB_PATH;

/**
 * Override the db path (for tests). Closes any existing connection so the next
 * getDb() opens against the new path.
 */
export function setDbPath(path: string): void {
  if (_db) {
    _db.close();
    _db = null;
  }
  _dbPath = path;
}

export function resetDbPath(): void {
  if (_db) {
    _db.close();
    _db = null;
  }
  _dbPath = DEFAULT_DB_PATH;
}

/** The database file getDb() opens. */
export function dbPath(): string {
  return _dbPath;
}

/**
 * Get (and lazily open) the singleton database connection. Subsequent calls
 * reuse it.
 *
 * Opening never migrates a database that holds data (design §12). A
 * brand-new one, with no migration applied, is created at the current
 * schema. One with migrations applied and more pending is refused
 * (DB_NEEDS_MIGRATION), and so is every command that would use it, until
 * `devhq db migrate` applies them: an upgrade of the ledger is backed
 * up, rehearsed on a copy and applied with him there, never by whichever
 * process happened to open the file first after an update (a login starting
 * the watcher, an agent's hook). `devhq db` and doctor read the file without
 * this connection, so they still run.
 */
export function getDb(): Database {
  if (_db) return _db;
  _db = openLedger(_dbPath);
  return _db;
}

/**
 * A new connection to the ledger at `path`, opened as getDb opens its own
 * (see there): configured, and at this code's schema, which a brand-new
 * file is created at and a file behind it is refused for. The caller
 * closes it. For a store that keeps its own isolated ledger (a test's).
 */
export function openLedger(path: string): Database {
  mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path, { create: true });
  try {
    prepareLedger(db, path);
  } catch (err) {
    // Never hand out a connection whose schema isn't this code's: the next
    // call should retry from a clean open.
    db.close();
    throw err;
  }
  return db;
}

/**
 * Ready a connection as openLedger readies its own, for one its caller
 * opened. Changes nothing on a ledger already at this code's schema.
 * `path` names the file in a refusal.
 */
export function prepareLedger(db: Database, path: string = db.filename): void {
  configureConnection(db);
  openAtCurrentSchema(db, path);
}

/** Create a brand-new database's schema, or refuse one with pending migrations. Changes nothing else. */
function openAtCurrentSchema(db: Database, path: string): void {
  const applied = appliedVersionsOf(db);
  if (pendingMigrations(applied).length === 0) return;
  if (applied.length > 0) throw needsMigration(path, applied);
  // Under one write lock, so devhqs opening a brand-new file at once don't
  // see it half-made (which would read as an existing database to refuse):
  // the others wait for it, then find it whole.
  db.transaction(() => {
    createMigrationsTable(db);
    const now = appliedVersionsOf(db);
    if (now.length > 0 && pendingMigrations(now).length > 0) throw needsMigration(path, now);
    for (const migration of pendingMigrations(now)) applyMigration(db, migration);
  }).immediate();
}

function needsMigration(path: string, applied: readonly number[]): DevhqError {
  const pending = pendingMigrations(applied);
  return new DevhqError(
    `${path} is at schema ${formatVersion(Math.max(...applied))}, and this devhq needs ` +
      `${pending.length === 1 ? "1 more migration" : `${pending.length} more migrations`}: ` +
      `${pending.map((m) => m.file).join(", ")}. No command applies them by itself.`,
    "DB_NEEDS_MIGRATION",
    {
      why:
        "A database that holds data changes schema in three steps, with you there: back it up, " +
        "rehearse the migrations on a copy, then apply them. Until then every command but " +
        "devhq db and devhq doctor refuses, so nothing runs on a schema it wasn't written for.",
      hint: "devhq db backup, then devhq db rehearse, then devhq db migrate",
    },
  );
}

/**
 * Run `fn` with `db` as the connection getDb() returns, so code that reads
 * through getDb() reads `db` and never opens the real file.
 * doctor reads with it from a read-only connection, where any write throws.
 * The caller closes `db`.
 */
export function withConnection<T>(db: Database, fn: () => T): T {
  const previous = _db;
  _db = db;
  try {
    return fn();
  } finally {
    _db = previous;
  }
}

/** The settings every read-write devhq connection runs with. */
export function configureConnection(db: Database): void {
  db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
  db.exec("PRAGMA foreign_keys = ON");
  enableWal(db);
}

/**
 * Put the database in WAL mode, waiting for other connections' locks the
 * way busy_timeout would.
 *
 * On a database already in WAL mode (every file devhq has opened, v1's
 * included: WAL is stored in the file) this only reads. On one that isn't
 * yet (a brand-new file several devhqs open at once, or one another tool
 * made), it rewrites the header: SQLite reads it under a read lock, then asks
 * for the write lock, and a connection holding a read lock that asks while
 * another holds the write lock gets SQLITE_BUSY at once, without busy_timeout,
 * since waiting there could deadlock. Its statement then ends and drops the
 * read lock, so retrying lets the other connection finish; after that the
 * header already says WAL and the retry only reads.
 */
function enableWal(db: Database): void {
  const deadline = Date.now() + BUSY_TIMEOUT_MS;
  for (;;) {
    try {
      db.exec("PRAGMA journal_mode = WAL");
      return;
    } catch (err) {
      const busy = (err as { code?: unknown }).code === "SQLITE_BUSY";
      if (!busy || Date.now() >= deadline) throw err;
      Bun.sleepSync(5 + Math.random() * 20);
    }
  }
}

/**
 * Run `read` on a read-only connection to the database at `path`, leaving
 * the file and every file beside it exactly as they were, byte for byte.
 * For `db backup`, `db rehearse`, doctor and the v1 compat check, whose
 * files are often another program's, live: never change a byte of a
 * database devhq doesn't own.
 *
 * SQLite can't read a WAL database without writing beside it: every reader
 * updates its `-shm`, rebuilds it when no one else has it open, and creates
 * the `-wal` and `-shm` when they're missing. (Opened `immutable` it writes
 * nothing, but ignores the `-wal`, where the newest commits are.) So the
 * source is never opened by SQLite: its files are copied into a temp folder
 * and the copy is opened (copyUntouched). A file SQLite already has open in
 * this process, getDb's own ledger, is read through SQLite instead: closing
 * any descriptor on a file drops every lock the process holds on it
 * (POSIX), the locks getDb's connection relies on.
 */
export function readUntouched<T>(path: string, read: (db: Database) => T): T {
  const abs = resolve(path);
  if (_db !== null && isSameFile(_db.filename, abs)) {
    const db = new Database(abs, { readonly: true });
    db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
    return closing(db, read);
  }
  const dir = mkdtempSync(join(tmpdir(), "devhq-untouched-"));
  try {
    const copy = copyUntouched(abs, dir);
    // The copy's first connection recovers it, as SQLite would the source:
    // it replays the -wal, or rolls back a journal a writer died in the
    // middle of, which takes a connection that may write. The reader's can't.
    closing(new Database(copy), (db) => db.query("PRAGMA user_version").get());
    return closing(new Database(copy, { readonly: true }), read);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * The files that hold a database's data, by their suffix: the file itself,
 * the `-wal` of commits not yet checkpointed into it, and the journal of a
 * writer that died mid-transaction. Not the `-shm`: an index of the `-wal`,
 * which the copy's first connection rebuilds from the `-wal` itself.
 */
const DATA_FILES = ["", "-wal", "-journal"];

/** Tries at copying a database that keeps changing, before giving up. */
const COPY_ATTEMPTS = 5;

/**
 * Copy the database at `abs` into `dir` by reading its files, and return
 * the copy's path. Reading a file changes nothing in it, but a running devhq
 * writing it meanwhile could leave a copy that is no moment of it: the file
 * from before a checkpoint and the `-wal` from after. So every file is read
 * twice: when the same files held the same bytes both times, the copy is the
 * database as it was between the two reads. Otherwise it tries again.
 * `readFile` is how it reads a file, which a test makes write between reads.
 */
export function copyUntouched(abs: string, dir: string, readFile: (path: string) => Buffer = readFileSync): string {
  const copy = join(dir, basename(abs));
  const presentNow = () => DATA_FILES.filter((suffix) => existsSync(abs + suffix));
  for (let attempt = 1; attempt <= COPY_ATTEMPTS; attempt++) {
    const present = presentNow();
    if (!present.includes("")) throw new DevhqError(`No database at ${abs}.`, "DB_NOT_FOUND");
    for (const suffix of DATA_FILES) rmSync(copy + suffix, { force: true });
    try {
      const bytes = present.map((suffix) => readFile(abs + suffix));
      present.forEach((suffix, i) => writeFileSync(copy + suffix, bytes[i]!));
      const unchanged =
        presentNow().join() === present.join() && present.every((suffix, i) => readFile(abs + suffix).equals(bytes[i]!));
      if (unchanged) return copy;
    } catch (err) {
      // A -wal or journal that its writer removed between the listing and the read.
      if ((err as { code?: unknown }).code !== "ENOENT") throw err;
    }
    Bun.sleepSync(20 * attempt);
  }
  throw new DevhqError(`${abs} changed each of the ${COPY_ATTEMPTS} times devhq copied it to read it.`, "DB_BUSY", {
    hint: "Something is writing it without a pause. Try again in a moment.",
  });
}

/** Whether two paths name the same file (through a link or another spelling too). */
function isSameFile(a: string, b: string): boolean {
  const [x, y] = [statSync(a, { throwIfNoEntry: false }), statSync(b, { throwIfNoEntry: false })];
  return x !== undefined && y !== undefined && x.dev === y.dev && x.ino === y.ino;
}

/** Run `fn` with `db`, then close it, whatever `fn` did. */
export function closing<T>(db: Database, fn: (db: Database) => T): T {
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

// ── Migrations ──────────────────────────────────────────────────────────────

export interface Migration {
  version: number;
  file: string;
  sql: string;
}

/** The migration files shipped in `dir`, by name alone, in version order. */
function migrationFilesIn(dir: string): { version: number; file: string }[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith(".sql"))
    .sort()
    .flatMap((file) => {
      const match = file.match(/^(\d+)_/);
      return match ? [{ version: parseInt(match[1], 10), file }] : [];
    });
}

/** The migration files shipped with this code, by name alone, in version order. */
function migrationFiles(): { version: number; file: string }[] {
  return migrationFilesIn(MIGRATIONS_DIR);
}

/**
 * Pending migration filenames for an existing database at `databasePath`
 * relative to the `.sql` files in `migrationsDir`, read without touching the
 * database, its `-wal`, or its `-shm`. Returns `[]` when the database does not
 * exist yet or has no migrations applied (brand-new file).
 */
export function pendingMigrationsForDir(databasePath: string, migrationsDir: string): string[] {
  if (!existsSync(databasePath)) return [];
  const shipped = migrationFilesIn(migrationsDir);
  if (shipped.length === 0) return [];
  const applied = readUntouched(databasePath, (db) => appliedVersionsOf(db));
  if (applied.length === 0) return [];
  const seen = new Set(applied);
  return shipped.filter((m) => !seen.has(m.version)).map((m) => m.file);
}

/** Every migration shipped with this code, in version order. */
export function loadMigrations(): Migration[] {
  return migrationFiles().map((m) => ({ ...m, sql: readFileSync(join(MIGRATIONS_DIR, m.file), "utf8") }));
}

/** What the pages' old-database banner and `devhq serve`'s refusal both say (ui-spec 1.4, 9.5). */
export const LEDGER_BEHIND = {
  said: "This database is from an older devhq. The service won't start until you upgrade it.",
  fix: "devhq db migrate",
} as const;

/**
 * Whether the ledger is older than the code: it lacks a migration this
 * code ships. An open connection stays open across an update, so a running
 * server sees the files a newer devhq brought, and says so before the next
 * start is refused (ui-spec 1.4, "Old database"). Reads file names only.
 */
export function ledgerBehind(): boolean {
  let applied: Set<number>;
  try {
    applied = new Set(appliedVersionsOf(getDb()));
  } catch (err) {
    if (err instanceof DevhqError && err.code === "DB_NEEDS_MIGRATION") return true;
    throw err;
  }
  return migrationFiles().some((m) => !applied.has(m.version));
}

/** Applied migration versions of `db`, oldest first. Empty when it has none. */
export function appliedVersionsOf(db: Database): number[] {
  const hasTable = db
    .query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = '_migrations'")
    .get();
  if (!hasTable) return [];
  return (db.query("SELECT version FROM _migrations ORDER BY version").all() as { version: number }[]).map(
    (r) => r.version,
  );
}

/**
 * Apply one migration inside a transaction, so a failure leaves the schema
 * unchanged. The transaction takes the write lock first and skips the
 * migration if another devhq applied it meanwhile. Says whether this call
 * applied it.
 */
export function applyMigration(db: Database, migration: Migration): boolean {
  return db.transaction(() => {
    if (db.query("SELECT 1 FROM _migrations WHERE version = ?").get(migration.version)) return false;
    db.exec(migration.sql);
    db.run("INSERT INTO _migrations (version, applied_at) VALUES (?, ?)", [migration.version, Date.now()]);
    return true;
  }).immediate();
}

/** Zero-padded the way migration files are numbered: 10 → "0010". */
export function formatVersion(version: number): string {
  return String(version).padStart(4, "0");
}

/** The shipped migrations a database with `applied` versions doesn't have yet, in order. */
export function pendingMigrations(applied: readonly number[]): Migration[] {
  const done = new Set(applied);
  return loadMigrations().filter((m) => !done.has(m.version));
}

function createMigrationsTable(db: Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS _migrations (
      version INTEGER PRIMARY KEY,
      applied_at INTEGER NOT NULL
    )
  `);
}

/** What applying the pending migrations did. */
export interface MigrationRun {
  /** Versions this call applied, in order. Another devhq may have applied some of the pending ones meanwhile. */
  applied: number[];
  /** The pre-migration backup this call took, or null (nothing to apply, nothing to lose, or another devhq's). */
  backup: string | null;
}

/**
 * Apply any pending migrations to `db`. Idempotent: versions already in
 * _migrations are skipped. For `devhq db migrate`, and for the copies that
 * `db rehearse` and doctor migrate, never for getDb (see there).
 *
 * Before changing a database that already holds data (it has applied
 * migrations), back it up into `<devhqDir>/backups/`. A fresh database has
 * nothing to lose and gets no backup. If the backup fails, nothing is applied.
 */
export function runMigrations(db: Database, devhqDir: string): MigrationRun {
  createMigrationsTable(db);

  const before = appliedVersionsOf(db);
  const pending = pendingMigrations(before);
  if (pending.length === 0) return { applied: [], backup: null };

  let backup: string | null = null;
  if (before.length > 0) {
    const first = formatVersion(pending[0].version);
    try {
      backup = backupDatabase(db, devhqDir, `pre-${first}`);
    } catch (err) {
      throw new DevhqError(
        `Could not back up the database before migrating it, so no migration was applied: ${errorMessage(err)}`,
        "BACKUP_FAILED",
        {
          why:
            "devhq backs up the database before every schema change and " +
            "refuses to migrate without a backup.",
          hint: `Fix the problem above (disk space, permissions on ${join(devhqDir, "backups")}) and run the command again.`,
        },
      );
    }
    if (appliedVersionsOf(db).includes(pending[0].version)) {
      // Another devhq applied it while we copied, so our copy may already
      // hold its changes and isn't a "pre" backup. That devhq kept its own,
      // taken before anything was applied.
      removeBackup(backup);
      backup = null;
    }
  }

  const applied = pending.filter((migration) => applyMigration(db, migration)).map((m) => m.version);
  return { applied, backup };
}

/** What `devhq db migrate` did to the database at `path`. */
export interface Migrated extends MigrationRun {
  path: string;
  /** Versions it had applied before, and after. */
  before: number[];
  after: number[];
}

/**
 * `devhq db migrate`: apply this devhq's pending migrations to the database
 * at `path`, backing it up first (runMigrations). The one way a database
 * that holds data changes schema. A missing file is refused, not created:
 * a brand-new database is made by the first command that needs one.
 */
export function migrateDatabase(path: string = _dbPath): Migrated {
  if (!existsSync(path)) throw new DevhqError(`No database at ${path}.`, "DB_NOT_FOUND");
  const db = new Database(path);
  try {
    configureConnection(db);
    const before = appliedVersionsOf(db);
    const run = runMigrations(db, dirname(path));
    return { path, before, after: appliedVersionsOf(db), ...run };
  } finally {
    db.close();
  }
}

/**
 * List applied migration versions. Useful for tests and debugging.
 */
export function appliedVersions(): number[] {
  return appliedVersionsOf(getDb());
}

// ── Backups ─────────────────────────────────────────────────────────────────

/** UTC timestamp for backup names: 2026-11-24T08:15:03Z → "20261124-081503". */
export function backupStamp(at: Date): string {
  const iso = at.toISOString(); // 2026-11-24T08:15:03.123Z
  return `${iso.slice(0, 10).replaceAll("-", "")}-${iso.slice(11, 19).replaceAll(":", "")}`;
}

/**
 * Snapshot `db` into `<devhqDir>/backups/devhq-<label>-<UTC stamp>.db` with
 * VACUUM INTO, and copy the devhq dir's config.yaml and Caddyfile beside it
 * (as `<same stem>.config.yaml`, `<same stem>.Caddyfile`) when they exist.
 * A name already taken (another backup in the same second) gets `-2`, `-3`….
 * Returns the database copy's path. Throws if any step fails, leaving no
 * partial backup behind.
 */
export function backupDatabase(db: Database, devhqDir: string, label: string, at = new Date()): string {
  const backupsDir = join(devhqDir, "backups");
  mkdirSync(backupsDir, { recursive: true });
  const target = claimBackupFile(backupsDir, `devhq-${label}-${backupStamp(at)}`);
  // VACUUM INTO writes into a fresh sibling temp file rather than directly over the
  // 0-byte placeholder: macOS's system SQLite refuses any existing file (even empty)
  // with "output file already exists", and renaming after fsync also keeps `target`
  // atomic if a crash lands mid-backup.
  const tmp = join(backupsDir, `.backup-${process.pid}-${randomBytes(6).toString("hex")}.tmp.db`);
  try {
    db.run("VACUUM INTO ?", [tmp]);
    // VACUUM INTO does not fsync its output, and a backup that a power cut
    // can leave half-written is not one.
    fsyncFile(tmp);
    renameSync(tmp, target);
    for (const name of BACKED_UP_FILES) {
      const source = join(devhqDir, name);
      if (existsSync(source)) copyFileSync(source, sidecarPath(target, name));
    }
  } catch (err) {
    rmSync(tmp, { force: true });
    removeBackup(target);
    throw err;
  }
  return target;
}

/**
 * Reserve `<stem>[-n].db` exclusively so two devhqs backing up in the same
 * second always pick distinct final names; `backupDatabase` atomically
 * renames its completed VACUUM INTO temp file over this placeholder.
 */
function claimBackupFile(backupsDir: string, stem: string): string {
  for (let n = 1; ; n++) {
    const path = join(backupsDir, `${n === 1 ? stem : `${stem}-${n}`}.db`);
    try {
      closeSync(openSync(path, "wx"));
      return path;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    }
  }
}

const sidecarPath = (backup: string, name: string) => `${backup.slice(0, -".db".length)}.${name}`;

/** Delete a backup this process made, with its copies of config.yaml and Caddyfile. */
function removeBackup(backup: string): void {
  for (const path of [backup, ...BACKED_UP_FILES.map((name) => sidecarPath(backup, name))]) {
    rmSync(path, { force: true });
  }
}

function fsyncFile(path: string): void {
  const fd = openSync(path, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
