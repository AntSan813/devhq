import { randomBytes } from "crypto";
import { loadProjectConfig } from "./config";
import { getDb } from "./db";
import { DEFAULT_LAYOUT, type Layout, type WorkspaceLocation } from "./layout";
import type { Run } from "./ledger/runs";

/**
 * First-class, typed workspace model — the canonical read layer over the
 * `workspaces` table. New code should depend on this module rather than the
 * legacy `Registry`/`RegisteredProject` nested-map shapes in `registry.ts`,
 * which now delegate their workspace reads here (DESIGN.md §8.1, strangler
 * migration). Writes still flow through `registry.ts` because they are coupled
 * to project upserts and telemetry events in a single transaction.
 */

export interface Workspace extends WorkspaceLocation {
  /** Random, unique, stable identity (other tables point at it). */
  uid: string;
  /** Absolute path to the workspace folder. Primary key. */
  dir: string;
  /** How the folder holds its repos; core/layout.ts places the files. */
  layout: Layout;
  /** Machine the workspace lives on; null = the home machine. */
  machine: string | null;
  /** Epoch ms when removed; null while it exists. */
  removed_at: number | null;
  project: string;
  branch: string;
  /** Index within the project (0, 1, 2, …). */
  index: number;
  /** ISO-8601 string (legacy format, preserved for compatibility). */
  created_at: string;
  /** Linked ticket id, or null. */
  ticket_id: number | null;
  /** DNS-safe slug for Caddy hostnames. */
  slug: string | null;
  /**
   * Port assignments: each of its own project's services by name, and each
   * service of a repo `workspace add-repo` brought in as `<project>/<service>`
   * (ports.addedRepoPortKey), so one allocation covers every repo and no two
   * workspaces share a port.
   */
  ports: Record<string, number> | null;
  /** The projects whose repos it holds, its own first (workspace_repos); layout.pathsOf places them. */
  projects: string[];
}

/** One repo checked out in a workspace: a workspace_repos row. */
export interface WorkspaceRepo {
  project: string;
  /** The project's main checkout, which the worktree's git metadata lives in. */
  repo_path: string;
  branch: string;
  /** null = the project's base_branch from its devhq.yaml. */
  base_branch: string | null;
  worktree_dir: string;
}

/** A workspace together with its project's repo root. */
export interface WorkspaceWithRepo extends Workspace {
  repo: string;
}

/** A fresh workspace uid: 16 hex chars, the same shape migration 0010 backfills. */
export function newWorkspaceUid(): string {
  return randomBytes(8).toString("hex");
}

// ── Row mapping ───────────────────────────────────────────────────────────────

interface WorkspaceRow {
  uid: string;
  dir: string;
  layout: Layout;
  machine: string | null;
  removed_at: number | null;
  project: string;
  branch: string;
  idx: number;
  created_at: string;
  ticket_id: number | null;
  slug: string | null;
  ports_json: string | null;
  projects_json: string;
}

/**
 * Every column a Workspace needs, from `workspaces w`, with its repos' projects
 * in the order pathsOf wants: its own first, then as they were added.
 */
const SELECT_COLS = `w.uid, w.dir, w.layout, w.machine, w.removed_at, w.project, w.branch, w.idx,
  w.created_at, w.ticket_id, w.slug, w.ports_json,
  (SELECT json_group_array(r.project ORDER BY r.project <> w.project, r.rowid)
     FROM workspace_repos r WHERE r.workspace_uid = w.uid) AS projects_json`;

/** Only workspaces that exist: a removed one keeps its row (removed_at) so history still resolves. */
const LIVE = "w.removed_at IS NULL";

function rowToWorkspace(r: WorkspaceRow): Workspace {
  let ports: Record<string, number> | null = null;
  if (r.ports_json) {
    try {
      ports = JSON.parse(r.ports_json) as Record<string, number>;
    } catch {
      ports = null;
    }
  }
  return {
    uid: r.uid,
    dir: r.dir,
    layout: r.layout,
    machine: r.machine,
    removed_at: r.removed_at,
    project: r.project,
    branch: r.branch,
    index: r.idx,
    created_at: r.created_at,
    ticket_id: r.ticket_id,
    slug: r.slug,
    ports,
    projects: JSON.parse(r.projects_json) as string[],
  };
}

// ── Reads ─────────────────────────────────────────────────────────────────────

export interface ListWorkspacesOptions {
  project?: string;
  branch?: string;
  /** Removed workspaces too (their rows stay, removed_at set). Default: only those that exist. */
  includeRemoved?: boolean;
}

export function listWorkspaces(opts: ListWorkspacesOptions = {}): Workspace[] {
  const db = getDb();
  const filters = [
    opts.includeRemoved ? null : LIVE,
    opts.project !== undefined ? "w.project = $project" : null,
    opts.branch !== undefined ? "w.branch = $branch" : null,
  ].filter((f) => f !== null);
  const where = filters.length > 0 ? ` WHERE ${filters.join(" AND ")}` : "";
  const params: Record<string, string> = {};
  if (opts.project !== undefined) params.$project = opts.project;
  if (opts.branch !== undefined) params.$branch = opts.branch;
  const rows = db
    .prepare(`SELECT ${SELECT_COLS} FROM workspaces w${where} ORDER BY w.project, w.idx`)
    .all(params) as WorkspaceRow[];
  return rows.map(rowToWorkspace);
}

/** The workspace with this uid, removed or not: what a run's workspace_uid names. */
export function getWorkspaceByUid(uid: string): Workspace | null {
  const row = getDb()
    .prepare(`SELECT ${SELECT_COLS} FROM workspaces w WHERE w.uid = $uid`)
    .get({ $uid: uid }) as WorkspaceRow | undefined;
  return row ? rowToWorkspace(row) : null;
}

/** A run's workspace as its workspace_uid names it, and whether it is still the one the run worked in. */
export interface RunWorkspace {
  /** The row its workspace_uid names, removed or made again since or not; null for a run in no workspace. */
  row: Workspace | null;
  /** That row while it is still the run's workspace: what its pictures, change and commits are read from. */
  ws: Workspace | null;
  /** Why it no longer is, as a clause; null while it is, or for a run in no workspace. */
  gone: string | null;
}

/**
 * The workspace a run worked in, while it is still that one: not removed,
 * and not made again in its folder since the run began. A folder made
 * again keeps its uid (registry.ts upsertWorkspace), whichever ticket it is
 * made for, so the row alone would lend an older run another's pictures,
 * commits and diff. A run adopted into another ticket's workspace is still
 * its own (verbs.ts adopt), so the ticket isn't what tells.
 */
export function runWorkspace(run: Pick<Run, "workspace_uid" | "started_at">): RunWorkspace {
  const row = run.workspace_uid === null ? null : getWorkspaceByUid(run.workspace_uid);
  if (run.workspace_uid === null) return { row: null, ws: null, gone: null };
  if (row === null) return { row, ws: null, gone: "devhq has no record of its workspace" };
  if (row.removed_at !== null) return { row, ws: null, gone: "its workspace was removed" };
  if (Date.parse(row.created_at) > run.started_at) return { row, ws: null, gone: "its workspace was removed, and another was made in its folder since" };
  return { row, ws: row, gone: null };
}

/** The workspace at `dir`, if one exists there (a removed one's row aside). */
export function getWorkspaceByDir(dir: string): Workspace | null {
  const db = getDb();
  const row = db
    .prepare(`SELECT ${SELECT_COLS} FROM workspaces w WHERE w.dir = $dir AND ${LIVE}`)
    .get({ $dir: dir }) as WorkspaceRow | undefined;
  return row ? rowToWorkspace(row) : null;
}

/**
 * A project's workspace on `branch`. Branch names are only unique within a
 * project, so there is no lookup by branch alone; see
 * registry.findWorkspaceByBranch for resolving what the user typed.
 */
export function getWorkspaceByBranch(project: string, branch: string): Workspace | null {
  const db = getDb();
  const row = db
    .prepare(`SELECT ${SELECT_COLS} FROM workspaces w WHERE w.project = $project AND w.branch = $branch AND ${LIVE}`)
    .get({ $project: project, $branch: branch }) as WorkspaceRow | undefined;
  return row ? rowToWorkspace(row) : null;
}

/**
 * The workspace linked to a ticket. There's no UNIQUE on ticket_id, so when
 * several workspaces link one ticket we return the most recent (highest idx).
 */
export function getWorkspaceByTicketId(ticketId: number): Workspace | null {
  const db = getDb();
  const row = db
    .prepare(
      `SELECT ${SELECT_COLS} FROM workspaces w
        WHERE w.ticket_id = $ticket_id AND ${LIVE} ORDER BY w.idx DESC LIMIT 1`,
    )
    .get({ $ticket_id: ticketId }) as WorkspaceRow | undefined;
  return row ? rowToWorkspace(row) : null;
}

/**
 * Where the workspace at `dir` keeps its files, for code that starts from a
 * folder rather than a row. A folder with no row (a project's main checkout,
 * where `svc start` also works) is laid out like a lone worktree.
 */
export function locateWorkspace(dir: string): WorkspaceLocation {
  return getWorkspaceByDir(dir) ?? { dir, layout: DEFAULT_LAYOUT };
}

/** Repo root for the project owning the workspace at `dir`, or null. */
export function getRepoRoot(dir: string): string | null {
  const db = getDb();
  const row = db
    .prepare(
      `SELECT p.repo
         FROM workspaces w JOIN projects p ON p.name = w.project
        WHERE w.dir = $dir AND ${LIVE}`,
    )
    .get({ $dir: dir }) as { repo: string } | undefined;
  return row?.repo ?? null;
}

/**
 * The workspace that holds the checkout at `dir` as one of its repos, when
 * `dir` is a folder workspace's worktree: so a command run inside one acts
 * on the workspace, not on the checkout as if it were one.
 */
export function workspaceHoldingCheckout(dir: string): Workspace | null {
  const row = getDb()
    .prepare(
      `SELECT ${SELECT_COLS} FROM workspaces w
        WHERE ${LIVE} AND w.layout = 'folder'
          AND EXISTS (SELECT 1 FROM workspace_repos r WHERE r.workspace_uid = w.uid AND r.worktree_dir = $dir)`,
    )
    .get({ $dir: dir }) as WorkspaceRow | undefined;
  return row ? rowToWorkspace(row) : null;
}

/** The repos a workspace holds, its own project's first, then as they were added. */
export function workspaceRepos(ws: Pick<Workspace, "uid" | "project">): WorkspaceRepo[] {
  return getDb()
    .prepare(
      `SELECT project, repo_path, branch, base_branch, worktree_dir FROM workspace_repos
        WHERE workspace_uid = $uid ORDER BY project <> $project, rowid`,
    )
    .all({ $uid: ws.uid, $project: ws.project }) as WorkspaceRepo[];
}

/** A repo's base branch: its own override, else its project's devhq.yaml, else main. */
export function baseBranchOf(repo: Pick<WorkspaceRepo, "base_branch" | "repo_path">): string {
  return repo.base_branch ?? loadProjectConfig(repo.repo_path)?.project.base_branch ?? "main";
}

/** Attach the project's repo root to a workspace. */
export function withRepo(ws: Workspace): WorkspaceWithRepo | null {
  const db = getDb();
  const row = db
    .prepare("SELECT repo FROM projects WHERE name = $name")
    .get({ $name: ws.project }) as { repo: string } | undefined;
  if (!row) return null;
  return { ...ws, repo: row.repo };
}
