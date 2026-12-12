import { type Database } from "bun:sqlite";
import { existsSync, readFileSync, renameSync } from "fs";
import { join } from "path";
import { getDb } from "./db";
import { recordEvent } from "./telemetry";
import {
  listWorkspaces,
  getWorkspaceByBranch,
  getRepoRoot as wsGetRepoRoot,
  newWorkspaceUid,
  type Workspace,
} from "./workspaces";
import { DEFAULT_LAYOUT, pathsOf, type Layout } from "./layout";
import { devhqDir, homeDir } from "./paths";
import { DevhqError } from "../ui";

// ── Types ────────────────────────────────────────────────────────────────────

export interface RegisteredWorkspace {
  /** Stable identity; see core/workspaces.ts. */
  uid: string;
  dir: string;
  /** Where the workspace keeps its repos; pass the record to layout.pathsOf. */
  layout: Layout;
  branch: string;
  index: number;
  created_at: string;
  /** Optional foreign key to tickets.id. Set when the workspace was created
   *  with --ticket or --new-ticket. */
  ticket_id?: number;
  /** DNS-safe identifier derived from branch (lowercase, slashes → dashes,
   *  invalid chars stripped). Used in Caddy hostnames:
   *    <service-hostname>.<workspace-slug>.dev.localhost */
  slug?: string;
  /** Per-service port assignments (service name → port). Allocated on
   *  workspace create so multiple workspaces of the same project can run
   *  concurrently behind Caddy. */
  ports?: Record<string, number>;
  /** The projects whose repos it holds, its own first; see core/workspaces.ts. */
  projects: string[];
}

/**
 * What a caller supplies to register a workspace. devhq assigns the uid, and
 * a new workspace holds its own project's repo alone.
 */
export type WorkspaceRegistration = Omit<RegisteredWorkspace, "uid" | "layout" | "projects"> & {
  /** Default: DEFAULT_LAYOUT. */
  layout?: Layout;
};

export interface RegisteredProject {
  repo: string;
  workspaces: Record<string, RegisteredWorkspace>;
}

export interface Registry {
  projects: Record<string, RegisteredProject>;
}

// ── Paths ────────────────────────────────────────────────────────────────────

const REGISTRY_DIR = devhqDir();
/** Legacy JSON registry path, imported into SQLite by maybeImportLegacyJsonRegistry() on first startup. */
const LEGACY_JSON_REGISTRY = join(REGISTRY_DIR, "projects.json");
const LEGACY_JSON_REGISTRY_MIGRATED = LEGACY_JSON_REGISTRY + ".migrated";

export const DEFAULT_REGISTRY_FILE = LEGACY_JSON_REGISTRY;

// ── Auto-import the legacy JSON registry into SQLite ─────────────────────────

let _importChecked = false;

/**
 * On first registry access, if the legacy JSON registry exists and SQLite has
 * no projects yet, import the JSON contents into the workspaces tables and
 * rename the JSON file with a .migrated suffix. Idempotent — re-running has
 * no effect once the JSON has been processed.
 *
 * Skipped during tests (which use temp DB paths) because there's no shared
 * legacy file in temp dirs.
 */
function maybeImportLegacyJsonRegistry(): void {
  if (_importChecked) return;
  _importChecked = true;
  importJsonRegistryFile(LEGACY_JSON_REGISTRY, LEGACY_JSON_REGISTRY_MIGRATED);
}

/**
 * Pure import: read a JSON registry from `jsonPath` and copy its contents
 * into the projects + workspaces tables. No-op if jsonPath doesn't exist or
 * if the projects table already has rows. Renames jsonPath → migratedPath
 * after a successful import.
 *
 * Exported so tests can drive the import codepath against temp files
 * without touching the user's real ~/.devhq/projects.json.
 */
export function importJsonRegistryFile(jsonPath: string, migratedPath: string): boolean {
  if (!existsSync(jsonPath)) return false;

  const db = getDb();
  const projectCount =
    (db.prepare("SELECT COUNT(*) AS n FROM projects").get() as { n: number }).n;
  if (projectCount > 0) return false;

  let parsed: Registry;
  try {
    parsed = JSON.parse(readFileSync(jsonPath, "utf8")) as Registry;
  } catch {
    // Unparseable — leave it for the user to deal with manually
    return false;
  }

  const ticketExists = db.prepare("SELECT 1 FROM tickets WHERE id = $id");

  const importTx = db.transaction(() => {
    for (const [name, project] of Object.entries(parsed.projects)) {
      db.prepare("INSERT OR REPLACE INTO projects (name, repo) VALUES ($name, $repo)").run({
        $name: name,
        $repo: project.repo,
      });
      for (const ws of Object.values(project.workspaces)) {
        // If a JSON entry references a ticket id that no longer exists in
        // this SQLite db, drop the link rather than failing the FK insert.
        // Workspaces survive ticket deletion in the live schema (ON DELETE
        // SET NULL); the import path mirrors that.
        const linkedTicketId =
          ws.ticket_id && ticketExists.get({ $id: ws.ticket_id }) ? ws.ticket_id : undefined;

        // The legacy registry's slug and ports were never imported; Caddy
        // and port allocation treat their absence as "none assigned".
        upsertWorkspace(db, name, project.repo, {
          dir: ws.dir,
          branch: ws.branch,
          index: ws.index,
          created_at: ws.created_at,
          ticket_id: linkedTicketId,
        });
      }
    }
  });
  importTx();

  renameSync(jsonPath, migratedPath);
  return true;
}

/** Reset the import-once gate. Tests that exercise the import codepath toggle
 *  this. Production code never calls it. */
export function resetImportChecked(): void {
  _importChecked = false;
}

// ── Test seam ───────────────────────────────────────────────────────────────

// Kept as no-ops for source-compat with phase-1 callers; the SQLite refactor
// uses setDbPath/resetDbPath from core/db.ts to isolate tests instead.
export function setRegistryPath(_dir: string, _file: string): void {
  // no-op since the SQLite refactor; here only so older test files that
  // import the symbol don't break during transitional commits.
}
export function resetRegistryPath(): void {
  // no-op (see setRegistryPath)
}

// ── Read / lookup ────────────────────────────────────────────────────────────

export function loadRegistry(opts: { includeArchived?: boolean } = {}): Registry {
  maybeImportLegacyJsonRegistry();
  const db = getDb();
  const projects = db
    .prepare(
      opts.includeArchived
        ? "SELECT name, repo FROM projects ORDER BY name"
        : "SELECT name, repo FROM projects WHERE archived_at IS NULL ORDER BY name",
    )
    .all() as { name: string; repo: string }[];

  const registry: Registry = { projects: {} };
  for (const p of projects) {
    registry.projects[p.name] = { repo: p.repo, workspaces: {} };
  }

  for (const w of listWorkspaces()) {
    if (!registry.projects[w.project]) continue; // orphan, shouldn't happen with FK
    registry.projects[w.project].workspaces[w.branch] = toRegistered(w);
  }

  return registry;
}

/**
 * Adapt the canonical typed Workspace (core/workspaces.ts) to the legacy
 * RegisteredWorkspace map shape. The legacy shape uses `undefined` for absent
 * optionals where the typed model uses `null`.
 */
function toRegistered(w: Workspace): RegisteredWorkspace {
  return {
    uid: w.uid,
    dir: w.dir,
    layout: w.layout,
    branch: w.branch,
    index: w.index,
    created_at: w.created_at,
    ticket_id: w.ticket_id ?? undefined,
    slug: w.slug ?? undefined,
    ports: w.ports ?? undefined,
    projects: w.projects,
  };
}

// ── Registration ────────────────────────────────────────────────────────────

export function registerProject(projectName: string, repoPath: string): void {
  maybeImportLegacyJsonRegistry();
  const db = getDb();
  db.transaction(() => upsertProject(db, projectName, repoPath, Date.now()))();
}

/** What registering a workspace wrote besides the rows, so a create that is undone takes it out again. */
export interface Registration {
  uid: string;
  /** Its `workspace_created` event. */
  eventId: number;
  /** The project's `project_added` or `project_unarchived` event, when registering added or unarchived it. */
  projectEventId: number | null;
}

/**
 * Register a workspace, and its project (added, unarchived, or its repo
 * moved), in one transaction (nested in the caller's when there is one).
 * Returns its uid and the events it recorded; restoreRegistration undoes it.
 */
export function registerWorkspace(
  projectName: string,
  repoPath: string,
  workspace: WorkspaceRegistration,
): Registration {
  maybeImportLegacyJsonRegistry();
  const db = getDb();
  const now = Date.now();
  const tx = db.transaction(() => {
    const projectEventId = upsertProject(db, projectName, repoPath, now);
    const uid = upsertWorkspace(db, projectName, repoPath, workspace);
    return { uid, eventId: recordEvent("workspace_created", projectName, workspace.dir, now), projectEventId };
  });
  return tx();
}

/**
 * The id of the event that made each folder's workspace (its newest
 * `workspace_created`, which registering writes in the same transaction),
 * by folder. One made again in a removed one's folder keeps its uid, and
 * is another: its event is newer than anything written of the one before,
 * whatever the clocks said.
 */
export function madeEvents(): Map<string, number> {
  const rows = getDb().query("SELECT ref, MAX(id) AS id FROM events WHERE kind = 'workspace_created' AND ref IS NOT NULL GROUP BY ref").all() as { ref: string; id: number }[];
  return new Map(rows.map((r) => [r.ref, r.id]));
}

/**
 * Upsert a project row inside the caller's transaction, with its lifecycle
 * event. Returns that event's id, or null when it recorded none.
 */
function upsertProject(db: Database, projectName: string, repoPath: string, now: number): number | null {
  // Pre-check rather than relying on result.changes / lastInsertRowid —
  // bun:sqlite returns 1/non-zero on the ON CONFLICT UPDATE branch too,
  // which would cause spurious project_added events on repo updates.
  // Capture archived_at so re-adding an archived project emits the
  // unarchive event (and the upsert below clears the flag).
  const existing = db
    .prepare("SELECT archived_at FROM projects WHERE name = $name")
    .get({ $name: projectName }) as { archived_at: number | null } | undefined;
  db.prepare(
    `INSERT INTO projects (name, repo, created_at) VALUES ($name, $repo, $created_at)
     ON CONFLICT(name) DO UPDATE SET repo = excluded.repo, archived_at = NULL`,
  ).run({ $name: projectName, $repo: repoPath, $created_at: now });
  if (!existing) return recordEvent("project_added", projectName, null, now);
  if (existing.archived_at !== null) return recordEvent("project_unarchived", projectName, null, now);
  return null;
}

/**
 * Upsert a workspace row and its identity inside the caller's transaction:
 * a new uid (a row being re-registered keeps its own) and one
 * workspace_repos row per checkout the layout puts in it. Returns the uid.
 *
 * A workspace made again in a removed one's folder takes over its row, uid
 * and all: `dir` is the table's key, and the folder is what the agent's
 * transcripts, memory mapping and Caddy name key off, so it is the same
 * place. The runs it had stay linked to it.
 */
function upsertWorkspace(
  db: Database,
  projectName: string,
  repoPath: string,
  workspace: WorkspaceRegistration,
): string {
  const layout = workspace.layout ?? DEFAULT_LAYOUT;
  db.prepare(
    `INSERT INTO workspaces (uid, dir, layout, project, branch, idx, created_at, ticket_id, slug, ports_json)
       VALUES ($uid, $dir, $layout, $project, $branch, $idx, $created_at, $ticket_id, $slug, $ports_json)
     ON CONFLICT(dir) DO UPDATE SET
       uid = COALESCE(workspaces.uid, excluded.uid),
       removed_at = NULL,
       layout = excluded.layout,
       project = excluded.project,
       branch = excluded.branch,
       idx = excluded.idx,
       created_at = excluded.created_at,
       ticket_id = excluded.ticket_id,
       slug = excluded.slug,
       ports_json = excluded.ports_json`,
  ).run({
    $uid: newWorkspaceUid(),
    $dir: workspace.dir,
    $layout: layout,
    $project: projectName,
    $branch: workspace.branch,
    $idx: workspace.index,
    $created_at: workspace.created_at,
    $ticket_id: workspace.ticket_id ?? null,
    $slug: workspace.slug ?? null,
    $ports_json: workspace.ports ? JSON.stringify(workspace.ports) : null,
  });

  const { uid } = db
    .prepare("SELECT uid FROM workspaces WHERE dir = $dir")
    .get({ $dir: workspace.dir }) as { uid: string };
  db.prepare("DELETE FROM workspace_repos WHERE workspace_uid = $uid").run({ $uid: uid });
  const insertRepo = db.prepare(
    `INSERT INTO workspace_repos (workspace_uid, project, repo_path, branch, base_branch, worktree_dir)
     VALUES ($uid, $project, $repo_path, $branch, NULL, $worktree_dir)`,
  );
  for (const worktreeDir of pathsOf({ dir: workspace.dir, layout, projects: [projectName] }).repos) {
    insertRepo.run({
      $uid: uid,
      $project: projectName,
      $repo_path: repoPath,
      $branch: workspace.branch,
      $worktree_dir: worktreeDir,
    });
  }
  return uid;
}

/**
 * Soft-delete a project. The row stays in the projects table with
 * archived_at = now(); workspaces and tickets are untouched (no FK cascade
 * fires) so a later unarchiveProject restores everything.
 *
 * loadRegistry filters archived projects by default, so callers see the same
 * "project is gone" shape they did under the old hard-delete semantics —
 * except the data is recoverable.
 */
export function archiveProject(projectName: string): void {
  maybeImportLegacyJsonRegistry();
  const db = getDb();
  const tx = db.transaction(() => {
    const result = db
      .prepare(
        "UPDATE projects SET archived_at = $at WHERE name = $name AND archived_at IS NULL",
      )
      .run({ $at: Date.now(), $name: projectName });
    if (result.changes > 0) {
      recordEvent("project_archived", projectName, null, Date.now());
    }
  });
  tx();
}

export function unarchiveProject(projectName: string): void {
  maybeImportLegacyJsonRegistry();
  const db = getDb();
  const tx = db.transaction(() => {
    const result = db
      .prepare(
        "UPDATE projects SET archived_at = NULL WHERE name = $name AND archived_at IS NOT NULL",
      )
      .run({ $name: projectName });
    if (result.changes > 0) {
      recordEvent("project_unarchived", projectName, null, Date.now());
    }
  });
  tx();
}

/**
 * Mark a workspace removed: its row stays with removed_at set (a tombstone),
 * so its runs and history still resolve, and every lookup of what exists
 * leaves it out. Returns false when no workspace of that project and branch
 * exists.
 */
export function markWorkspaceRemoved(projectName: string, branch: string, at = Date.now()): boolean {
  maybeImportLegacyJsonRegistry();
  const db = getDb();
  const tx = db.transaction(() => {
    const row = db
      .prepare("SELECT dir FROM workspaces WHERE project = $project AND branch = $branch AND removed_at IS NULL")
      .get({ $project: projectName, $branch: branch }) as { dir: string } | undefined;
    if (!row) return false;
    db.prepare("UPDATE workspaces SET removed_at = $at WHERE dir = $dir").run({ $at: at, $dir: row.dir });
    recordEvent("workspace_cleaned", projectName, row.dir, at);
    // The project stays even when its last workspace goes: removing one is
    // archiveProject's, and doing it here once orphaned its tickets.
    return true;
  });
  return tx();
}

// ── Undoing a registration ──────────────────────────────────────────────────

type Row = Record<string, string | number | null>;

/**
 * What a registration may change, as it stood before: the project's row,
 * and the workspace's row at its folder (a removed one included) with its
 * repo rows. Null for a row that wasn't there.
 */
export interface RegistrationSnapshot {
  project: string;
  projectRow: Row | null;
  dir: string;
  workspace: { row: Row; repos: Row[] } | null;
}

export function snapshotRegistration(project: string, dir: string): RegistrationSnapshot {
  const db = getDb();
  const projectRow = db.prepare("SELECT * FROM projects WHERE name = $name").get({ $name: project }) as Row | null;
  const row = db.prepare("SELECT * FROM workspaces WHERE dir = $dir").get({ $dir: dir }) as Row | null;
  const repos = row
    ? (db.prepare("SELECT * FROM workspace_repos WHERE workspace_uid = $uid ORDER BY rowid").all({ $uid: row.uid }) as Row[])
    : [];
  return { project, projectRow, dir, workspace: row ? { row, repos } : null };
}

/**
 * Undo `done`, the registration made after `before`, in one transaction.
 * Its events go. The workspace row is put back as it was: one that wasn't
 * there goes, its repo rows with it, and a removed workspace a create took
 * over is updated back in place, so the runs that point at its uid still
 * do. So is the project: its repo and archived state as they were, or, when
 * registering added it, gone with its project_added event, unless something
 * has come to use it meanwhile (another create's workspace), whose rows its
 * removal would take with it.
 */
export function restoreRegistration(before: RegistrationSnapshot, done: Registration | null): void {
  const db = getDb();
  const dropEvent = (id: number | null | undefined) => {
    if (id != null) db.prepare("DELETE FROM events WHERE id = $id").run({ $id: id });
  };
  db.transaction(() => {
    dropEvent(done?.eventId);
    if (before.workspace === null) {
      db.prepare("DELETE FROM workspaces WHERE dir = $dir").run({ $dir: before.dir });
    } else {
      putRowBack(db, "workspaces", "dir", before.workspace.row);
      db.prepare("DELETE FROM workspace_repos WHERE workspace_uid = $uid").run({ $uid: before.workspace.row.uid });
      for (const repo of before.workspace.repos) {
        const cols = Object.keys(repo);
        db.prepare(`INSERT INTO workspace_repos (${cols.join(", ")}) VALUES (${cols.map((c) => `$${c}`).join(", ")})`).run(
          bindRow(repo),
        );
      }
    }
    if (before.projectRow !== null) {
      putRowBack(db, "projects", "name", before.projectRow);
      dropEvent(done?.projectEventId);
      return;
    }
    const removed = db
      .prepare(
        `DELETE FROM projects WHERE name = $name
           AND NOT EXISTS (SELECT 1 FROM workspaces WHERE project = $name)
           AND NOT EXISTS (SELECT 1 FROM workspace_repos WHERE project = $name)
           AND NOT EXISTS (SELECT 1 FROM agents WHERE project = $name)
           AND NOT EXISTS (SELECT 1 FROM pull_requests WHERE project = $name)`,
      )
      .run({ $name: before.project });
    if (removed.changes > 0) dropEvent(done?.projectEventId);
  })();
}

/** Update the row of `table` whose `key` is `row[key]` back to `row`, every column. */
function putRowBack(db: Database, table: "workspaces" | "projects", key: string, row: Row): void {
  const cols = Object.keys(row).filter((c) => c !== key);
  db.prepare(`UPDATE ${table} SET ${cols.map((c) => `${c} = $${c}`).join(", ")} WHERE ${key} = $${key}`).run(bindRow(row));
}

const bindRow = (row: Row): Row => Object.fromEntries(Object.entries(row).map(([k, v]) => [`$${k}`, v]));

// ── Changing what a workspace holds ─────────────────────────────────────────

/**
 * Record a workspace's new layout and where each of its repos now is, in
 * one transaction, so the ledger never has the one without the other.
 * `worktreeDirs` maps each of its projects to its worktree folder.
 */
export function setWorkspaceLayout(uid: string, layout: Layout, worktreeDirs: Record<string, string>): void {
  const db = getDb();
  db.transaction(() => {
    db.prepare("UPDATE workspaces SET layout = $layout WHERE uid = $uid").run({ $layout: layout, $uid: uid });
    const move = db.prepare(
      "UPDATE workspace_repos SET worktree_dir = $dir WHERE workspace_uid = $uid AND project = $project",
    );
    for (const [project, dir] of Object.entries(worktreeDirs)) {
      move.run({ $dir: dir, $uid: uid, $project: project });
    }
  })();
}

/** A repo to add to a workspace (`workspace add-repo`). */
export interface NewWorkspaceRepo {
  project: string;
  repo_path: string;
  branch: string;
  worktree_dir: string;
}

/**
 * Add a repo row to a workspace and set its port allocation (the one that
 * now includes the repo's services), in one transaction.
 */
export function addWorkspaceRepo(uid: string, repo: NewWorkspaceRepo, ports: Record<string, number>): void {
  const db = getDb();
  db.transaction(() => {
    db.prepare(
      `INSERT INTO workspace_repos (workspace_uid, project, repo_path, branch, base_branch, worktree_dir)
       VALUES ($uid, $project, $repo_path, $branch, NULL, $worktree_dir)`,
    ).run({
      $uid: uid,
      $project: repo.project,
      $repo_path: repo.repo_path,
      $branch: repo.branch,
      $worktree_dir: repo.worktree_dir,
    });
    setPorts(db, uid, ports);
  })();
}

/** Undo addWorkspaceRepo: drop the repo's row and put the allocation back as it was. */
export function dropWorkspaceRepo(uid: string, project: string, portsBefore: Record<string, number> | null): void {
  const db = getDb();
  db.transaction(() => {
    db.prepare("DELETE FROM workspace_repos WHERE workspace_uid = $uid AND project = $project").run({
      $uid: uid,
      $project: project,
    });
    setPorts(db, uid, portsBefore);
  })();
}

function setPorts(db: Database, uid: string, ports: Record<string, number> | null): void {
  db.prepare("UPDATE workspaces SET ports_json = $ports WHERE uid = $uid").run({
    $ports: ports && Object.keys(ports).length > 0 ? JSON.stringify(ports) : null,
    $uid: uid,
  });
}

// ── Lookup ──────────────────────────────────────────────────────────────────

export interface FoundWorkspace {
  project: string;
  repo: string;
  workspace: RegisteredWorkspace;
}

/**
 * The workspace a user means by `branch`: the one in `project` when given,
 * else the only one on that branch in any project. When several projects
 * have the branch it throws WORKSPACE_AMBIGUOUS rather than pick one, so a
 * command never acts on another project's workspace.
 */
export function findWorkspaceByBranch(branch: string, project?: string): FoundWorkspace | null {
  maybeImportLegacyJsonRegistry();
  const candidates = project !== undefined
    ? [getWorkspaceByBranch(project, branch)].filter((w) => w !== null)
    : listWorkspaces({ branch });
  if (candidates.length > 1) throw ambiguousBranchError(branch, candidates.map((w) => w.project));
  return candidates.length === 1 ? toFoundWorkspace(candidates[0]) : null;
}

/** A found workspace with its project's repo, or null if the project row is gone. */
export function toFoundWorkspace(ws: Workspace): FoundWorkspace | null {
  const repo = projectRepo(ws.project);
  if (repo === null) return null;
  return { project: ws.project, repo, workspace: toRegistered(ws) };
}

/** The error for a branch that several projects have a workspace on. */
function ambiguousBranchError(branch: string, projects: string[]): DevhqError {
  const names = [...projects].sort();
  return new DevhqError(
    `Branch "${branch}" has a workspace in several projects: ${names.join(", ")}.`,
    "WORKSPACE_AMBIGUOUS",
    {
      why: "Branch names are only unique within a project.",
      hint: `Pass --project <name> to say which one (e.g. --project ${names[0]}).`,
    },
  );
}

export function findProject(name: string): RegisteredProject | null {
  maybeImportLegacyJsonRegistry();
  const repo = projectRepo(name);
  if (repo === null) return null;

  const out: RegisteredProject = { repo, workspaces: {} };
  for (const w of listWorkspaces({ project: name })) {
    out.workspaces[w.branch] = toRegistered(w);
  }
  return out;
}

/** Repo root for a project by name, or null if unknown. */
function projectRepo(name: string): string | null {
  const row = getDb()
    .prepare("SELECT repo FROM projects WHERE name = $name")
    .get({ $name: name }) as { repo: string } | undefined;
  return row?.repo ?? null;
}

/** His live projects with their checkouts, by name: the projects table alone, without their workspaces. */
export function liveProjects(): { name: string; repo: string }[] {
  maybeImportLegacyJsonRegistry();
  return getDb().prepare("SELECT name, repo FROM projects WHERE archived_at IS NULL ORDER BY name").all() as { name: string; repo: string }[];
}

/** His live projects' names, sorted. */
export function projectNames(): string[] {
  return liveProjects().map((p) => p.name);
}

export function listProjects(
  opts: { includeArchived?: boolean } = {},
): Record<string, RegisteredProject> {
  return loadRegistry(opts).projects;
}

export function getRepoRoot(wsDir: string): string | null {
  maybeImportLegacyJsonRegistry();
  return wsGetRepoRoot(wsDir);
}
