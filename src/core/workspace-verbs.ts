/**
 * The workspace verbs (design §7): `workspace create`, `list`, `status`,
 * `cleanup`, `convert` and `add-repo` as the verb table runs them, on the
 * command line, over HTTP and from the pages (Tidy's cleanup). Each finds
 * what it is asked about, calls the module that owns the change
 * (workspace-create, -remove, -convert, -add-repo), and answers with plain
 * data; cli/workspace-text.ts writes it for a person.
 *
 * What a person watches while a change runs, its steps, goes to `say` as
 * it happens: the terminal, stderr under --json, nowhere over HTTP. A
 * question it would ask (an existing folder, --stale's "remove these?") is
 * asked only of a person at a terminal (`ask`); anywhere else it is refused,
 * saying what would answer it.
 */
import { existsSync, mkdirSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { generateProjectClaude } from "./claude";
import { findProjectRoot, loadProjectConfig, readConfig, type DevhqConfig } from "./config";
import {
  commitsAheadBehind,
  fetchOrigin,
  isBranchMerged,
  isGitRepo,
  lastCommitTimestamp,
  uncommittedCount,
} from "./git";
import { pathsOf, primaryCheckout } from "./layout";
import type { Actor } from "./ledger/events";
import { recordReadiness } from "./pr-sync";
import { readServiceProcess, serviceRunning } from "./process";
import { lookupProject, pickProject } from "./project-picker";
import { confirm, select } from "./prompt";
import { findWorkspaceByBranch, loadRegistry, type RegisteredWorkspace } from "./registry";
import type { Narrator } from "./services";
import { workspaceIsStale } from "./stale";
import { skippedAsMerged, syncOne, type SyncStatus } from "./sync-one";
import { findTemplate, type TemplateLocation } from "./templates";
import { getTicketBySlugOrThrow } from "./tickets";
import { loadPorts } from "./vars";
import { readMeta, workspaceDir } from "./workspace";
import { addRepo } from "./workspace-add-repo";
import { convertWorkspace } from "./workspace-convert";
import { createWorkspace } from "./workspace-create";
import type { SyncedFiles } from "./workspace-files";
import { removeWorkspace, shownLine, type Removed } from "./workspace-remove";
import { getWorkspaceByDir, type Workspace } from "./workspaces";
import { DevhqError, stepLines } from "../ui";

/** How a verb speaks while it works, and whether it may ask (a person at a terminal, not under --json). */
export interface WorkspaceVoice {
  say: Narrator;
  ask: boolean;
  /** The folder the command runs in; null over HTTP. */
  cwd: string | null;
}

/** Run an all-or-nothing change with a step line for each of its steps, said as they begin. */
async function stepping<T>(v: WorkspaceVoice, prefix: string, run: (onStep: (name: string) => void) => Promise<T>): Promise<T> {
  const lines = stepLines(prefix, v.say.step);
  try {
    const out = await run(lines.onStep);
    lines.done();
    return out;
  } catch (err) {
    lines.fail();
    throw err;
  }
}

/** The workspace on `branch` (in `project`, when several have one), as the ledger has it. */
function workspaceOn(branch: string, project: string | undefined): { ws: Workspace; repo: string } {
  const found = findWorkspaceByBranch(branch, project);
  const ws = found && getWorkspaceByDir(found.workspace.dir);
  if (!found || !ws) {
    throw new DevhqError(`No workspace found for branch "${branch}"${project ? ` in project ${project}` : ""}.`, "WORKSPACE_NOT_FOUND", {
      hint: "Run 'devhq workspace list' to see available workspaces.",
    });
  }
  return { ws, repo: found.repo };
}

/** A workspace as every workspace verb answers with it. */
export interface WorkspaceRef {
  project: string;
  branch: string;
  dir: string;
  layout: Workspace["layout"];
  slug: string | null;
  /** Its own project's checkout. */
  checkout: string;
}

const refOf = (ws: Workspace): WorkspaceRef => ({
  project: ws.project,
  branch: ws.branch,
  dir: ws.dir,
  layout: ws.layout,
  slug: ws.slug,
  checkout: primaryCheckout(ws),
});

// ── create ──────────────────────────────────────────────────────────────────

export interface CreateAsk {
  branch: string;
  project?: string;
  ticket?: string;
  newTicket?: string;
  template?: string;
  noTemplate?: boolean;
  /** Who asked: only he moves the ticket (workspace-create.ts). */
  actor: Actor;
}

export interface CreateResult {
  /** created; existing: he chose to use the one there; cancelled: he chose neither. */
  outcome: "created" | "existing" | "cancelled";
  workspace: WorkspaceRef | null;
  /** Where it is, made or found. */
  dir: string;
  ticket: { slug: string; title: string; made: boolean } | null;
  /** The ticket's status before create moved it to in_progress. */
  ticketWas: string | null;
  synced: SyncedFiles | null;
  template: { name: string; source: string; written: number; skipped: number } | null;
  ports: number[];
  services: string[];
  /** What he should know that didn't stop it. */
  notes: string[];
}

/** The repo a create branches off: --project, else the git repo it runs in, else the one he picks. */
async function createRepo(project: string | undefined, v: WorkspaceVoice): Promise<string> {
  if (project) return lookupProject(project, { requireRepoOnDisk: true }).repo;
  if (v.cwd !== null && (await isGitRepo(v.cwd))) return v.cwd;
  return (await pickProject({ verb: "create a workspace in", requireRepoOnDisk: true, isInteractive: v.ask })).repo;
}

export async function workspaceCreate(a: CreateAsk, v: WorkspaceVoice): Promise<CreateResult> {
  const { branch } = a;
  if (a.ticket && a.newTicket) throw new DevhqError('Use either --ticket <slug> or --new-ticket "<title>", not both', "USAGE");
  // Workspace names map to folders under workspaces_dir: a slash would nest the folder and break cd, cleanup and the registry.
  if (branch.includes("/")) {
    const suggestion = branch.split("/").filter(Boolean).join("-");
    throw new DevhqError(`Workspace names must not contain "/" (got "${branch}").`, "INVALID_BRANCH_NAME", {
      why: "Slashes nest the worktree directory on disk, which breaks `devhq workspace cd`, cleanup, and the registry's branch lookup.",
      hint: `Try: devhq workspace create ${suggestion}`,
    });
  }
  const cwd = await createRepo(a.project, v);
  if (!(await isGitRepo(cwd))) {
    throw new DevhqError(`devhq workspace create must run inside a git repository (got: ${cwd}).`, "NOT_A_REPO", {
      why: "Workspaces are git worktrees. devhq needs a repo with devhq.yaml to know what to branch off of.",
      hint: "Pass --project <name> to target a registered project, or cd into the repo that contains devhq.yaml and re-run 'devhq workspace create'.",
    });
  }
  const projectRoot = findProjectRoot(cwd);
  const { config } = readConfig(projectRoot);
  const notes: string[] = [];

  // A bad slug fails before anything is made; a --new-ticket is made by the create, so a failed one takes it away.
  let ticketId: number | undefined;
  if (a.ticket) {
    const t = getTicketBySlugOrThrow(a.ticket);
    if (t.project !== config.project.name) notes.push(`Ticket ${t.slug} belongs to project "${t.project}", but the workspace is in "${config.project.name}". Linked anyway.`);
    ticketId = t.id;
  }

  // A worktree locks its branch: one on the base branch would keep it from being checked out anywhere else.
  const base = config.project.base_branch;
  if (branch === base) {
    throw new DevhqError(`Cannot create a workspace on the base branch "${base}".`, "BASE_BRANCH_FORBIDDEN", {
      why: `Worktrees lock the branch they check out. A workspace on ${base} would prevent ${base} from being checked out anywhere else, including the main repo.`,
      hint: "Use a feature branch name (e.g. devhq workspace create feat-auth).",
    });
  }
  const dir = workspaceDir(config, branch);
  await refuseOverCap(config, branch, dir);

  if (existsSync(dir)) {
    const what = await existingFolder(dir, branch, v);
    if (what !== "replace") {
      return { outcome: what, workspace: null, dir, ticket: null, ticketWas: null, synced: null, template: null, ports: [], services: [], notes };
    }
  }

  // The project's own CLAUDE.md beside its workspaces, for what they share.
  mkdirSync(config.project.workspaces_dir, { recursive: true });
  const projectClaude = join(config.project.workspaces_dir, "CLAUDE.md");
  if (!existsSync(projectClaude)) writeFileSync(projectClaude, generateProjectClaude(config));

  // --template, else the project's default_template; --no-template, none.
  let template: TemplateLocation | null = null;
  const templateName = a.noTemplate ? undefined : (a.template ?? config.project.default_template);
  if (templateName) {
    template = findTemplate(templateName, projectRoot);
    if (!template) notes.push(`Template "${templateName}" not found, so none was applied. devhq template list lists them.`);
  }

  const created = await stepping(v, "", (onStep) =>
    createWorkspace({ projectRoot, config, branch, ticketId, newTicketTitle: a.newTicket, template, actor: a.actor }, { onStep }),
  );
  const { workspace, ticket, ticketWas, synced } = created;
  if (synced.missing.length > 0) notes.push(`sync_files names files the main checkout doesn't have: ${synced.missing.join(", ")}`);
  if (synced.refused.length > 0) notes.push(`Not copied, as a folder on their way is a symlink: ${synced.refused.join(", ")}`);
  if (created.caddy?.reloadAttempted && !created.caddy.reloadOk) notes.push(`Caddy reload failed (devhq daemon reload tries again): ${created.caddy.error ?? ""}`);
  const ref = refOf(workspace);
  return {
    outcome: "created",
    workspace: ref,
    dir,
    ticket: ticket && { slug: ticket.slug, title: ticket.title, made: a.newTicket !== undefined },
    ticketWas,
    synced,
    template: created.template && template && { name: template.name, source: template.source, written: created.template.written.length, skipped: created.template.skipped.length },
    ports: Object.values(loadPorts(dir, ref.checkout, config.services)).sort((x, y) => x - y),
    services: Object.keys(config.services),
    notes,
  };
}

/**
 * max_workspaces: new work waits for in-flight work to finish. Workspaces
 * already there (this branch's among them) are exempt, and merged ones
 * don't count, since they are done.
 */
async function refuseOverCap(config: DevhqConfig, branch: string, dir: string): Promise<void> {
  const reg = loadRegistry().projects[config.project.name];
  const all: RegisteredWorkspace[] = reg ? Object.values(reg.workspaces) : [];
  const inFlight = await Promise.all(all.map(async (ws) => existsSync(ws.dir) && !(await workspaceIsStale(ws, config.project.base_branch))));
  const active = all.filter((_, i) => inFlight[i]).map((w) => w.branch);
  const merged = all.length - active.length - all.filter((w) => !existsSync(w.dir)).length;
  const isNew = !all.some((w) => w.branch === branch) && !existsSync(dir);
  const cap = config.project.max_workspaces;
  if (!isNew || active.length < cap) return;
  const list = active.sort().map((b) => `    - ${b}`).join("\n");
  const mergedHint = merged > 0 ? `\n  +${merged} merged ${merged === 1 ? "workspace" : "workspaces"} not counted (still cleanable)` : "";
  throw new DevhqError(
    `WIP cap reached for ${config.project.name}: ${active.length}/${cap} workspaces active.\n\n  Open workspaces:\n${list}${mergedHint}`,
    "WIP_CAP_REACHED",
    {
      why: "max_workspaces forces 'finish before start' so reviewer throughput doesn't drown under parallel branches.",
      hint: "Finish/cleanup an in-flight branch (devhq workspace cleanup <branch>) or raise project.max_workspaces in devhq.yaml.",
    },
  );
}

/** A folder already where the workspace would go: asked about at a terminal, refused anywhere else. */
async function existingFolder(dir: string, branch: string, v: WorkspaceVoice): Promise<"existing" | "cancelled" | "replace"> {
  const meta = readMeta(dir);
  if (!v.ask) {
    throw new DevhqError(meta ? `A workspace on ${branch} is already at ${dir}.` : `${dir} already exists, and isn't a workspace.`, "WORKSPACE_EXISTS", {
      hint: meta ? `Use it (devhq workspace cd ${branch}), or remove it first (devhq workspace cleanup ${branch}).` : "Move it out of the way, or name another branch.",
    });
  }
  if (meta) {
    const choice = await select(`Workspace already exists for ${branch}`, [
      { label: "Use existing workspace", hint: `cd into ${dir}` },
      { label: "Recreate workspace", hint: "remove it (refused if that would lose work), then create it again" },
      { label: "Cancel" },
    ]);
    if (choice === 0) return "existing";
    if (choice !== 1) return "cancelled";
    // The same safe removal as cleanup, then a fresh create.
    const existing = getWorkspaceByDir(dir);
    if (existing) await stepping(v, "", (onStep) => removeWorkspace(existing, { onStep }));
    else removeFolder(dir, v);
    return "replace";
  }
  const choice = await select(`Directory already exists: ${dir}`, [{ label: "Remove and create workspace", hint: "delete the directory first" }, { label: "Cancel" }]);
  if (choice !== 0) return "cancelled";
  removeFolder(dir, v);
  return "replace";
}

function removeFolder(dir: string, v: WorkspaceVoice): void {
  const s = v.say.step("Removing the old folder");
  rmSync(dir, { recursive: true, force: true });
  s.done();
}

// ── list, status ────────────────────────────────────────────────────────────

/** The registered projects `project` names (all, with none), or a usage error for one there isn't. */
function projectsAsked(project: string | undefined) {
  if (project) lookupProject(project);
  const all = Object.entries(loadRegistry().projects);
  return project ? all.filter(([name]) => name === project) : all;
}

export interface ListedWorkspace {
  branch: string;
  dir: string;
  /** Its folder is there. */
  present: boolean;
  created_at: string;
  /** Each of its project's services and whether it runs; empty when the project's devhq.yaml can't be read. */
  services: { name: string; running: boolean }[];
  ports: number[];
  /** Uncommitted changes in its own checkout. */
  changes: number;
}

export interface ListResult {
  projects: { name: string; repo: string; workspaces: ListedWorkspace[] }[];
}

export async function workspaceList(a: { project?: string }): Promise<ListResult> {
  const projects = await Promise.all(
    projectsAsked(a.project).map(async ([name, project]) => {
      const config = loadProjectConfig(project.repo);
      const entries = Object.values(project.workspaces).sort((x, y) => x.index - y.index);
      const workspaces = await Promise.all(
        entries.map(async (ws): Promise<ListedWorkspace> => {
          const present = existsSync(ws.dir);
          const checkout = primaryCheckout(ws);
          const names = config && present ? Object.keys(config.services) : [];
          return {
            branch: ws.branch,
            dir: ws.dir,
            present,
            created_at: ws.created_at,
            services: names.map((n) => ({ name: n, running: serviceRunning(readServiceProcess(ws.dir, n), ws.dir, n) })),
            ports: config && present ? Object.values(loadPorts(ws.dir, checkout, config.services)).sort((x, y) => x - y) : [],
            changes: present ? await uncommittedCount(checkout) : 0,
          };
        }),
      );
      return { name, repo: project.repo, workspaces };
    }),
  );
  return { projects };
}

/**
 * Each workspace in exactly one state, by what needs him first: dirty
 * (uncommitted work), missing (its folder is gone), drift (base moved on),
 * merged (safe to clean up), stale (no commit in a week), active (a commit
 * today), idle.
 */
export type WorkspaceState = "merged" | "dirty" | "drift" | "active" | "stale" | "idle" | "missing";

export interface WorkspaceStatus {
  branch: string;
  dir: string;
  state: WorkspaceState;
  ahead: number;
  behind: number;
  changes: number;
  /** Its last commit, epoch ms; null when it has none or its folder is gone. */
  lastCommitAt: number | null;
  servicesUp: number;
  servicesTotal: number;
}

export interface StatusResult {
  projects: { project: string; baseBranch: string; workspaces: WorkspaceStatus[] }[];
}

const DAY_S = 86_400;

export async function workspaceStatus(a: { project?: string; noFetch?: boolean }, now = Date.now()): Promise<StatusResult> {
  const projects: StatusResult["projects"] = [];
  for (const [name, project] of projectsAsked(a.project)) {
    const config = loadProjectConfig(project.repo);
    if (!config) continue;
    const base = config.project.base_branch;
    // Once per project, so ahead, behind and merged are true of origin; a failed fetch still reports what is known.
    if (!a.noFetch && existsSync(project.repo)) await fetchOrigin(project.repo).catch(() => {});
    const names = Object.keys(config.services);
    const entries = Object.values(project.workspaces).sort((x, y) => x.index - y.index);
    const workspaces = await Promise.all(entries.map((ws) => classify(ws, base, names, now)));
    projects.push({ project: name, baseBranch: base, workspaces });
  }
  return { projects };
}

async function classify(ws: RegisteredWorkspace, base: string, services: string[], now: number): Promise<WorkspaceStatus> {
  const blank = { branch: ws.branch, dir: ws.dir, ahead: 0, behind: 0, changes: 0, lastCommitAt: null, servicesUp: 0, servicesTotal: services.length };
  if (!existsSync(ws.dir)) return { ...blank, state: "missing" };
  const checkout = primaryCheckout(ws);
  const [changes, aheadBehind, last, merged] = await Promise.all([
    uncommittedCount(checkout),
    commitsAheadBehind(checkout, base),
    lastCommitTimestamp(checkout),
    isBranchMerged(checkout, base),
  ]);
  const ahead = aheadBehind?.ahead ?? 0;
  const behind = aheadBehind?.behind ?? 0;
  const age = last ? Math.floor(now / 1000) - last : Number.POSITIVE_INFINITY;
  // Uncommitted work wins: a fresh workspace with a draft staged is "merged" to git, and real unsaved work to him.
  const state: WorkspaceState =
    changes > 0 ? "dirty" : merged && ahead === 0 ? "merged" : behind > 0 ? "drift" : age < DAY_S ? "active" : age > 7 * DAY_S ? "stale" : "idle";
  return {
    ...blank,
    state,
    ahead,
    behind,
    changes,
    lastCommitAt: last ? last * 1000 : null,
    servicesUp: services.filter((n) => serviceRunning(readServiceProcess(ws.dir, n), ws.dir, n)).length,
  };
}

// ── cleanup ─────────────────────────────────────────────────────────────────

export interface CleanupAsk {
  /** A workspace.ready's id: the workspace its merged line names, as Tidy's Remove it does, removed only while Tidy shows that line and it is merged by what is true then (workspace-remove.ts). */
  merged?: number;
  branch?: string;
  project?: string;
  stale?: boolean;
  yes?: boolean;
  dryRun?: boolean;
  force?: boolean;
  /** Only record one whose folder is gone; one whose folder is there is refused (workspace-remove.ts). */
  markRemoved?: boolean;
}

export interface RemovedWorkspace extends Removed {
  project: string;
  branch: string;
  dir: string;
}

export interface StaleCandidate {
  project: string;
  branch: string;
  dir: string;
  present: boolean;
  uncommitted: number;
}

export interface SyncedSibling {
  branch: string;
  status: SyncStatus;
  reason: string | null;
  dir: string;
}

export interface CleanupResult {
  stale: boolean;
  /** --stale: what the scan found. */
  candidates: StaleCandidate[];
  dryRun: boolean;
  /** --stale, at a terminal, when he said no. */
  declined: boolean;
  removed: RemovedWorkspace[];
  /** Each project's other workspaces, synced against its base after (null when its config couldn't be read). */
  cascade: { project: string; baseBranch: string; fetchFailed: boolean; siblings: SyncedSibling[] }[];
}

/** The refusals one workspace of a --stale sweep can get without stopping the rest. */
const KEPT = new Set(["WORKSPACE_HAS_WORK", "WORKSPACE_HAS_LIVE_RUN", "WORKSPACE_SERVICES_RUNNING", "WORKSPACE_BUSY"]);

const MERGED_ALONE = "--merged names its workspace by itself, and is never forced: give it nothing else.";

export async function workspaceCleanup(a: CleanupAsk, v: WorkspaceVoice, now = Date.now()): Promise<CleanupResult> {
  if (a.merged !== undefined) return cleanupMerged(a.merged, a, v, now);
  if (a.project) lookupProject(a.project);
  if (a.stale) {
    if (a.branch !== undefined) throw new DevhqError("--stale takes no branch.", "USAGE");
    if (a.markRemoved) throw new DevhqError("--mark-removed names one workspace: give its branch, not --stale.", "USAGE");
    return cleanupStale(a, v);
  }
  // A dry run that went ahead would delete it.
  if (a.dryRun) throw new DevhqError("--dry-run goes with --stale.", "USAGE");
  if (a.branch === undefined) throw new DevhqError("Name the workspace's branch, or --stale for the merged ones.", "USAGE");
  const { ws, repo } = workspaceOn(a.branch, a.project);
  const removed = await removeOne(ws, { force: a.force === true, markRemoved: a.markRemoved === true }, "", v);
  return { stale: false, candidates: [], dryRun: false, declined: false, removed: [removed], cascade: await cascadeSync([[ws.project, repo]], v) };
}

/**
 * Tidy's Remove it (W16): the workspace workspace.ready `event`'s merged
 * line names, while Tidy shows the line. Removing it asks again, under its
 * lock, that the line shows and the workspace is merged by what is true
 * then, GitHub asked (workspace-remove.ts), so a line that went stale, or a
 * workspace made again in its folder since, is never what goes. Refused as
 * not merged, its line is looked at again by the poller's own rule
 * (pr-sync.ts recordReadiness), so one with a commit since ends now and
 * Tidy stops offering it.
 */
async function cleanupMerged(event: number, a: CleanupAsk, v: WorkspaceVoice, now: number): Promise<CleanupResult> {
  if (a.branch !== undefined || a.project !== undefined || a.stale || a.dryRun || a.force || a.markRemoved || a.yes) throw new DevhqError(MERGED_ALONE, "USAGE");
  const line = shownLine(event, now);
  if ("refused" in line) throw line.refused;
  const { ws, repo } = workspaceOn(line.ws.branch, line.ws.project);
  const removed = await removeOne(ws, { force: false, merged: { event, now } }, "", v).catch(async (err: unknown) => {
    if (err instanceof DevhqError && err.code === "NOT_MERGED") await recordReadiness(ws, null, { actor: "you", now });
    throw err;
  });
  return { stale: false, candidates: [], dryRun: false, declined: false, removed: [removed], cascade: await cascadeSync([[ws.project, repo]], v) };
}

async function removeOne(ws: Workspace, o: { force: boolean; markRemoved?: boolean; merged?: { event: number; now: number } }, prefix: string, v: WorkspaceVoice): Promise<RemovedWorkspace> {
  const removed = await stepping(v, prefix, (onStep) => removeWorkspace(ws, { ...o, onStep }));
  return { ...removed, project: ws.project, branch: ws.branch, dir: ws.dir };
}

/**
 * --stale's scan: each workspace of `project` (every project's when none
 * is named) whose branch is merged into its base, after fetching its
 * origin; one whose folder is gone too. A branch with no commits and
 * uncommitted work is a fresh draft, which git calls merged: it isn't
 * stale.
 */
async function staleCandidates(project: string | undefined, say: Narrator): Promise<(StaleCandidate & { repo: string })[]> {
  const candidates: (StaleCandidate & { repo: string })[] = [];
  for (const [name, entry] of projectsAsked(project)) {
    const config = loadProjectConfig(entry.repo);
    if (!config) {
      say.warn(`${name}: its devhq.yaml can't be read, so its workspaces were skipped`);
      continue;
    }
    const base = config.project.base_branch;
    // Merge detection without fresh refs could miss a branch just merged upstream, so it fetches first.
    if (existsSync(entry.repo)) {
      const s = say.step(`Fetching origin for ${name}`);
      await fetchOrigin(entry.repo).then(
        () => s.done(),
        () => s.fail("fetch failed — results may be stale"),
      );
    }
    for (const ws of Object.values(entry.workspaces).sort((x, y) => x.index - y.index)) {
      const at = { project: name, repo: entry.repo, branch: ws.branch, dir: ws.dir };
      if (!existsSync(ws.dir)) {
        candidates.push({ ...at, present: false, uncommitted: 0 });
        continue;
      }
      const checkout = primaryCheckout(ws);
      if (!(await isBranchMerged(checkout, base))) continue;
      const ab = await commitsAheadBehind(checkout, base);
      const uncommitted = await uncommittedCount(checkout);
      if (ab !== null && ab.ahead === 0 && ab.behind === 0 && uncommitted > 0) continue;
      candidates.push({ ...at, present: true, uncommitted });
    }
  }
  return candidates;
}

async function cleanupStale(a: CleanupAsk, v: WorkspaceVoice): Promise<CleanupResult> {
  const candidates = await staleCandidates(a.project, v.say);
  const listed = candidates.map(({ repo: _, ...c }) => c);
  const result: CleanupResult = { stale: true, candidates: listed, dryRun: a.dryRun === true, declined: false, removed: [], cascade: [] };
  if (candidates.length === 0 || a.dryRun) return result;
  if (!a.yes) {
    if (!v.ask) {
      throw new DevhqError(`Removing ${candidates.length} merged workspace${candidates.length === 1 ? "" : "s"} needs --yes here.`, "CONFIRM_NEEDED", {
        hint: "devhq workspace cleanup --stale --dry-run lists them first.",
      });
    }
    v.say.info(`Merged into base: ${listed.map((c) => `${c.branch} [${c.project}]${c.present ? "" : " (folder missing)"}`).join(", ")}`);
    if (!(await confirm(`Remove ${candidates.length} workspace${candidates.length === 1 ? "" : "s"}?`, false))) return { ...result, declined: true };
  }
  const kept: string[] = [];
  for (const c of candidates) {
    const ws = getWorkspaceByDir(c.dir);
    if (!ws) continue; // Removed since the scan.
    try {
      result.removed.push(await removeOne(ws, { force: a.force === true }, `${c.branch}: `, v));
    } catch (err) {
      if (!(err instanceof DevhqError) || !KEPT.has(err.code)) throw err;
      v.say.warn(`${c.branch} kept: ${err.message}`);
      kept.push(c.branch);
    }
  }
  const affected = new Map(candidates.filter((c) => result.removed.some((r) => r.dir === c.dir)).map((c) => [c.project, c.repo]));
  result.cascade = await cascadeSync([...affected], v);
  if (kept.length > 0) {
    throw new DevhqError(`Kept ${kept.length} workspace${kept.length === 1 ? "" : "s"}: ${kept.join(", ")}.`, "WORKSPACES_KEPT", {
      hint: "Each one above says why. Deal with that, or pass --force to remove the ones with work anyway.",
    });
  }
  return result;
}

/**
 * After workspaces go, every other workspace of their projects is synced
 * against origin/<base>, taking what merged while the difference is small.
 * One with uncommitted work is skipped, never stashed, and so is one
 * finished (sync-one.ts skippedAsMerged).
 */
async function cascadeSync(projects: readonly (readonly [string, string])[], v: WorkspaceVoice): Promise<CleanupResult["cascade"]> {
  const out: CleanupResult["cascade"] = [];
  for (const [project, repo] of projects) {
    const config = loadProjectConfig(repo);
    if (!config) continue;
    const base = config.project.base_branch;
    const siblings = Object.values(loadRegistry().projects[project]?.workspaces ?? {}).sort((x, y) => x.index - y.index);
    if (siblings.length === 0) continue;
    // Once in the main repo, which shares its refs with every worktree.
    const fetchFailed = await fetchOrigin(repo).then(
      () => false,
      () => true,
    );
    const synced: SyncedSibling[] = [];
    for (const ws of siblings) {
      const s = v.say.step(`  Syncing ${ws.branch}`);
      const r = (await skippedAsMerged({ ...ws, project })) ?? (await syncOne(primaryCheckout(ws), base, { fetch: false, onDirty: "skip" }));
      const reason = r.reason ?? null;
      if (r.status === "conflict" || r.status === "failed") s.fail(r.status === "conflict" ? "conflicts" : (reason?.slice(0, 80) ?? "failed"));
      else s.done(r.status === "skipped" ? `skipped (${reason})` : r.status);
      synced.push({ branch: ws.branch, status: r.status, reason, dir: r.dir });
    }
    out.push({ project, baseBranch: base, fetchFailed, siblings: synced });
  }
  return out;
}

// ── convert, add-repo ───────────────────────────────────────────────────────

export async function workspaceConvert(a: { branch: string; back?: boolean; project?: string }, v: WorkspaceVoice): Promise<{ workspace: WorkspaceRef; repo: string }> {
  const { ws } = workspaceOn(a.branch, a.project);
  const after = await stepping(v, "", (onStep) => convertWorkspace(ws, { back: a.back === true, onStep }));
  return { workspace: refOf(after), repo: pathsOf(after).repos[0] };
}

export interface AddRepoResult {
  workspace: WorkspaceRef;
  added: string;
  checkout: string;
  converted: boolean;
  ports: Record<string, number>;
  synced: SyncedFiles;
}

export async function workspaceAddRepo(a: { branch: string; adding: string; project?: string }, v: WorkspaceVoice): Promise<AddRepoResult> {
  const { ws } = workspaceOn(a.branch, a.project);
  const { repo } = lookupProject(a.adding, { requireRepoOnDisk: true });
  const { config } = readConfig(repo);
  const added = await stepping(v, "", (onStep) => addRepo(ws, { project: a.adding, repoPath: repo, config }, { onStep }));
  return { workspace: refOf(added.workspace), added: a.adding, checkout: added.checkout, converted: added.converted, ports: added.ports, synced: added.synced };
}
