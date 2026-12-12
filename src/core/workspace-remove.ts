/**
 * Removing a workspace without losing anything he didn't agree to lose.
 *
 * Before anything goes, every repo the workspace holds is inspected: its
 * uncommitted changes, and its commits that no remote has (core/git.ts
 * checkoutWork). A checkout git can't read counts as at risk, never as
 * clean. With any of that, removal is refused unless forced, and the refusal
 * says exactly what it would lose. It is also refused while a run is live in
 * the workspace, forced or not: the agent would be left in a deleted folder.
 * Removed as Tidy's merged line, it must be merged by what is true then
 * (judgeMerged): GitHub asked, and each repo's head in a pull request that
 * merged, which saves its commits no remote branch has.
 *
 * Then services stop, the work is looked at again (a service stopping can
 * write too), each worktree is removed (by git, forced only when he forced
 * it, so unforced git still refuses a worktree that isn't clean), then the
 * folder, and last the row is marked removed (a tombstone): it stays so the
 * workspace's runs and history still resolve. A failure part-way leaves the
 * row as it was, so running the cleanup again finishes it. The branches
 * stay: their commits live on in the main checkouts.
 */
import { existsSync, lstatSync, readdirSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from "fs";
import { basename, join, relative, resolve } from "path";
import { regenerateAndReload } from "./caddy";
import { loadProjectConfig } from "./config";
import { checkoutWork, commitOf, ignoredFiles, isAncestor, worktreePrune, worktreeRemove, type CheckoutWork, type GitCall } from "./git";
import { asideOf, checkoutsHoldingState, pathsOf, primaryCheckout, SHOTS_DIR, stateDir, STATE_DIR_NAME } from "./layout";
import { getEvent, type EventRow } from "./ledger/events";
import { liveRunOfWorkspace, type Run } from "./ledger/runs";
import { lookbackStart } from "./logbook";
import { LINE_GONE, lineShows, madeOf, newestReadiness, unmergedBy } from "./merged";
import { readAllServiceProcesses, serviceRunning } from "./process";
import { markWorkspaceRemoved } from "./registry";
import { stopServices } from "./services";
import { getTicketById } from "./tickets";
import { metaPath, stateLineOnlyChange } from "./workspace";
import { withLockedWorkspace } from "./workspace-lock";
import { folderPresent } from "./workspace-missing";
import { workspacePRsNow, type RepoPR } from "./workspace-prs";
import { isDevhqsRootEntry } from "./workspace-root-files";
import { portEnvName } from "./vars";
import { baseBranchOf, getWorkspaceByUid, workspaceRepos, type Workspace, type WorkspaceRepo } from "./workspaces";
import { DevhqError } from "../ui";

/** One repo of a workspace, and what removing its worktree would lose. */
export interface RepoWork {
  project: string;
  /** The worktree. */
  dir: string;
  /** The local branch, which removal keeps. */
  branch: string;
  /** null when its folder is already gone (its commits are on the branch, in the main checkout). */
  work: CheckoutWork | null;
}

export interface WorkspaceWork {
  repos: RepoWork[];
  /**
   * What else goes with it that no commit keeps (alsoGoes): what is at a
   * folder workspace's root besides its repos, and what git ignores in each
   * checkout. Said, but not a reason to refuse: notes, screenshots and a
   * local .env are what a finished workspace leaves.
   */
  alsoGoes: string[];
}

/** What removing `ws` would lose, as its folders stand now. */
export function workspaceWork(ws: Workspace): WorkspaceWork {
  return {
    repos: workspaceRepos(ws).map((r) => ({
      project: r.project,
      dir: r.worktree_dir,
      branch: r.branch,
      work: existsSync(r.worktree_dir) ? withoutOwnIgnoreEntry(r.worktree_dir, checkoutWork(r.worktree_dir, baseBranchOf(r))) : null,
    })),
    alsoGoes: alsoGoes(ws),
  };
}

/**
 * What goes with `ws` that no commit keeps (WorkspaceWork.alsoGoes), as it
 * stands now: at a folder workspace's root, "NOTES.md", "shots/ (3
 * files)"; in each checkout, what git ignores, which removing the worktree
 * deletes with it: "app/.env.local" (a lone worktree's, ".env.local"). Left
 * out is what is devhq's or loses nothing (rootLeftovers, ignoredLeftovers).
 * One bounded git call a checkout, so a page can say it when it asks twice
 * (N3).
 */
export function alsoGoes(ws: Workspace): string[] {
  const repos = workspaceRepos(ws);
  const folder = ws.layout === "folder";
  return [
    ...(folder ? rootLeftovers(ws.dir, repos) : []),
    ...repos.flatMap((r) => ignoredLeftovers(r, folder ? `${relative(ws.dir, r.worktree_dir)}/` : "")),
  ];
}

/**
 * A `.gitignore` changed by nothing but the `.devhq/` line devhq added to
 * hide its state (workspace.stateLineOnlyChange) is devhq's change, not his
 * work, so it never holds a cleanup up.
 */
function withoutOwnIgnoreEntry(dir: string, work: CheckoutWork): CheckoutWork {
  if (!work.readable || !stateLineOnlyChange(dir)) return work;
  return { ...work, uncommitted: work.uncommitted.filter((l) => l !== " M .gitignore" && l !== "?? .gitignore") };
}

/** Whether removal would lose work: uncommitted changes, commits no remote has, or a checkout git can't read. */
export function hasWorkAtRisk(work: WorkspaceWork): boolean {
  return work.repos.some(
    ({ work: w }) => w !== null && (!w.readable || w.uncommitted.length > 0 || w.unpushed.length > 0),
  );
}

/**
 * `work` with no commit counted unpushed: for a workspace removed as
 * merged, whose every repo's head is (judgeMerged, asked after) in a pull
 * request that merged, or in its base on origin. Each commit before that
 * head is then saved: GitHub keeps a merged pull request's head commit,
 * and so every commit before it, after its branch is deleted and pruned
 * here (a squash merge, #47).
 */
function savedByMerge(work: WorkspaceWork): WorkspaceWork {
  return { ...work, repos: work.repos.map((r) => (r.work?.readable ? { ...r, work: { ...r.work, unpushed: [] } } : r)) };
}

/** The most lines a repo's uncommitted changes get in workLines; the count is always exact. */
const MAX_CHANGE_LINES = 25;

/** Exactly what removal would lose, a line each, for the refusal and for --force's warning. */
export function workLines(work: WorkspaceWork): string[] {
  const lines: string[] = [];
  for (const r of work.repos) {
    const w = r.work;
    if (w === null || (w.readable && w.uncommitted.length === 0 && w.unpushed.length === 0)) continue;
    lines.push(`${r.project} (${r.dir})`);
    if (!w.readable) {
      lines.push(`  git can't read it, so what it holds can't be told: ${w.why}`);
      continue;
    }
    if (w.uncommitted.length > 0) {
      const n = w.uncommitted.length;
      lines.push(`  ${n} uncommitted ${n === 1 ? "change" : "changes"}:`);
      // Every untracked file is a line, so an untracked folder could be thousands.
      const shown = n > MAX_CHANGE_LINES ? MAX_CHANGE_LINES - 1 : n;
      lines.push(...w.uncommitted.slice(0, shown).map((l) => `    ${l}`));
      if (shown < n) lines.push(`    … and ${n - shown} more`);
    }
    if (w.unpushed.length > 0) {
      const n = w.unpushed.length;
      lines.push(`  ${n} ${n === 1 ? "commit" : "commits"} no remote has (the local branch ${r.branch} keeps ${n === 1 ? "it" : "them"}):`);
      lines.push(...w.unpushed.map((c) => `    ${c.sha.slice(0, 7)} ${c.subject}`));
    }
  }
  if (work.alsoGoes.length > 0) lines.push(`Also goes, kept by no commit: ${work.alsoGoes.join(", ")}`);
  return lines;
}

/** How removing `ws` as merged would go (judgeMerged): each repo's head commit, by project, or the refusal. */
export type MergedJudgment = { heads: Record<string, string> } | { refused: DevhqError };

/**
 * Whether `ws` is merged, and removing it loses nothing, by what is true
 * now: the one judgment, of the press and of the poller writing the line
 * that offers it (pr-sync.ts recordReadiness). `prs` are its pull requests
 * on each repo's branch (workspace-prs.ts): gh's answer now at the press,
 * the round's for the poller. It is merged when none is open and one has
 * merged, no run is live in it, nothing in its repos is uncommitted or
 * unreadable, and each repo's head is in what merged (mergedHeads), which
 * saves its commits no remote branch has (savedByMerge). The heads are
 * asked last: a commit made while the rest was looked at moves one.
 */
export async function judgeMerged(ws: Workspace, prs: readonly RepoPR[], o: GitCall = {}): Promise<MergedJudgment> {
  const unmerged = unmergedBy(ws, prs.map(({ project, pr }) => ({ project, number: pr.number, state: pr.state })));
  if (unmerged !== null) return { refused: new DevhqError(unmerged, "NOT_MERGED") };
  const run = liveRunOfWorkspace(ws.uid);
  if (run) return { refused: liveRunError(ws, run, "remove") };
  const work = savedByMerge(workspaceWork(ws));
  if (hasWorkAtRisk(work)) return { refused: workAtRiskError(ws, work, true) };
  return mergedHeads(ws, prs, o);
}

/**
 * Each repo's head commit, by project, when every one is in what merged:
 * it is, or is an ancestor of, the head commit of a pull request of its
 * branch that merged (what GitHub merged from, however it merged it:
 * squashed, rebased, or with a merge commit), or of its base on origin (a
 * repo of the workspace with no work of its own). Refused, saying which,
 * when one isn't, or can't be told: git failing, or a merged head commit
 * this checkout hasn't got (pushed from elsewhere and never fetched). The
 * one head rule: the press's and the poller's (judgeMerged), and the
 * sync's, which asks it of the pull requests stored (pr-sync.ts
 * workspaceFinished).
 */
export async function mergedHeads(
  ws: Pick<Workspace, "uid" | "project" | "branch">,
  prs: readonly { project: string; pr: Pick<RepoPR["pr"], "state" | "headOid"> }[],
  o: GitCall = {},
): Promise<MergedJudgment> {
  const repos = workspaceRepos(ws);
  const cantTell = (why: string): MergedJudgment => ({ refused: new DevhqError(`devhq can't tell whether ${ws.branch} is merged: ${why}.`, "NOT_MERGED") });
  const heads: Record<string, string> = {};
  for (const r of repos) {
    const head = await commitOf(r.worktree_dir, "HEAD", o);
    if ("why" in head) return cantTell(`git couldn't read ${r.project}'s head (${head.why})`);
    const tips = [
      ...prs.flatMap((m) => (m.project === r.project && m.pr.state === "MERGED" && m.pr.headOid !== null ? [m.pr.headOid] : [])),
      `origin/${baseBranchOf(r)}`,
    ];
    /** true once a tip holds it; null while one couldn't be compared and none has. */
    let held: boolean | null = false;
    for (const tip of tips) {
      const is = await isAncestor(r.worktree_dir, head.commit, tip, o);
      if (is === true) {
        held = true;
        break;
      }
      if (is === null) held = null;
    }
    if (held === null) return cantTell(`git couldn't compare ${r.project}'s head with what merged`);
    if (!held) return { refused: new DevhqError(`${ws.branch} has commits${repos.length > 1 ? ` in ${r.project}` : ""} since it merged.`, "NOT_MERGED") };
    heads[r.project] = head.commit;
  }
  return { heads };
}

/**
 * The merged line workspace.ready `event` makes, and its workspace, while
 * Tidy shows it (merged.ts lineShows, asked of the ledger and of its folder
 * now, as Tidy looks: workspace-missing.ts folderPresent); otherwise the
 * refusal of a press on it, which Tidy no longer offers: an agent in it, or
 * the line gone.
 */
export function shownLine(event: number, now: number): { ready: EventRow; ws: Workspace } | { refused: DevhqError } {
  const gone = { refused: new DevhqError(LINE_GONE, "NOT_MERGED") };
  const ready = getEvent(event);
  const ws = ready?.workspace_uid ? getWorkspaceByUid(ready.workspace_uid) : null;
  if (!ready || !ws || ws.removed_at !== null) return gone;
  const newest = newestReadiness(ws.uid);
  const facts = { made: madeOf(ws), present: folderPresent(ws) };
  if (newest?.id !== event || !lineShows(newest, facts, { live: false, since: lookbackStart(now) })) return gone;
  // Tidy hides a line while a run is live in it (lineShows): a press says why.
  const run = liveRunOfWorkspace(ws.uid);
  return run ? { refused: liveRunError(ws, run, "remove") } : { ready, ws };
}

/** Removing a workspace as Tidy's merged line: the line's workspace.ready, and when it was pressed. */
export interface MergedPress {
  event: number;
  now: number;
}

/**
 * Refuse removing `ws` as the merged line `press` names unless the line
 * still shows (shownLine) and `ws` is merged by what is true now: GitHub
 * asked now, never the rows stored of it, and judgeMerged. Asked under its
 * lock before anything of it goes, and again once its services stopped,
 * each gh call with its own limit (pr.ts GH_TIMEOUT_MS): how long the two
 * take together refuses nothing.
 */
async function refuseUnlessMerged(ws: Workspace, press: MergedPress): Promise<void> {
  const line = shownLine(press.event, press.now);
  if ("refused" in line) throw line.refused;
  if (line.ws.uid !== ws.uid) throw new DevhqError(LINE_GONE, "NOT_MERGED");
  const prs = await workspacePRsNow(ws);
  if ("trouble" in prs) throw new DevhqError(`devhq can't reach GitHub to check ${ws.branch} is merged.`, "GITHUB_UNANSWERED", { why: prs.trouble.why });
  const judged = await judgeMerged(ws, prs.value);
  if ("refused" in judged) throw judged.refused;
}

export interface Removed {
  /** The folder was already gone: only the row was marked removed. */
  folderWasMissing: boolean;
  /** What went with the folder outside any repo (WorkspaceWork.alsoGoes). */
  alsoGone: string[];
  /** With --force, the work that went. */
  lostLines: string[];
}

/**
 * Remove `ws` (see the top of this file), holding its lock. `force` removes
 * it even with work at risk; nothing removes it under a live run or while a
 * service of its runs. `markRemoved` only records one whose folder is gone,
 * and refuses one whose folder is there: Tidy's Mark it removed acts on one
 * press (W12), so it must never be a way to delete a folder, which asks
 * twice (N3). `merged` removes it only as the merged line of that
 * workspace.ready, while the line shows and it is merged by what is true
 * then (refuseUnlessMerged), never forced. Each is checked here, under the
 * lock, so no caller can miss it and nothing changes between the check and
 * the removal.
 */
export async function removeWorkspace(
  asRead: Workspace,
  o: { force?: boolean; markRemoved?: boolean; merged?: MergedPress; onStep?: (name: string) => void } = {},
): Promise<Removed> {
  return withLockedWorkspace(asRead, "workspace cleanup", async (ws) => {
    if (o.merged) await refuseUnlessMerged(ws, o.merged);
    refuseLiveRun(ws, "remove");
    const repos = workspaceRepos(ws);
    const folderWasMissing = !existsSync(ws.dir);
    if (o.markRemoved && !folderWasMissing) {
      throw new DevhqError(`The folder of ${ws.branch} is still there, so devhq won't mark it removed.`, "WORKSPACE_FOLDER_PRESENT", {
        hint: `To remove it, run devhq workspace cleanup ${ws.branch} --project ${ws.project}.`,
        pageHint: "It is back, so there is nothing to mark.",
      });
    }
    let work: WorkspaceWork = { repos: [], alsoGoes: [] };

    if (!folderWasMissing) {
      const judging = { force: o.force === true, merged: o.merged !== undefined };
      work = refuseWorkAtRisk(ws, judging);
      // Services run from the workspace's own checkout; with it gone there
      // is no devhq.yaml to stop them by.
      if (existsSync(primaryCheckout(ws))) {
        o.onStep?.("stop the services");
        await stopServices(ws.dir);
      }
      // What began while they stopped, or never stopped, without the lock
      // (v1, a start that took none), and what stopping them wrote.
      o.onStep?.("look again before removing");
      refuseWorkInIt(ws, "remove");
      if (!o.force) work = refuseWorkAtRisk(ws, judging);
      if (o.merged) await refuseUnlessMerged(ws, o.merged);
    }

    for (const repo of repos) {
      o.onStep?.(`remove the ${repo.project} worktree`);
      await removeWorktree(ws, repo, o.force === true);
    }
    // A lone worktree's folder went with it; a folder workspace's holds the
    // rest. Only a folder devhq marked as a workspace is ever deleted whole.
    if (ws.layout === "folder" && existsSync(ws.dir)) {
      if (!existsSync(metaPath(ws.dir))) {
        throw new DevhqError(
          `${ws.dir} has no ${STATE_DIR_NAME}/workspace.json, so devhq won't delete it.`,
          "WORKSPACE_FOLDER_UNMARKED",
          { hint: "Its worktrees are removed. Check what is left in it and delete it by hand, then run cleanup again." },
        );
      }
      o.onStep?.("remove the workspace folder");
      rmSync(ws.dir, { recursive: true, force: true });
    }

    o.onStep?.("mark the workspace removed");
    markWorkspaceRemoved(ws.project, ws.branch);
    regenerateAndReload();
    return {
      folderWasMissing,
      alsoGone: work.alsoGoes,
      lostLines: o.force && hasWorkAtRisk(work) ? workLines(work) : [],
    };
  });
}

/**
 * Remove one repo's worktree, after the look. Forced, which only he can ask
 * for, git takes it whatever it holds. Unforced, git removes it only while
 * it is clean, so what appeared since the look stays and the cleanup fails.
 * A checkout that holds devhq's state (a lone worktree's) first has that
 * state, and the `.gitignore` line devhq added to hide it, moved out of
 * git's way, and gets both back if git refuses.
 */
async function removeWorktree(ws: Workspace, repo: WorkspaceRepo, force: boolean): Promise<void> {
  const dir = repo.worktree_dir;
  if (!existsSync(dir)) return worktreePrune(repo.repo_path);
  if (force || !checkoutsHoldingState(pathsOf(ws)).includes(dir)) {
    return worktreeRemove(repo.repo_path, dir, { force });
  }
  const gitignore = join(dir, ".gitignore");
  const ownLine = stateLineOnlyChange(dir);
  const gitignoreBefore = ownLine ? readFileSync(gitignore) : null;
  const state = stateDir(dir);
  const aside = existsSync(state) ? asideOf(ws.dir, "cleanup") : null;
  if (aside) renameSync(state, aside);
  try {
    if (ownLine?.atHead === null) unlinkSync(gitignore);
    else if (ownLine) writeFileSync(gitignore, ownLine.atHead);
    await worktreeRemove(repo.repo_path, dir, { force: false });
  } catch (err) {
    if (gitignoreBefore !== null) writeFileSync(gitignore, gitignoreBefore);
    if (aside) renameSync(aside, state);
    throw err;
  }
  if (aside) rmSync(aside, { recursive: true, force: true });
}

/** Refuse when a run is live in `ws`, naming it: moving or removing its folder would pull it out from under the agent. */
export function refuseLiveRun(ws: Workspace, verb: string): void {
  const run = liveRunOfWorkspace(ws.uid);
  if (run) throw liveRunError(ws, run, verb);
}

/**
 * Refuse when anything works in `ws`, naming it: a live run, or a service
 * running from its folder. Asked again under its lock just before a change
 * moves or deletes the folder.
 */
export function refuseWorkInIt(ws: Workspace, verb: string): void {
  refuseLiveRun(ws, verb);
  const running = Object.entries(readAllServiceProcesses(ws.dir))
    .filter(([name, proc]) => serviceRunning(proc, ws.dir, name))
    .map(([name, proc]) => `${name} (pid ${proc.pid}, :${proc.port})`);
  if (running.length === 0) return;
  throw new DevhqError(`Can't ${verb} ${ws.branch} while its services run: ${running.join(", ")}.`, "WORKSPACE_SERVICES_RUNNING", {
    why: "They run in its folder.",
    hint: `Stop them first: devhq svc stop -w ${ws.branch} --project ${ws.project}`,
    pageHint: "Stop them first.",
  });
}

function liveRunError(ws: Workspace, run: Run, verb: string): DevhqError {
  const ticket = getTicketById(run.ticket_id)?.slug ?? `ticket #${run.ticket_id}`;
  return new DevhqError(
    `Can't ${verb} ${ws.branch} while a run is live in it: run #${run.id}, ${run.harness} on ${ticket}, ` +
      `on ${run.machine ?? "this machine"}.`,
    "WORKSPACE_HAS_LIVE_RUN",
    { why: "The agent works in this folder.", hint: `Stop it first: devhq stop ${ticket}`, pageHint: "Stop it first." },
  );
}

/**
 * What removing `ws` would lose (workspaceWork), refused when it is at
 * risk and not `force`d. Removed as `merged`, its commits no remote branch
 * has aren't (savedByMerge: refuseUnlessMerged, asked after, finds each in
 * what merged), and it is never forced.
 */
function refuseWorkAtRisk(ws: Workspace, o: { force: boolean; merged: boolean }): WorkspaceWork {
  const work = workspaceWork(ws);
  const judged = o.merged ? savedByMerge(work) : work;
  if (o.force || !hasWorkAtRisk(judged)) return work;
  throw workAtRiskError(ws, judged, o.merged);
}

/** The refusal of removing `ws` for the work at risk in it, `merged` saying it as Tidy's merged line's, which no flag forces. */
function workAtRiskError(ws: Workspace, work: WorkspaceWork, merged: boolean): DevhqError {
  return new DevhqError(`Removing ${ws.branch} would lose work:\n\n${workLines(work).map((l) => `  ${l}`).join("\n")}`, "WORKSPACE_HAS_WORK", {
    hint: merged ? "Commit and push it first." : "Commit and push it, or pass --force to remove the workspace anyway.",
    pageMessage: workSaid(work),
    pageHint: "Commit and push it first.",
  });
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/**
 * What removal would lose, as a page says it beneath Tidy's line, in his
 * words and with no command line's: "It has unsaved work in web: 3 files
 * not committed." The command line says each file and commit (workLines).
 */
function workSaid(work: WorkspaceWork): string {
  const unsaved = work.repos.flatMap(({ project, work: w }) => {
    if (!w?.readable) return [];
    const what = [
      ...(w.uncommitted.length > 0 ? [`${plural(w.uncommitted.length, "file")} not committed`] : []),
      ...(w.unpushed.length > 0 ? [`${plural(w.unpushed.length, "commit")} no remote has`] : []),
    ];
    return what.length > 0 ? [`${project}: ${what.join(", ")}`] : [];
  });
  const unread = work.repos.filter((r) => r.work !== null && !r.work.readable).map((r) => r.project);
  return [
    ...(unsaved.length > 0 ? [`It has unsaved work in ${unsaved.join("; in ")}.`] : []),
    ...(unread.length > 0 ? [`git can't read ${unread.join(" or ")}, so what it holds can't be told.`] : []),
  ].join(" ");
}

/**
 * A folder workspace's root entries besides its repos, its state and what
 * is still exactly as devhq wrote it (workspace-root-files.ts): the notes
 * file once something was written in it, the screenshots folder once it
 * holds any (every file in it, its folders' too), a primer he wrote or
 * changed.
 */
function rootLeftovers(root: string, repos: readonly WorkspaceRepo[]): string[] {
  if (!existsSync(root)) return [];
  const skip = new Set<string>([STATE_DIR_NAME, ...repos.map((r) => r.project)]);
  return readdirSync(root)
    .sort()
    .flatMap((name): string[] => {
      if (skip.has(name) || isDevhqsRootEntry(root, name)) return [];
      const path = join(root, name);
      if (name === SHOTS_DIR && isDir(path)) {
        const n = filesIn(path);
        return n === 0 ? [] : [`${SHOTS_DIR}/ (${n} ${n === 1 ? "file" : "files"})`];
      }
      return [isDir(path) ? `${name}/` : name];
    });
}

/** How many files are in `dir`, its folders' too; a symlink is one, never followed. */
function filesIn(dir: string): number {
  return readdirSync(dir).reduce((n, name) => {
    const path = join(dir, name);
    return n + (lstatSync(path).isDirectory() ? filesIn(path) : 1);
  }, 0);
}

/** Folders a build or an install makes again, which no one keeps: left out of what goes. */
const REGENERABLE = new Set(["node_modules", ".venv", "venv", "__pycache__", ".pytest_cache", ".mypy_cache", ".ruff_cache", ".next", ".nuxt", ".svelte-kit", ".turbo", ".parcel-cache", ".cache", "dist", "build", "target", "coverage"]);

/** The most ignored files of one checkout named; past it, the rest are counted. */
const MAX_IGNORED_NAMED = 4;

/**
 * What git ignores in `repo`'s checkout that would be lost with it, each
 * under `prefix` (its folder in a folder workspace): his .env.local, a
 * local database, notes kept beside the code. Left out: devhq's own state,
 * a folder a build makes again (REGENERABLE), and a file that loses
 * nothing (heldElsewhere). A long list names the first few and counts the
 * rest.
 */
function ignoredLeftovers(repo: WorkspaceRepo, prefix: string): string[] {
  const dir = repo.worktree_dir;
  if (!existsSync(dir)) return [];
  const listed = ignoredFiles(dir);
  if (listed === null) return [`what git ignores in ${prefix || "it"} (git couldn't list it)`];
  const ownKeys = devhqEnvKeys(dir, repo.repo_path);
  const lost = listed.filter((rel) => {
    const top = rel.split("/")[0];
    if (top === STATE_DIR_NAME) return false;
    if (rel.endsWith("/")) return !REGENERABLE.has(basename(rel));
    return !heldElsewhere(dir, repo.repo_path, rel, ownKeys);
  });
  const named = lost.length > MAX_IGNORED_NAMED ? lost.slice(0, MAX_IGNORED_NAMED - 1) : lost;
  const more = lost.length - named.length;
  return [...named.map((rel) => `${prefix}${rel}`), ...(more > 0 ? [`${more} more ignored files${prefix ? ` in ${prefix}` : ""}`] : [])];
}

/**
 * The keys devhq writes in each .env of a checkout, by its folder: each
 * service's port variable (workspace create, add-repo) and its env block
 * (`svc start`, convert). Read from the devhq.yaml of the main checkout,
 * which create wrote them by, and of the checkout itself, which a start
 * writes them by; none from one that can't be read.
 */
function devhqEnvKeys(checkout: string, main: string): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  const services = [main, checkout].flatMap((root) => Object.values(loadProjectConfig(root)?.services ?? {}));
  for (const svc of services) {
    const dir = resolve(checkout, svc.path);
    const keys = out.get(dir) ?? new Set<string>();
    keys.add(portEnvName(svc));
    for (const k of Object.keys(svc.env ?? {})) keys.add(k);
    out.set(dir, keys);
  }
  return out;
}

const envKey = (line: string): string => line.replace(/^export\s+/, "").split("=")[0].trim();

/**
 * Whether the ignored file `rel` of `checkout` loses nothing with it: it
 * is the main checkout's file, byte for byte (what the gitignored-file
 * sync copied in, unchanged), or it is a .env whose every line the main
 * checkout's .env has or is one devhq writes there (`ownKeys`: its ports
 * and env blocks).
 */
function heldElsewhere(checkout: string, main: string, rel: string, ownKeys: ReadonlyMap<string, ReadonlySet<string>>): boolean {
  const mine = readOr(join(checkout, rel));
  if (mine === null) return false;
  const theirs = readOr(join(main, rel));
  if (theirs !== null && mine.equals(theirs)) return true;
  if (basename(rel) !== ".env") return false;
  const lines = (b: Buffer | null) => (b === null ? [] : b.toString("utf8").split("\n").map((l) => l.trim()).filter((l) => l !== "" && !l.startsWith("#")));
  const kept = new Set(lines(theirs));
  const keys = ownKeys.get(resolve(checkout, rel, "..")) ?? new Set<string>();
  return lines(mine).every((l) => kept.has(l) || keys.has(envKey(l)));
}

const readOr = (path: string): Buffer | null => {
  try {
    return lstatSync(path).isFile() ? readFileSync(path) : null;
  } catch {
    return null;
  }
};

const isDir = (path: string): boolean => {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
};
