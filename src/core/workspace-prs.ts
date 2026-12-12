/**
 * Which pull requests are a workspace's, as gh lists them: what the sync
 * records (pr-sync.ts) and what a merged line's press asks of GitHub now
 * (workspace-remove.ts), counted the one way.
 *
 * `gh pr list --head <branch>` matches a branch name in any fork, so only
 * those whose head is the project's own repository count (pr.ts
 * headIsOwn): its origin as GitHub has it now, asked of gh once a day
 * (`gh repo view`, which follows a rename, so an origin still written with
 * the old name finds its own pull requests). Which that is stays unknown
 * when git can't read the origin or gh can't say: the repo is never judged
 * by a guess. And a branch name can be used again: what an earlier
 * workspace on it merged is no pull request of this one (belongsTo).
 */
import { existsSync } from "fs";
import { getDb } from "./db";
import { branchPRs, defaultGhRunner, headIsOwn, LIST_LIMIT, repoIdentity, repoOfRemote, type BranchPR, type GhAnswer, type GhRunner, type GhTrouble, type OwnRepo, type RepoIdentity } from "./pr";
import { runBounded } from "./run-bounded";
import { workspaceRepos, type Workspace, type WorkspaceRepo } from "./workspaces";

/** A pull request of a workspace, and the project whose repo it is in. */
export interface RepoPR {
  project: string;
  pr: BranchPR;
}

/**
 * Whether a pull request on one of a workspace's branches is the
 * workspace's: open, or closed since the workspace was made. A branch name
 * can be used again, and what an earlier workspace on it merged is no
 * pull request of this one.
 */
export function belongsTo(pr: Pick<BranchPR, "state" | "closedAt">, madeAt: number | null): boolean {
  return pr.state === "OPEN" || madeAt === null || pr.closedAt === null || pr.closedAt >= madeAt;
}

/** When `ws` was made, epoch ms, for belongsTo; null when its row doesn't say. */
export function madeAtOf(ws: Pick<Workspace, "created_at">): number | null {
  const parsed = Date.parse(ws.created_at);
  return Number.isFinite(parsed) ? parsed : null;
}

/** The checkout to ask gh in: the repo's main checkout, else its project's. */
export function repoDirOf(repo: Pick<WorkspaceRepo, "repo_path" | "project">): string | null {
  if (existsSync(repo.repo_path)) return repo.repo_path;
  const registered = (getDb().query("SELECT repo FROM projects WHERE name = ?").get(repo.project) as { repo: string } | null)?.repo;
  return registered && existsSync(registered) ? registered : null;
}

/** The most a git call that reads a repo's origin or refs may take. */
export const GIT_TIMEOUT_MS = 10_000;

/** How long GitHub's word on which repository an origin is holds: a rename is rare, and a day late is soon enough. */
export const IDENTITY_TTL_MS = 24 * 60 * 60_000;

/** What gh said each origin (`owner/name`) is, and when it was asked: kept a day (IDENTITY_TTL_MS). */
const identities = new Map<string, { repo: RepoIdentity; at: number }>();

/**
 * The project's own repository, as the checkout at `dir` names it in its
 * origin (pr.ts OwnRepo): GitHub's, asked of gh once a day; local for an
 * origin that is a folder, or none. Trouble when it can't be told: git
 * couldn't read the origin, gh couldn't say, or the origin is another
 * host's than GitHub's (unknown: nothing to ask).
 */
export async function ownRepo(dir: string, gh: GhRunner, now: number, signal?: AbortSignal): Promise<{ own: OwnRepo } | { trouble: GhTrouble }> {
  const r = await runBounded(["git", "-C", dir, "config", "--get", "remote.origin.url"], { timeoutMs: GIT_TIMEOUT_MS, env: process.env, signal });
  // git config says 1, and nothing, for a key that isn't set: no origin.
  if (r.exitCode === 1 && r.stopped === null && r.stderr.trim() === "") return { own: { kind: "local" } };
  if (r.exitCode !== 0 || r.stopped !== null) return { trouble: { kind: "failed", why: `git couldn't read ${dir}'s origin, so which repository is its own can't be told: ${r.stderr.trim() || `git exited ${r.exitCode}`}` } };
  const remote = repoOfRemote(r.stdout);
  if (remote === null) return { own: { kind: "local" } };
  if (remote.host !== "github.com") return { trouble: { kind: "unknown", why: `its origin is on ${remote.host}, not GitHub` } };
  const name = `${remote.owner}/${remote.name}`;
  const kept = identities.get(name);
  if (kept && now - kept.at < IDENTITY_TTL_MS) return { own: { kind: "github", repo: kept.repo } };
  const asked = await repoIdentity(name, gh, signal);
  if ("trouble" in asked) return { trouble: asked.trouble.kind === "failed" || asked.trouble.kind === "unknown" ? { kind: "failed", why: `gh couldn't say which repository ${name} is: ${asked.trouble.why}` } : asked.trouble };
  identities.set(name, { repo: asked.value, at: now });
  return { own: { kind: "github", repo: asked.value } };
}

/** One repo's branch as gh lists its pull requests (the newest LIST_LIMIT, any fork's), with the checkout gh was asked in and whose repository is its own. */
export interface BranchListing {
  dir: string;
  own: OwnRepo;
  listed: BranchPR[];
}

/** Ask gh for `repo`'s branch's pull requests: trouble when its repo isn't on this machine, or which is its own or what it lists can't be told. */
export async function listBranch(repo: WorkspaceRepo, gh: GhRunner, now: number, signal?: AbortSignal): Promise<GhAnswer<BranchListing>> {
  const dir = repoDirOf(repo);
  if (!dir) return { trouble: { kind: "unknown", why: `the ${repo.project} repo isn't on this machine` } };
  const whose = await ownRepo(dir, gh, now, signal);
  if ("trouble" in whose) return whose;
  const listed = await branchPRs(dir, repo.branch, gh, signal);
  return "trouble" in listed ? listed : { value: { dir, own: whose.own, listed: listed.value } };
}

/** Why a list LIST_LIMIT long can't be taken as all of a branch's pull requests. */
export const listCut = (branch: string): GhTrouble => ({
  kind: "unknown",
  why: `gh lists only the newest ${LIST_LIMIT} pull requests on ${branch}, so whether an older one is open can't be told`,
});

/**
 * `ws`'s pull requests on each of its repos' branches, as gh lists them
 * now, nothing stored: what a merged line's press judges by
 * (workspace-remove.ts). Trouble when any repo's can't all be told: gh
 * failing, its repo not on this machine, or a list cut at LIST_LIMIT,
 * which can't say that none is open.
 */
export async function workspacePRsNow(ws: Workspace, gh: GhRunner = defaultGhRunner, signal?: AbortSignal): Promise<GhAnswer<RepoPR[]>> {
  const madeAt = madeAtOf(ws);
  const prs: RepoPR[] = [];
  for (const repo of workspaceRepos(ws)) {
    const asked = await listBranch(repo, gh, Date.now(), signal);
    if ("trouble" in asked) return asked;
    if (asked.value.listed.length >= LIST_LIMIT) return { trouble: listCut(repo.branch) };
    const { own, listed } = asked.value;
    prs.push(...listed.filter((pr) => headIsOwn(pr, own) && belongsTo(pr, madeAt)).map((pr) => ({ project: repo.project, pr })));
  }
  return { value: prs };
}
