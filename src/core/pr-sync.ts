import { existsSync } from "fs";
import { getDb } from "./db";
import { appendEvent, type Actor, type EventRow } from "./ledger/events";
import { liveRunOfWorkspace } from "./ledger/runs";
import { madeOf, pullRequestsOpen, recordedHeads, sinceMerged, standingLine, unmergedBy } from "./merged";
import { runBounded } from "./run-bounded";
import { judgeMerged, mergedHeads } from "./workspace-remove";
import { belongsTo, GIT_TIMEOUT_MS, listBranch, listCut, madeAtOf, ownRepo, repoDirOf, type RepoPR } from "./workspace-prs";
import { getWorkspaceByUid, listWorkspaces, workspaceRepos, type Workspace } from "./workspaces";
import { defaultGhRunner, FAILED_CHECK, headIsOwn, LIST_LIMIT, prOf, prActivity, type BranchPR, type GhRunner, type GhTrouble, type Review } from "./pr";

/**
 * A workspace's pull requests, in the ledger (design §5.4, §11's Review).
 * They are found by its repos' branches, each in its own project's repo,
 * and upserted into pull_requests and pr_reviews (a review keyed by its
 * GitHub node id, migration 0011; a failed check beside them, core/pr.ts
 * FAILED_CHECK). Each change devhq sees is written once, as an event, in
 * the transaction that writes the row it changes:
 *
 *   pr.opened        { number, url, title, branch }   a pull request devhq had no row for
 *   pr.merged        { number, url, title, branch, head }
 *                    its row wasn't merged before; head, the commit GitHub merged from (its
 *                    headRefOid; null when gh didn't say)
 *   review.arrived   { number, url, review, reviewer, state, check? }
 *                    a submitted review, or a failed check (check: its name), devhq had no row for
 *   workspace.ready  { branch, dir, prs, heads }     merged, and removing it would lose nothing, as its
 *                                                     press judges it (workspace-remove.ts judgeMerged),
 *                                                     each repo's head (heads, by project) recorded
 *   workspace.unready { branch, dir, ready, why }    that workspace.ready (ready, its id) has a commit
 *                                                     since in a repo, or a pull request stored as open
 *                                                     on it: its Tidy line goes (merged.ts)
 *
 * The rows are what makes each once, across restarts and beside a `pr sync`
 * run by hand. workspace.ready has no row of its own: it is written once
 * while its line stands (merged.ts standingLine). Each event names the
 * workspace's ticket and workspace; its project is the pull request's.
 *
 * Which pull requests are a workspace's is workspace-prs.ts's: its own
 * repository's, open or closed since it was made. A repo whose own can't
 * be told is skipped for the round, as a failed one, never judged by a
 * guess. A row stored as open that an answer shows is
 * another repository's (stored before devhq asked) is retired, its Review
 * card with it. The list gives the newest LIST_LIMIT: one stored as open
 * that it left out is asked for by its number, and a list that long can't
 * say that none is open, so the workspace isn't judged ready. Every row
 * stored as open for the branch that a round didn't bring up to date is,
 * from the list's answer or by its number, whichever workspace it was
 * opened in: a stale one would hold readiness back for good. Every pull
 * request stored as open is asked about until it merges or closes, whether
 * its workspace is still there or not (syncStoredPRs), so removing a
 * workspace never leaves its pull request, and its Review card, open for
 * good.
 *
 * Two syncs at once (the watcher's and a `pr sync` by hand) can answer out
 * of order. A row is changed only by an answer asked for no earlier than
 * the one it holds (last_synced_at is when its answer was asked for), and
 * a merged pull request never reopens, so neither can take a merge back or
 * write pr.merged twice.
 *
 * Nothing here sends anything anywhere. A review is acknowledged, a mark
 * he makes (review.open, pr ack); devhq never delivers it to an agent
 * (decision #23).
 */

// ── Types ─────────────────────────────────────────────────────────────────────

export interface StoredPR {
  id: number;
  project: string;
  number: number;
  head_branch: string;
  title: string;
  state: string;
  is_draft: boolean;
  url: string;
  ticket_id: number | null;
  last_synced_at: number;
}

export interface StoredReview {
  id: number;
  pull_request_id: number;
  /** GitHub's node id for the review (a failed check's `check:…`); null only for a v1 row whose id was missing. */
  gh_node_id: string | null;
  /** The reviewer's login; a failed check's name. */
  author: string;
  /** A review's state, or FAILED_CHECK. */
  state: string;
  body: string;
  submitted_at: number;
  acknowledged_at: number | null;
}

// ── Sync ──────────────────────────────────────────────────────────────────────

export interface SyncOptions {
  /** Who is asking: the daemon's poller, or him (`devhq pr sync`). */
  actor: Actor;
  /** Default: the real gh. */
  gh?: GhRunner;
  /** When the answers are asked for, epoch ms; now when omitted. */
  now?: number;
  /** The watcher stopping: every gh and git call is stopped with it. */
  signal?: AbortSignal;
}

export interface WorkspaceSync {
  /** The events written, in order. */
  wrote: EventRow[];
  /** Why some of its pull requests are unknown this time; null when every repo answered. */
  trouble: GhTrouble | null;
  /** Whether a pull request of it is open (a draft too). */
  open: boolean;
}

/** The workspaces whose pull requests devhq follows: every live one, but an archived project's. */
export function followedWorkspaces(): Workspace[] {
  const archived = archivedProjects();
  return listWorkspaces().filter((ws) => !archived.has(ws.project));
}

const archivedProjects = () =>
  new Set((getDb().query("SELECT name FROM projects WHERE archived_at IS NOT NULL").all() as { name: string }[]).map((p) => p.name));

/** gh troubles that would stop every call alike, so the rest aren't made. */
export const stopsAll = (t: GhTrouble) => t.kind !== "failed" && t.kind !== "unknown";

/**
 * The trouble a round reports of what it had and what it just met: a
 * failure outranks an unknown, so GitHub failing on one repo is heard
 * (the banner, poller.ts) though another couldn't be told before it;
 * otherwise the first stands.
 */
const worse = (had: GhTrouble | null, met: GhTrouble | null): GhTrouble | null =>
  had === null || (had.kind === "unknown" && met?.kind === "failed") ? (met ?? had) : had;

/** The pull requests stored as open with a head of `branch` in `project`. */
const storedOpen = (project: string, branch: string): StoredPR[] =>
  (getDb().query("SELECT * FROM pull_requests WHERE project = ? AND head_branch = ? AND state = 'OPEN'").all(project, branch) as Record<string, unknown>[]).map(rowToPR);

/**
 * A row stored as open that GitHub's answer shows is another repository's
 * (a fork's pull request on the same branch name, stored before devhq
 * asked whose head it was): deleted, with its reviews, so it is neither
 * polled again nor a Review card. It was never one of his.
 */
function retireForeign(project: string, number: number): void {
  const db = getDb();
  db.transaction(() => {
    const row = db.query("SELECT id FROM pull_requests WHERE project = ? AND number = ?").get(project, number) as { id: number } | null;
    if (!row) return;
    db.run("DELETE FROM pr_reviews WHERE pull_request_id = ?", [row.id]);
    db.run("DELETE FROM pull_requests WHERE id = ?", [row.id]);
  }).immediate();
}

/** Whom a pull request's events and row are about: a workspace's ticket and the workspace, when there is one. */
interface Owner {
  ticket_id: number | null;
  workspace_uid: string | null;
}

/**
 * Ask gh for `ws`'s pull requests (each repo's branch, then the reviews and
 * checks of each open one) and write down what changed. A repo gh couldn't
 * answer for is unknown: its rows stay as they were, and the workspace
 * isn't judged ready. gh missing, logged out or rate-limited stops at once.
 * Whatever gh did, its merged line is then looked at (recordReadiness).
 */
export async function syncWorkspacePRs(ws: Workspace, o: SyncOptions): Promise<WorkspaceSync> {
  const gh = o.gh ?? defaultGhRunner;
  const at = { actor: o.actor, now: o.now ?? Date.now() };
  const owner: Owner = { ticket_id: ws.ticket_id, workspace_uid: ws.uid };
  const madeAt = madeAtOf(ws);
  const wrote: EventRow[] = [];
  const mine: RepoPR[] = [];

  /** Each repo asked in turn, what changed written down; the round's trouble, one that stops every call ending it. */
  const askEach = async (): Promise<GhTrouble | null> => {
    let trouble: GhTrouble | null = null;
    for (const repo of workspaceRepos(ws)) {
      const asked = await listBranch(repo, gh, at.now, o.signal);
      if ("trouble" in asked) {
        if (stopsAll(asked.trouble)) return asked.trouble;
        trouble = worse(trouble, asked.trouble);
        continue;
      }
      const { dir, own, listed } = asked.value;
      if (listed.length >= LIST_LIMIT) trouble = worse(trouble, listCut(repo.branch));
      /** The rows this round brought up to date. */
      const refreshed = new Set<number>();
      for (const pr of listed) {
        if (!headIsOwn(pr, own) || !belongsTo(pr, madeAt)) continue;
        // A merged or closed one has nothing waiting on it (W5: its card leaves).
        const activity = pr.state === "OPEN" ? await prActivity(dir, pr.number, gh, o.signal) : null;
        const failed = activity && "trouble" in activity ? activity.trouble : null;
        // Its state is known either way; its reviews only when gh gave them.
        wrote.push(...recordPR(owner, repo.project, pr, activity && "value" in activity ? activity.value : null, at));
        mine.push({ project: repo.project, pr });
        refreshed.add(pr.number);
        if (failed && stopsAll(failed)) return failed;
        trouble = worse(trouble, failed);
      }
      // Every other row stored as open for the branch: from the list's answer when it gave one, else asked for by its number.
      const answered = new Map(listed.map((p) => [p.number, p]));
      for (const stored of storedOpen(repo.project, repo.branch).filter((p) => !refreshed.has(p.number))) {
        let pr = answered.get(stored.number) ?? null;
        let activity: Review[] | null = null;
        if (!pr) {
          const byNumber = await prOf(dir, stored.number, gh, o.signal);
          if ("trouble" in byNumber) {
            if (stopsAll(byNumber.trouble)) return byNumber.trouble;
            trouble = worse(trouble, byNumber.trouble);
            continue;
          }
          ({ pr, activity } = byNumber.value);
        }
        if (!headIsOwn(pr, own)) {
          retireForeign(repo.project, stored.number);
          continue;
        }
        if (belongsTo(pr, madeAt)) {
          wrote.push(...recordPR(owner, repo.project, pr, activity, at));
          mine.push({ project: repo.project, pr });
        } else {
          // An earlier workspace's on this branch name, closed before this one was made: its row brought up to date, and its events that workspace's.
          wrote.push(...recordPR({ ticket_id: stored.ticket_id, workspace_uid: workspaceMadeOn(repo.project, repo.branch, pr.createdAt) }, repo.project, pr, activity, at));
        }
      }
    }
    return trouble;
  };

  const trouble = await askEach();
  const line = await recordReadiness(ws, trouble === null ? mine : null, at, o.signal);
  if (line) wrote.push(line);
  return { wrote, trouble, open: mine.some((m) => m.pr.state === "OPEN") };
}

/**
 * Every pull request stored as open that no followed workspace's branch
 * covers (its workspace removed, or its project's other workspaces gone),
 * asked for by its number until it merges or closes. Its events name the
 * workspace it was made in, removed or not, and the ticket its row has.
 */
export async function syncStoredPRs(o: SyncOptions & { project?: string }): Promise<{ wrote: EventRow[]; trouble: GhTrouble | null; asked: number }> {
  const gh = o.gh ?? defaultGhRunner;
  const at = { actor: o.actor, now: o.now ?? Date.now() };
  const orphans = openWithoutWorkspace(o.project);
  const wrote: EventRow[] = [];
  let trouble: GhTrouble | null = null;
  let asked = 0;
  const owns = new Map<string, Awaited<ReturnType<typeof ownRepo>>>();
  for (const stored of orphans) {
    const dir = repoDirOf({ project: stored.project, repo_path: "" });
    if (!dir) {
      trouble = worse(trouble, { kind: "unknown", why: `the ${stored.project} repo isn't on this machine` });
      continue;
    }
    if (!owns.has(dir)) owns.set(dir, await ownRepo(dir, gh, at.now, o.signal));
    const whose = owns.get(dir)!;
    if ("trouble" in whose) {
      if (stopsAll(whose.trouble)) return { wrote, trouble: whose.trouble, asked };
      trouble = worse(trouble, whose.trouble);
      continue;
    }
    const got = await prOf(dir, stored.number, gh, o.signal);
    asked++;
    if ("trouble" in got) {
      if (stopsAll(got.trouble)) return { wrote, trouble: got.trouble, asked };
      trouble = worse(trouble, got.trouble);
      continue;
    }
    if (!headIsOwn(got.value.pr, whose.own)) {
      retireForeign(stored.project, stored.number);
      continue;
    }
    wrote.push(...recordPR({ ticket_id: stored.ticket_id, workspace_uid: workspaceMadeOn(stored.project, stored.head_branch) }, stored.project, got.value.pr, got.value.activity, at));
  }
  return { wrote, trouble, asked };
}

/** The pull requests stored as open that no followed workspace's branch covers (syncStoredPRs asks about them). */
export function openWithoutWorkspace(project?: string): StoredPR[] {
  const covered = new Set(followedWorkspaces().flatMap((ws) => workspaceRepos(ws).map((r) => `${r.project}\0${r.branch}`)));
  const archived = archivedProjects();
  return getStoredPRs(project).filter((p) => p.state === "OPEN" && !archived.has(p.project) && !covered.has(`${p.project}\0${p.head_branch}`));
}

/**
 * Whether a pull request may open on `ws` at any moment: a branch of it
 * has a commit on origin (as this machine last heard, from a push or a
 * fetch) newer than the last merge of a pull request on that branch, or
 * none has merged on it. Branch by branch: one repo's merge says nothing of
 * another's pushed work, and work pushed after a merge may be the next
 * pull request. The poller asks about such a workspace at its fast rate,
 * so a pull request opened and reviewed while no agent is in it is still
 * on the Deck within two minutes. Only git and the ledger are asked, never
 * GitHub.
 */
export async function pushedUnmerged(ws: Workspace, signal?: AbortSignal): Promise<boolean> {
  for (const repo of workspaceRepos(ws)) {
    const dir = repoDirOf(repo);
    if (!dir) continue;
    const r = await runBounded(["git", "-C", dir, "for-each-ref", "--format=%(committerdate:unix)", `refs/remotes/origin/${repo.branch}`], { timeoutMs: GIT_TIMEOUT_MS, env: process.env, signal });
    const pushed = r.exitCode === 0 ? Number(r.stdout.trim()) * 1000 : NaN;
    if (!(pushed > 0)) continue;
    const merged = lastMergeOn(repo.project, repo.branch);
    if (merged === null || pushed > merged) return true;
  }
  return false;
}

/** When a pull request on `branch` of `project` last merged, by its pr.merged; null when none has. */
const lastMergeOn = (project: string, branch: string): number | null =>
  (getDb().query("SELECT MAX(at) AS at FROM events WHERE kind = 'pr.merged' AND project = ? AND json_extract(data, '$.branch') = ?").get(project, branch) as { at: number | null }).at;

/**
 * The workspace, removed or not, that had `branch` of `project` checked
 * out: whom a pull request on it is about. With `openedAt`, the newest made
 * by then, the one it was opened in, and none when none was (never a
 * later one: what its events lead to must not reach a workspace it isn't
 * of); without, the newest.
 */
function workspaceMadeOn(project: string, branch: string, openedAt?: number | null): string | null {
  const made = getDb()
    .query("SELECT w.uid, w.created_at FROM workspace_repos r JOIN workspaces w ON w.uid = r.workspace_uid WHERE r.project = ? AND r.branch = ? ORDER BY w.created_at DESC, w.rowid DESC")
    .all(project, branch) as { uid: string; created_at: string }[];
  if (openedAt === undefined) return made[0]?.uid ?? null;
  return openedAt === null ? null : (made.find((w) => Date.parse(w.created_at) <= openedAt)?.uid ?? null);
}

/**
 * Upsert one pull request and what arrived on it, and write each change's
 * event, in one transaction. An answer asked for before the one the row
 * holds is older news, and a merged pull request never reopens: either
 * changes nothing.
 */
function recordPR(owner: Owner, project: string, pr: BranchPR, arrived: readonly Review[] | null, at: { actor: Actor; now: number }): EventRow[] {
  const db = getDb();
  return db
    .transaction((): EventRow[] => {
      const before = db.query("SELECT state, last_synced_at FROM pull_requests WHERE project = ? AND number = ?").get(project, pr.number) as { state: string; last_synced_at: number } | null;
      if (before && (before.last_synced_at > at.now || (before.state === "MERGED" && pr.state !== "MERGED"))) return [];
      const { id } = db
        .query(
          `INSERT INTO pull_requests (project, number, head_branch, title, state, is_draft, url, ticket_id, last_synced_at)
           VALUES ($project, $number, $head, $title, $state, $draft, $url, $ticket_id, $synced)
           ON CONFLICT(project, number) DO UPDATE SET
             head_branch = excluded.head_branch, title = excluded.title, state = excluded.state, is_draft = excluded.is_draft,
             url = excluded.url, ticket_id = excluded.ticket_id, last_synced_at = excluded.last_synced_at
           RETURNING id`,
        )
        .get({
          $project: project,
          $number: pr.number,
          $head: pr.head,
          $title: pr.title,
          $state: pr.state,
          $draft: pr.isDraft ? 1 : 0,
          $url: pr.url,
          $ticket_id: owner.ticket_id,
          $synced: at.now,
        }) as { id: number };

      const about = { actor: at.actor, project, ticket_id: owner.ticket_id, workspace_uid: owner.workspace_uid };
      const which = { number: pr.number, url: pr.url };
      const facts = { ...which, title: pr.title, branch: pr.head };
      const wrote: EventRow[] = [];
      if (!before) wrote.push(appendEvent({ kind: "pr.opened", ...about, data: facts, at: pr.createdAt ?? at.now }));
      if (pr.state === "MERGED" && before?.state !== "MERGED") {
        wrote.push(appendEvent({ kind: "pr.merged", ...about, data: { ...facts, head: pr.headOid }, at: pr.mergedAt ?? at.now }));
      }

      for (const r of arrived ?? []) {
        const submitted = r.submittedAt ?? at.now;
        const had = db.query("SELECT 1 FROM pr_reviews WHERE pull_request_id = ? AND gh_node_id = ?").get(id, r.id) !== null;
        if (had) {
          // A review can be edited or dismissed; a check's failure, once seen, is what it was.
          if (r.state !== FAILED_CHECK) {
            db.run("UPDATE pr_reviews SET state = ?, body = ?, submitted_at = ? WHERE pull_request_id = ? AND gh_node_id = ?", [r.state, r.body, submitted, id, r.id]);
          }
          continue;
        }
        // gh_review_id gets the node id too, as v1 wrote it, so v1 still dedupes on it after a rollback (0011).
        db.run(
          "INSERT INTO pr_reviews (pull_request_id, gh_review_id, gh_node_id, author, state, body, submitted_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
          [id, r.id, r.id, r.author, r.state, r.body, submitted],
        );
        // A review first seen dismissed asks nothing of him.
        if (r.state === "DISMISSED") continue;
        const check = r.state === FAILED_CHECK ? { check: r.author } : {};
        wrote.push(appendEvent({ kind: "review.arrived", ...about, data: { ...which, review: r.id, reviewer: r.author, state: r.state, ...check }, at: submitted }));
      }
      return wrote;
    })
    .immediate();
}

/** The pull requests stored as open on any of `ws`'s branches. */
const storedOpenOn = (ws: Pick<Workspace, "uid" | "project">): StoredPR[] => workspaceRepos(ws).flatMap((r) => storedOpen(r.project, r.branch));

/** A pull request stored as merged, as its pr.merged tells it: when it merged, and the commit it merged from (null when gh didn't say). */
interface StoredMerge {
  project: string;
  number: number;
  state: "MERGED";
  closedAt: number;
  headOid: string | null;
}

/**
 * The pull requests stored as merged with a head of `branch` in `project`.
 * One with no pr.merged (a row v1 stored) is left out: when it merged, so
 * whose it was, and what it held can't be told.
 */
const storedMerged = (project: string, branch: string): StoredMerge[] =>
  getDb()
    .query(
      `SELECT p.project, p.number, p.state, e.at AS closedAt, json_extract(e.data, '$.head') AS headOid
       FROM pull_requests p JOIN events e ON e.kind = 'pr.merged' AND e.project = p.project AND json_extract(e.data, '$.number') = p.number
       WHERE p.project = ? AND p.head_branch = ? AND p.state = 'MERGED'`,
    )
    .all(project, branch) as StoredMerge[];

/**
 * Whether `ws` is finished, by what is stored of GitHub and what git says
 * now, never gh: none of its pull requests stored as open, one stored as
 * merged since it was made (merged.ts unmergedBy; workspace-prs.ts
 * belongsTo: what an earlier workspace on its branch name merged is none of
 * its own), and each repo's head in what merged by the press's own rule
 * (workspace-remove.ts mergedHeads): in the head of one of that repo's
 * merged pull requests, or in its base on origin. A repo with commits
 * since, or with no merged pull request holding its head, or one git can't
 * tell, leaves it unfinished. Whether its workspace.ready is written yet
 * doesn't matter.
 */
export async function workspaceFinished(ws: Pick<Workspace, "uid" | "project" | "branch" | "created_at">): Promise<boolean> {
  const madeAt = madeAtOf(ws);
  const merged = workspaceRepos(ws)
    .flatMap((r) => storedMerged(r.project, r.branch))
    .filter((p) => belongsTo(p, madeAt));
  if (unmergedBy(ws, [...storedOpenOn(ws), ...merged]) !== null) return false;
  return "heads" in (await mergedHeads(ws, merged.map((p) => ({ project: p.project, pr: p }))));
}

/**
 * What the sync writes of whether `ws` is merged (merged.ts), from its pull
 * requests as gh gave them now (`mine`; null when gh wasn't asked, or
 * couldn't answer for every repo). Only a workspace on this machine, its
 * folder there, is looked at; one elsewhere is never judged.
 *
 * While its merged line stands, by what is local alone, gh answering or
 * not: workspace.unready once a repo of it has commits since that
 * workspace.ready (merged.ts sinceMerged), or a pull request stored as open
 * is on it (one reopened, which no pr.opened tells). The line goes, and a
 * later pass judges it afresh. What git can't say ends nothing: the press
 * asks it all again.
 *
 * Otherwise, with gh's whole answer, workspace.ready when the press's own
 * judgment finds it merged and nothing in it unsaved (workspace-remove.ts
 * judgeMerged, with this answer for GitHub's) and no pull request is stored
 * as open on its branches: the rows, not only this answer, since an
 * answer older than the one they hold changed nothing. It records each
 * repo's head, which a commit since is told against without gh. It is
 * written of the workspace that was judged: not if, while git was asked,
 * that one was removed or made again in its folder, a run began in it, or
 * another pass wrote its line. Nothing is written once `signal` has
 * stopped the pass (devhq stopping): what it read since may be cut short.
 */
export async function recordReadiness(ws: Workspace, mine: readonly RepoPR[] | null, at: { actor: Actor; now: number }, signal?: AbortSignal): Promise<EventRow | null> {
  if (ws.machine !== null || !existsSync(ws.dir)) return null;
  const about = { actor: at.actor, project: ws.project, ticket_id: ws.ticket_id, workspace_uid: ws.uid, at: at.now };
  const db = getDb();
  const standing = standingLine(ws);
  if (standing) {
    const open = storedOpenOn(ws);
    const why = (await sinceMerged(ws, recordedHeads(standing), { signal })) ?? (open.length > 0 ? pullRequestsOpen(ws, open) : null);
    if (why === null || signal?.aborted) return null;
    return db
      .transaction((): EventRow | null =>
        standingLine(ws)?.id === standing.id ? appendEvent({ kind: "workspace.unready", ...about, data: { branch: ws.branch, dir: ws.dir, ready: standing.id, why } }) : null,
      )
      .immediate();
  }
  if (mine === null || storedOpenOn(ws).length > 0) return null;
  const made = madeOf(ws);
  const judged = await judgeMerged(ws, mine, { signal });
  if ("refused" in judged || signal?.aborted) return null;
  const same = () => {
    const now = getWorkspaceByUid(ws.uid);
    return now !== null && now.removed_at === null && now.dir === ws.dir && madeOf(ws) === made && liveRunOfWorkspace(ws.uid) === null;
  };
  const prs = mine.filter((m) => m.pr.state === "MERGED").map((m) => m.pr.number);
  return db
    .transaction((): EventRow | null =>
      same() && standingLine(ws) === null && storedOpenOn(ws).length === 0
        ? appendEvent({ kind: "workspace.ready", ...about, data: { branch: ws.branch, dir: ws.dir, prs, heads: judged.heads } })
        : null,
    )
    .immediate();
}

// ── Reads ─────────────────────────────────────────────────────────────────────

/**
 * A GitHub pull request's address, the only kind devhq redirects to as one:
 * devhq's own rows hold what gh reported, and a row is still a file on disk.
 */
const PULL_REQUEST_URL = /^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/pull\/\d+$/;
export const isPullRequestUrl = (url: string): boolean => PULL_REQUEST_URL.test(url);

export function getStoredPRs(projectName?: string): StoredPR[] {
  const db = getDb();
  const where = projectName ? " WHERE project = $project" : "";
  const stmt = db.prepare(`SELECT * FROM pull_requests${where} ORDER BY number DESC`);
  const rows = (projectName ? stmt.all({ $project: projectName }) : stmt.all()) as Record<string, unknown>[];
  return rows.map(rowToPR);
}

/**
 * A ticket's pull requests, newest first. Its workspace's repos may be of
 * other projects than its own, so it is asked by ticket, not by project.
 */
export function prsOfTicket(ticketId: number): StoredPR[] {
  return (getDb().query("SELECT * FROM pull_requests WHERE ticket_id = ? ORDER BY number DESC").all(ticketId) as Record<string, unknown>[]).map(rowToPR);
}

export function getReviews(pullRequestId: number): StoredReview[] {
  const db = getDb();
  const rows = db
    .prepare(
      "SELECT * FROM pr_reviews WHERE pull_request_id = $id ORDER BY submitted_at ASC",
    )
    .all({ $id: pullRequestId }) as Record<string, unknown>[];
  return rows.map(rowToReview);
}

/**
 * Reviews on a ticket's pull requests, every one of them (its workspace's
 * repos may be several projects'), that he hasn't acknowledged yet; with
 * `reviewId` (GitHub's node id), only that one, in whichever it is on.
 */
export function getUnacknowledgedReviewsForTicket(
  ticketId: number,
  reviewId?: string,
): StoredReview[] {
  return prsOfTicket(ticketId)
    .flatMap((pr) => getReviews(pr.id))
    .filter((r) => r.acknowledged_at === null && (reviewId === undefined || r.gh_node_id === reviewId));
}

/**
 * Stamp reviews acknowledged and nothing else: he takes them to the agent's
 * chat himself (v2's Review card), so nothing is written or typed anywhere.
 * Already acknowledged ones keep their stamp. Returns how many it stamped.
 */
export function markReviewsAcknowledged(ids: readonly number[], at: number): number {
  if (ids.length === 0) return 0;
  return getDb().run(
    `UPDATE pr_reviews SET acknowledged_at = ? WHERE acknowledged_at IS NULL AND id IN (${ids.map(() => "?").join(", ")})`,
    [at, ...ids],
  ).changes;
}

// ── Internal row mapping ──────────────────────────────────────────────────────

function rowToPR(r: Record<string, unknown>): StoredPR {
  return {
    id: r.id as number,
    project: r.project as string,
    number: r.number as number,
    head_branch: r.head_branch as string,
    title: r.title as string,
    state: r.state as string,
    is_draft: Boolean(r.is_draft),
    url: r.url as string,
    ticket_id: (r.ticket_id as number | null) ?? null,
    last_synced_at: r.last_synced_at as number,
  };
}

function rowToReview(r: Record<string, unknown>): StoredReview {
  return {
    id: r.id as number,
    pull_request_id: r.pull_request_id as number,
    gh_node_id: (r.gh_node_id as string | null) ?? null,
    author: r.author as string,
    state: r.state as string,
    body: r.body as string,
    submitted_at: r.submitted_at as number,
    acknowledged_at: (r.acknowledged_at as number | null) ?? null,
  };
}
