/**
 * Tidy's merged line (W16, ruling 8): a workspace found merged, offered for
 * removal.
 *
 * The line never makes removing it safe. Its press decides from what is
 * true when it is pressed, under the workspace's lock, just before
 * anything of it goes (workspace-remove.ts judgeMerged): GitHub asked then,
 * each repo's head in a pull request that merged, nothing uncommitted, no
 * agent in it. A line gone stale is refused there, never removed by.
 *
 * The line only decides what Tidy shows. The poller writes it
 * (pr-sync.ts recordReadiness): workspace.ready, when the same judgment
 * finds the workspace merged by the answer it just had of GitHub, with
 * each repo's head recorded; then, by what is local alone, workspace.unready
 * once a repo of it has a commit since, or a pull request stored as open
 * is on it (one reopened). A pull request opened on it ends it too, and so
 * does a press refused as not merged, which has the poller's rule look at
 * it at once (workspace-verbs.ts cleanupMerged). Only a certain answer ends
 * it: git that can't say, devhq stopping among them, leaves it to the
 * press.
 *
 * Which of these is newest is told by ids, never by clocks: an event's
 * `at` may be the time its source gives (a pull request's opening), and a
 * clock can step back. The newest of READY_KINDS stands when it is a
 * workspace.ready written since the workspace was made: one made again in
 * its folder keeps its uid, with a newer `workspace_created` (registry.ts
 * madeEvents). Tidy shows a standing line written in the week its pages
 * read back, while its folder is there and no agent is in it, and a press
 * asks the same (lineShows).
 */
import { commitOf, isAncestor, type GitCall } from "./git";
import { dataOf, latestEvent, type EventRow } from "./ledger/events";
import { madeEvents } from "./registry";
import { baseBranchOf, workspaceRepos, type Workspace } from "./workspaces";

/** The events that say whether a workspace is merged: the poller's workspace.ready and workspace.unready, and a pull request opened on it. */
export const READY_KINDS = ["workspace.ready", "workspace.unready", "pr.opened"] as const;

/** The newest of the workspace `uid`'s READY_KINDS, by id, whatever its time. */
export const newestReadiness = (uid: string): EventRow | null => latestEvent({ workspace_uid: uid, kinds: READY_KINDS });

/** The id of the event that made the workspace in `ws.dir` (registry.ts madeEvents); 0 when none says. */
export const madeOf = (ws: Pick<Workspace, "dir">): number => madeEvents().get(ws.dir) ?? 0;

/**
 * Whether `newest`, a workspace's newest READY_KINDS by id, makes its
 * merged line stand: a workspace.ready written since the workspace was made
 * (`made`, the id of its `workspace_created`).
 */
export const lineStands = (newest: EventRow | null, ws: { made: number }): newest is EventRow =>
  newest !== null && newest.kind === "workspace.ready" && newest.id > ws.made;

/**
 * Whether Tidy shows a workspace's merged line, `newest` its newest
 * READY_KINDS by id: one that stands, written since `since` (the week the
 * pages read back, logbook.ts lookbackStart), while its folder is there
 * (`present`; a gone one is Tidy's missing-folder line) and no run is live
 * in it (`live`; a press would be refused). A press asks the same.
 */
export const lineShows = (newest: EventRow | null, ws: { made: number; present: boolean | null }, o: { live: boolean; since: number }): newest is EventRow =>
  lineStands(newest, ws) && newest.at >= o.since && ws.present === true && !o.live;

/** The workspace.ready whose line stands for `ws` (lineStands, asked of the ledger), whatever its time; null when none does. */
export function standingLine(ws: Pick<Workspace, "uid" | "dir">): EventRow | null {
  const newest = newestReadiness(ws.uid);
  return lineStands(newest, { made: madeOf(ws) }) ? newest : null;
}

/** Each repo's head commit, by project, as a workspace.ready recorded it: none in one written before devhq recorded them. */
export function recordedHeads(ready: Pick<EventRow, "data">): Readonly<Record<string, string>> {
  const heads = dataOf(ready).heads;
  if (!heads || typeof heads !== "object" || Array.isArray(heads)) return {};
  return Object.fromEntries(Object.entries(heads).filter((e): e is [string, string] => typeof e[1] === "string"));
}

/**
 * Why `ws` isn't merged as its workspace.ready found it (`heads`), in his
 * words, when git says so for certain: a repo whose head has a commit its
 * recorded head certainly doesn't, and that its base on origin isn't shown
 * to hold (as the press judges it, workspace-remove.ts judgeMerged: devhq's
 * sync of a project's workspaces after one is removed fast-forwards a
 * merged one there; a base that isn't on origin, as in a project whose
 * base isn't the one devhq judges by, holds nothing), or a repo added
 * since. Null when none has, and when it can't be told: git failing or
 * stopped (devhq stopping), a recorded head that can't be compared (gone
 * from the checkout), a line written before devhq recorded heads. Only
 * that certain answer ends a line; one that can't be told stays, since its
 * press asks everything again before anything goes. Only git is asked,
 * never GitHub.
 */
export async function sinceMerged(ws: Workspace, heads: Readonly<Record<string, string>>, o: GitCall = {}): Promise<string | null> {
  const repos = workspaceRepos(ws);
  if (Object.keys(heads).length === 0) return null;
  for (const r of repos) {
    const then = heads[r.project];
    if (then === undefined) return `${ws.branch} has had ${r.project} added since it merged.`;
    const head = await commitOf(r.worktree_dir, "HEAD", o);
    if ("why" in head || head.commit === then) continue;
    // Held by its recorded head, or that head can't be compared (null): nothing certain.
    if ((await isAncestor(r.worktree_dir, head.commit, then, o)) !== false) continue;
    // A commit since is certain now: only its base on origin, shown to hold it, keeps the line.
    if ((await isAncestor(r.worktree_dir, head.commit, `origin/${baseBranchOf(r)}`, o)) === true) continue;
    return `${ws.branch} has commits${repos.length > 1 ? ` in ${r.project}` : ""} since it merged.`;
  }
  return null;
}

/** That pull requests are open on `ws`, which isn't merged while they are: "feat has a pull request open: #8." */
export function pullRequestsOpen(ws: Pick<Workspace, "uid" | "project" | "branch">, open: readonly { project: string; number: number }[]): string {
  const several = workspaceRepos(ws).length > 1;
  const which = open.map((p) => `#${p.number}${several ? ` in ${p.project}` : ""}`).join(", ");
  return `${ws.branch} has ${open.length === 1 ? "a pull request" : "pull requests"} open: ${which}.`;
}

/** A pull request of a workspace as the merged rule reads it: its project, its number, and OPEN, MERGED or CLOSED. */
export interface PullRequestState {
  project: string;
  number: number;
  state: string;
}

/**
 * Why `ws` isn't finished by its pull requests `prs`, in his words: one is
 * open, or none has merged. Null when none is open and one has merged (a
 * closed one given up holds nothing back). The one rule, read from GitHub's
 * answer by the merged judgment (workspace-remove.ts judgeMerged) and from
 * the rows stored of it by every sync of a workspace (pr-sync.ts
 * workspaceFinished).
 */
export function unmergedBy(ws: Pick<Workspace, "uid" | "project" | "branch">, prs: readonly PullRequestState[]): string | null {
  const open = prs.filter((p) => p.state === "OPEN");
  if (open.length > 0) return pullRequestsOpen(ws, open);
  return prs.some((p) => p.state === "MERGED") ? null : `No pull request of ${ws.branch} has merged.`;
}

/** A press's refusal when the line it was for isn't shown any more. */
export const LINE_GONE =
  "That workspace isn't merged and waiting to be removed any more: it was removed, made again, given another pull request, or has commits since.";
