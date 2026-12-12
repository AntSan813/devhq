import { existsSync } from "fs";
import { dirname } from "path";
import { backupDatabase, dbPath, formatVersion, loadMigrations, migrateDatabase, readUntouched } from "../core/db";
import { rehearse, type RehearsalReport } from "../core/rehearse";
import { chromeThreadsDbPath, importChromeThreadsFromDb } from "../core/tasks";
import { DevhqError, bold, dim, icons, log, success } from "../ui";
import { parseArgs, type ParsedArgs } from "../core/args";

const USAGE = `Usage: devhq db <subcommand>

  No command migrates ~/.devhq/devhq.db by itself. When this devhq ships
  migrations the database doesn't have, every command but these and doctor
  refuses until you run the three steps: backup, rehearse, migrate.

  backup [--json]
      Back up the database now, without migrating it, into ~/.devhq/backups/
      (with config.yaml and Caddyfile). Prints the backup's path.

  rehearse [<file>] [--keep] [--json]
      Apply this devhq's pending migrations to a copy of <file> (default
      ~/.devhq/devhq.db) and check that nothing was lost: every table's row
      count, every workspace's identity, a run for every v1 agent,
      integrity and foreign keys. <file>
      is opened read-only and never changed. Exits non-zero if a check fails.
      --keep leaves the migrated copy and prints its path.

  migrate [--json]
      Apply the pending migrations to ~/.devhq/devhq.db itself, after backing
      it up into ~/.devhq/backups/devhq-pre-<first new migration>-<stamp>.db.
      If the backup fails, nothing is applied. Prints the backup, each
      migration it applied, and the schema before and after.

  import-chrome-threads [--from <path>] [--json]
      Copy every Chrome annotation thread and its messages from <path>
      (default ~/.devhq/chrome-threads.db) into ~/.devhq/devhq.db's tasks,
      keeping their ids, statuses and timestamps. <path> is read without
      being changed. Running it again copies only what isn't there yet.

  --json prints exactly one JSON line on stdout; human text goes to stderr.`;

export async function run(args: string[]): Promise<void> {
  const sub = args[0];
  if (!sub || sub === "-h" || sub === "--help") {
    log(USAGE);
    return;
  }
  const rest = args.slice(1);
  // Known before parsing, so even a usage error keeps --json's one-line promise.
  const json = rest.includes("--json");
  try {
    switch (sub) {
      case "backup":
        return backup(parseArgs(rest, { json: "boolean" }, USAGE, 0));
      case "rehearse":
        return runRehearse(parseArgs(rest, { json: "boolean", keep: "boolean" }, USAGE, 1));
      case "migrate":
        return migrate(parseArgs(rest, { json: "boolean" }, USAGE, 0));
      case "import-chrome-threads":
        return importChromeThreads(parseArgs(rest, { json: "boolean", from: "string" }, USAGE, 0));
      default:
        throw new DevhqError(`Unknown subcommand: ${sub}\n\n${USAGE}`, "USAGE");
    }
  } catch (err) {
    const e =
      err instanceof DevhqError
        ? err
        : new DevhqError(`devhq db ${sub} failed: ${err instanceof Error ? err.message : String(err)}`, "DB_ERROR");
    if (!json || e.code === REHEARSAL_FAILED) throw e;
    // The CLI prints an error's why and hint on stdout, and --json promises
    // stdout is one JSON line: print the error as that line and the
    // explanation on stderr.
    console.log(JSON.stringify({ ok: false, error: { code: e.code, message: e.message } }));
    for (const line of [e.detail?.why, e.detail?.hint]) if (line) console.error(line);
    throw new DevhqError(e.message, e.code);
  }
}

/** Thrown after a failed rehearsal's report is printed, to exit non-zero. */
const REHEARSAL_FAILED = "REHEARSAL_FAILED";

// ── backup ──────────────────────────────────────────────────────────────────

function backup({ flags }: ParsedArgs<{ json: "boolean" }>): void {
  const source = dbPath();
  const path = readUntouched(source, (db) => backupDatabase(db, dirname(source), "manual"));
  if (flags.json) {
    console.log(JSON.stringify({ ok: true, source, backup: path }));
    console.error(`Backed up ${source} to ${path}`);
  } else {
    success(`Backed up ${source} to ${bold(path)}`);
  }
}

// ── migrate ─────────────────────────────────────────────────────────────────

function migrate({ flags }: ParsedArgs<{ json: "boolean" }>): void {
  const r = migrateDatabase(dbPath());
  const schema = (versions: number[]) => (versions.length === 0 ? null : Math.max(...versions));
  const [from, to] = [schema(r.before), schema(r.after)];
  const shown = (v: number | null) => (v === null ? "none" : formatVersion(v));
  const files = new Map(loadMigrations().map((m) => [m.version, m.file]));
  const lines =
    r.applied.length === 0
      ? [`${r.path} is already at schema ${shown(to)}: nothing to apply.`]
      : [
          ...(r.backup ? [`Backed up ${r.path} to ${r.backup}`] : []),
          ...r.applied.map((v) => `  applied ${files.get(v) ?? formatVersion(v)}`),
          `${r.path}: schema ${shown(from)} → ${shown(to)}.`,
        ];
  if (flags.json) {
    console.log(JSON.stringify({ ok: true, path: r.path, from, to, applied: r.applied, backup: r.backup }));
    for (const line of lines) console.error(line);
    return;
  }
  for (const line of lines.slice(0, -1)) log(line);
  success(lines.at(-1)!);
}

// ── import-chrome-threads ───────────────────────────────────────────────────

function importChromeThreads({ flags }: ParsedArgs<{ json: "boolean"; from: "string" }>): void {
  // A file he named and that isn't there is a mistake; the default one missing just means nothing was ever annotated.
  if (flags.from !== undefined && !existsSync(flags.from)) {
    throw new DevhqError(`No chrome-threads database at ${flags.from}.`, "DB_NOT_FOUND");
  }
  const r = importChromeThreadsFromDb(flags.from ?? chromeThreadsDbPath());
  const line = r.found
    ? `Imported ${r.tasksImported} thread${r.tasksImported === 1 ? "" : "s"} as tasks and ${r.messagesImported} message${r.messagesImported === 1 ? "" : "s"} from ${r.source}` +
      (r.tasksSkipped + r.messagesSkipped > 0 ? ` (${r.tasksSkipped} threads and ${r.messagesSkipped} messages were already there).` : ".")
    : `No ${r.source}: nothing to import.`;
  if (flags.json) {
    console.log(JSON.stringify({ ok: true, ...r }));
    console.error(line);
    return;
  }
  if (r.found) success(line);
  else log(line);
}

// ── rehearse ────────────────────────────────────────────────────────────────

function runRehearse({ flags, positionals }: ParsedArgs<{ json: "boolean"; keep: "boolean" }>): void {
  const report = rehearse(positionals[0] ?? dbPath(), { keep: flags.keep === true });
  const human = formatReport(report).join("\n");
  if (flags.json) {
    console.log(JSON.stringify(report));
    console.error(human);
  } else {
    log(human);
  }
  const failed = report.checks.filter((c) => !c.ok).length;
  if (failed > 0) {
    // No why/hint: those print on stdout, which --json keeps to one line.
    throw new DevhqError(`Rehearsal failed: ${failed} check${failed === 1 ? "" : "s"} failed.`, REHEARSAL_FAILED);
  }
}

function formatReport(r: RehearsalReport): string[] {
  const schema = (v: number | null) => (v === null ? "none" : String(v));
  const lines = [
    `${bold("Rehearsal")} of ${r.source}`,
    `  schema ${schema(r.schemaBefore)} → ${schema(r.schemaAfter)}` +
      (r.applied.length > 0 ? dim(`  (applied ${r.applied.join(", ")})`) : dim("  (nothing to apply)")),
    "",
  ];

  const tableWidth = Math.max("table".length, ...r.tables.map((t) => t.table.length));
  const num = (n: number | null) => (n === null ? "—" : String(n)).padStart(7);
  lines.push(dim(`  ${"table".padEnd(tableWidth)}  ${"before".padStart(7)}  ${"after".padStart(7)}`));
  for (const t of r.tables) {
    // A table the migrations added has no "before" to keep.
    const mark = t.before === null || t.after === t.before ? " " : icons.cross;
    lines.push(`${mark} ${t.table.padEnd(tableWidth)}  ${num(t.before)}  ${num(t.after)}`);
  }
  lines.push("");

  const nameWidth = Math.max(...r.checks.map((c) => c.name.length));
  for (const c of r.checks) {
    lines.push(`${c.ok ? icons.check : icons.cross} ${c.name.padEnd(nameWidth)}  ${dim(c.detail)}`);
  }
  if (r.copy) lines.push("", `Migrated copy kept at ${bold(r.copy)}`);
  lines.push("");
  const failed = r.checks.filter((c) => !c.ok).length;
  lines.push(
    failed === 0
      ? `${icons.check} Every check passed: this devhq can migrate ${r.source} without losing data.`
      : `${icons.cross} ${failed} check${failed === 1 ? "" : "s"} failed. Don't upgrade this database until they pass.`,
  );
  return lines;
}
