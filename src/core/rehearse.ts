import { Database } from "bun:sqlite";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join, resolve } from "path";
import { appliedVersionsOf, closing, configureConnection, loadMigrations, readUntouched, runMigrations } from "./db";

/**
 * Rehearse an upgrade: apply this devhq's pending migrations to a copy of a
 * database and check that nothing was lost. The source is never written,
 * nor a file beside it (readUntouched); it is copied with VACUUM INTO, and
 * every write happens to the copy, in a temp folder.
 *
 * The "before" numbers are read from the copy, not the source: the copy is
 * one moment of it, while separate reads of a source that a live devhq is
 * writing could each see a different one.
 */

export interface TableCount {
  table: string;
  /** null for a table the migrations created. */
  before: number | null;
  /** null for a table the migrations dropped (or that a failed migration never made). */
  after: number | null;
}

export interface Check {
  name: string;
  ok: boolean;
  detail: string;
}

export interface RehearsalReport {
  ok: boolean;
  source: string;
  /** Latest applied migration before and after; null when there was none. */
  schemaBefore: number | null;
  schemaAfter: number | null;
  /** Migrations the rehearsal applied to the copy. */
  applied: number[];
  /** Row counts of every table the source had, then of every table the migrations added. */
  tables: TableCount[];
  checks: Check[];
  /** The migrated copy, when it was kept; otherwise null (it's deleted). */
  copy: string | null;
}

export function rehearse(sourcePath: string, opts: { keep?: boolean } = {}): RehearsalReport {
  const source = resolve(sourcePath);
  const workDir = mkdtempSync(join(tmpdir(), "devhq-rehearse-"));
  const copyPath = join(workDir, "devhq.db");
  try {
    readUntouched(source, (src) => src.run("VACUUM INTO ?", [copyPath]));
    return closing(new Database(copyPath), (copy) => {
      const before = snapshot(copy);
      const migrationError = migrate(copy, workDir);
      const after = snapshot(copy);
      const applied = after.versions.filter((v) => !before.versions.includes(v));
      const checks = buildChecks(
        before,
        after,
        migrationError,
        identityFacts(copy, migrationError),
        applied.includes(RUNS_MIGRATION) ? runFacts(copy) : null,
        backupsIn(workDir),
      );
      const rowsIn = (s: Snapshot, table: string) => s.tables.find((t) => t.table === table)?.rows ?? null;
      return {
        ok: checks.every((c) => c.ok),
        source,
        schemaBefore: before.versions.at(-1) ?? null,
        schemaAfter: after.versions.at(-1) ?? null,
        applied,
        tables: [
          ...before.tables.map(({ table }) => table),
          ...after.tables.filter(({ table }) => rowsIn(before, table) === null).map(({ table }) => table),
        ].map((table) => ({ table, before: rowsIn(before, table), after: rowsIn(after, table) })),
        checks,
        copy: opts.keep ? copyPath : null,
      };
    });
  } finally {
    if (!opts.keep || !existsSync(copyPath)) rmSync(workDir, { recursive: true, force: true });
  }
}

/**
 * Migrate the copy exactly as devhq db migrate would (same pragmas, same runner, so the
 * backup-before-migrate step runs too, into the temp folder). Returns the
 * failure message, or null.
 */
function migrate(copy: Database, workDir: string): string | null {
  try {
    configureConnection(copy);
    runMigrations(copy, workDir);
    return null;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

// ── Reading a database ──────────────────────────────────────────────────────

interface Snapshot {
  versions: number[];
  tables: { table: string; rows: number }[];
  foreignKeyViolations: number;
  integrity: string;
}

function snapshot(db: Database): Snapshot {
  const names = (
    db
      .query(
        `SELECT name FROM sqlite_master
          WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name <> '_migrations'
          ORDER BY name`,
      )
      .all() as { name: string }[]
  ).map((r) => r.name);
  return {
    versions: appliedVersionsOf(db),
    tables: names.map((table) => ({
      table,
      rows: (db.query(`SELECT COUNT(*) AS n FROM "${table}"`).get() as { n: number }).n,
    })),
    foreignKeyViolations: db.query("PRAGMA foreign_key_check").all().length,
    integrity: (db.query("PRAGMA integrity_check").all() as { integrity_check: string }[])
      .map((r) => r.integrity_check)
      .join("; "),
  };
}

interface IdentityFacts {
  workspaces: number;
  withoutUid: string[];
  duplicateUids: number;
  notOneRepoRow: string[];
  repoRowMismatches: string[];
}

/** What migration 0010 promises about every workspace, read from the migrated copy. */
function identityFacts(db: Database, migrationError: string | null): IdentityFacts | null {
  if (migrationError !== null) return null;
  const dirs = (sql: string) => (db.query(sql).all() as { dir: string }[]).map((r) => r.dir);
  return {
    workspaces: (db.query("SELECT COUNT(*) AS n FROM workspaces").get() as { n: number }).n,
    withoutUid: dirs("SELECT dir FROM workspaces WHERE uid IS NULL OR uid = '' ORDER BY dir"),
    duplicateUids: (
      db.query("SELECT COUNT(*) - COUNT(DISTINCT uid) AS n FROM workspaces WHERE uid IS NOT NULL").get() as {
        n: number;
      }
    ).n,
    // Name the usual cause: a workspace whose project row is gone can't get
    // a repo row (there's no repo to point at).
    notOneRepoRow: dirs(
      `SELECT w.dir || CASE WHEN p.name IS NULL THEN ' (its project row is missing)' ELSE '' END AS dir
         FROM workspaces w LEFT JOIN projects p ON p.name = w.project
        WHERE (SELECT COUNT(*) FROM workspace_repos r WHERE r.workspace_uid = w.uid) <> 1
        ORDER BY w.dir`,
    ),
    // A lone worktree's repo row is the workspace itself.
    repoRowMismatches: dirs(
      `SELECT w.dir FROM workspaces w JOIN workspace_repos r ON r.workspace_uid = w.uid
        WHERE w.layout = 'worktree'
          AND (r.worktree_dir <> w.dir OR r.branch <> w.branch OR r.project <> w.project)
        ORDER BY w.dir`,
    ),
  };
}

/** Migration 0014, which copies every v1 agents row into runs. */
const RUNS_MIGRATION = 14;

interface RunFacts {
  agents: number;
  runs: number;
  /** Agents with no run of the same id carrying their ticket, folder, start and an end. */
  withoutRun: string[];
}

/** What migration 0014 promises about every agents row, read from the migrated copy. */
function runFacts(db: Database): RunFacts {
  const count = (sql: string) => (db.query(sql).get() as { n: number }).n;
  return {
    agents: count("SELECT COUNT(*) AS n FROM agents"),
    runs: count("SELECT COUNT(*) AS n FROM runs"),
    withoutRun: (
      db
        .query(
          `SELECT 'agent ' || a.id ||
                  CASE WHEN t.id IS NULL THEN ' (its ticket ' || a.ticket_id || ' is missing)' ELSE '' END AS label
             FROM agents a
             LEFT JOIN tickets t ON t.id = a.ticket_id
             LEFT JOIN runs r ON r.id = a.id
            WHERE r.id IS NULL
               OR r.ticket_id IS NOT a.ticket_id
               OR r.folder IS NOT a.workspace_dir
               OR r.started_at IS NOT a.started_at
               OR r.ended_at IS NULL
            ORDER BY a.id`,
        )
        .all() as { label: string }[]
    ).map((r) => r.label),
  };
}

function backupsIn(workDir: string): string[] {
  const dir = join(workDir, "backups");
  return existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith(".db")) : [];
}

// ── Judging ─────────────────────────────────────────────────────────────────

const sample = (items: string[]) =>
  items.slice(0, 5).join(", ") + (items.length > 5 ? `, and ${items.length - 5} more` : "");

function buildChecks(
  before: Snapshot,
  after: Snapshot,
  migrationError: string | null,
  identity: IdentityFacts | null,
  runs: RunFacts | null,
  backups: string[],
): Check[] {
  const latest = loadMigrations().at(-1)?.version ?? 0;
  const pending = before.versions.length > 0 && (before.versions.at(-1) ?? 0) < latest;
  const checks: Check[] = [
    {
      name: "source is a devhq database",
      ok: before.versions.length > 0,
      detail: before.versions.length > 0 ? `schema ${before.versions.at(-1)}` : "it has no applied migrations",
    },
    {
      name: "migrations apply",
      ok: migrationError === null && (after.versions.at(-1) ?? 0) >= latest,
      detail: migrationError ?? `schema ${after.versions.at(-1) ?? "none"}`,
    },
  ];
  if (pending) {
    checks.push({
      name: "backup taken before migrating",
      ok: backups.length === 1,
      detail: backups.length === 1 ? backups[0] : `${backups.length} backups found`,
    });
  }

  const changed = before.tables.filter(
    ({ table, rows }) => after.tables.find((t) => t.table === table)?.rows !== rows,
  );
  checks.push({
    name: "row counts unchanged",
    ok: changed.length === 0,
    detail: changed.length === 0 ? `${before.tables.length} tables` : `changed: ${sample(changed.map((t) => t.table))}`,
  });

  if (identity) {
    checks.push(
      {
        name: "every workspace has a uid",
        ok: identity.withoutUid.length === 0 && identity.duplicateUids === 0,
        detail:
          identity.withoutUid.length > 0
            ? `missing: ${sample(identity.withoutUid)}`
            : identity.duplicateUids > 0
              ? `${identity.duplicateUids} duplicate uids`
              : `${identity.workspaces} workspaces`,
      },
      {
        name: "every workspace has exactly one repo row",
        ok: identity.notOneRepoRow.length === 0,
        detail: identity.notOneRepoRow.length === 0 ? `${identity.workspaces} workspaces` : `not one: ${sample(identity.notOneRepoRow)}`,
      },
      {
        name: "repo rows match their workspace",
        ok: identity.repoRowMismatches.length === 0,
        detail: identity.repoRowMismatches.length === 0 ? "folder, branch and project agree" : `differ: ${sample(identity.repoRowMismatches)}`,
      },
    );
  }

  if (runs) {
    checks.push({
      name: "every agent became an ended run",
      ok: runs.withoutRun.length === 0 && runs.runs === runs.agents,
      detail:
        runs.withoutRun.length > 0
          ? `no run: ${sample(runs.withoutRun)}`
          : `${runs.agents} agents, ${runs.runs} runs`,
    });
  }

  checks.push(
    {
      name: "integrity check",
      ok: after.integrity === "ok",
      detail: after.integrity,
    },
    {
      name: "no new foreign key violations",
      ok: after.foreignKeyViolations <= before.foreignKeyViolations,
      detail: `${before.foreignKeyViolations} before, ${after.foreignKeyViolations} after`,
    },
  );
  return checks;
}
