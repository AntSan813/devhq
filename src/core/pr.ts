/**
 * The GitHub adapter: every `gh` call devhq makes, and what its answers
 * mean. The daemon's poller (daemon/poller.ts) and `devhq pr sync` call
 * it (design §3: GitHub is polled by the daemon); a page's request only
 * through Tidy's Remove it, which asks whether the workspace is merged
 * just before it removes it (workspace-remove.ts).
 *
 * Every call goes through an injectable GhRunner, so the suite never runs a
 * real gh. A call that fails says how (GhTrouble): gh isn't installed,
 * isn't logged in, GitHub's rate limit stopped it, or something else. The
 * caller can then say so and wait, and never takes a failure for "no pull
 * request".
 */
import { existsSync } from "fs";
import { runBounded } from "./run-bounded";

export type PrState = "OPEN" | "MERGED" | "CLOSED";

/** A pull request whose head is a given branch, as `gh pr list` gives it. */
export interface BranchPR {
  number: number;
  title: string;
  state: PrState;
  url: string;
  head: string;
  /** Its head branch's commit as GitHub has it (what merged, for a merged one); null when gh didn't say. */
  headOid: string | null;
  /** The repository its head branch is in: GitHub's node id for it (null when gh gave none), owner and name; null when gh didn't say (its fork deleted). */
  headRepo: { id: string | null; owner: string; name: string } | null;
  /** Whether its head is in another repository than its base: a fork's. */
  crossRepository: boolean;
  isDraft: boolean;
  /** Epoch ms; null when gh didn't say. */
  createdAt: number | null;
  /** Epoch ms; null unless merged. */
  mergedAt: number | null;
  /** When it merged or closed, epoch ms; null while it is open. */
  closedAt: number | null;
}

/**
 * The state a failed check is stored under, beside the reviews: the Review
 * card is about either (ui-spec W5), and he acknowledges both the same way.
 */
export const FAILED_CHECK = "CHECK_FAILED";

/** What arrived on a pull request for him to read: a submitted review, or a failed check. */
export interface Review {
  /** A review's GraphQL node id (e.g. `PRR_kwDO…`); a failed check's `check:<name>:<when it ran>`. Stable, used for dedupe. */
  id: string;
  /** The reviewer's login; a failed check's name. */
  author: string;
  state: "APPROVED" | "CHANGES_REQUESTED" | "COMMENTED" | "DISMISSED" | typeof FAILED_CHECK;
  body: string;
  /** Epoch ms; null for a check that gave no time. */
  submittedAt: number | null;
}

/** GitHub's GraphQL budget, which `gh pr list` and `gh pr view` spend. */
export interface RateLimit {
  limit: number;
  remaining: number;
  /** When the budget refills, epoch ms. */
  resetAt: number;
}

// ── gh runner seam ────────────────────────────────────────────────────────────

export interface GhResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

/** Run a `gh` argv in `cwd`, stopping it if `signal` aborts. Injectable so tests run offline. */
export type GhRunner = (args: string[], cwd: string, signal?: AbortSignal) => Promise<GhResult>;

/** The exit code a shell gives a command it can't find, which is what a missing gh is here too. */
export const GH_MISSING = 127;

/** The most one gh call may take: one that hangs (a network that drops packets) never holds up the watcher. */
export const GH_TIMEOUT_MS = 60_000;

export const defaultGhRunner: GhRunner = async (args, cwd, signal) => {
  // process.env's PATH, as it is now (the suite's stand-in gh, tests/setup.ts):
  // a spawn without env would use the PATH this process started with.
  if (!Bun.which("gh", { PATH: process.env.PATH ?? "" })) {
    return { exitCode: GH_MISSING, stdout: "", stderr: "gh isn't on the PATH" };
  }
  // A missing folder would fail the spawn the way a missing gh does.
  if (!existsSync(cwd)) return { exitCode: 1, stdout: "", stderr: `${cwd} doesn't exist` };
  const { exitCode, stdout, stderr } = await runBounded(["gh", ...args], { cwd, env: process.env, timeoutMs: GH_TIMEOUT_MS, signal });
  return { exitCode, stdout, stderr };
};

// ── What a failure means ──────────────────────────────────────────────────────

export interface GhTrouble {
  /**
   * missing: no gh here. unauthenticated: gh isn't logged in. rate-limited:
   * GitHub refused for the rate limit (the budget, or a secondary limit).
   * failed: a gh call failed otherwise (GitHub not answering, a server
   * error), or which repository is the project's own couldn't be told: a
   * round with one hasn't had GitHub's answer. unknown: what devhq can't
   * tell for a reason that isn't GitHub failing: a repo that isn't on
   * GitHub, or isn't on this machine, a list cut at its limit.
   */
  kind: "missing" | "unauthenticated" | "rate-limited" | "failed" | "unknown";
  why: string;
}

/** The first line gh wrote on stderr, which is its reason. */
const reasonOf = (r: GhResult): string => r.stderr.split("\n").map((l) => l.trim()).find((l) => l !== "") ?? `gh exited ${r.exitCode}`;

/**
 * What a gh call's failure means; null when it succeeded. gh exits 4 when
 * it needs a login, and says "rate limit" whichever limit stopped it
 * ("API rate limit exceeded", "You have exceeded a secondary rate limit").
 */
export function troubleOf(r: GhResult): GhTrouble | null {
  if (r.exitCode === 0) return null;
  const why = reasonOf(r);
  if (r.exitCode === GH_MISSING) return { kind: "missing", why };
  // Its folder's remotes name no GitHub repository: nothing of GitHub's failed, whatever gh suggests after (gh auth login).
  if (/none of the git remotes configured for this repository point to a known GitHub host/i.test(r.stderr)) return { kind: "unknown", why };
  if (/rate limit|abuse detection/i.test(r.stderr)) return { kind: "rate-limited", why };
  if (r.exitCode === 4 || /gh auth login|not logged in/i.test(r.stderr)) return { kind: "unauthenticated", why };
  return { kind: "failed", why };
}

/** A gh answer: what it said, or why it said nothing. */
export type GhAnswer<T> = { value: T } | { trouble: GhTrouble };

async function ask<T>(gh: GhRunner, args: string[], cwd: string, parse: (stdout: string) => T, signal?: AbortSignal): Promise<GhAnswer<T>> {
  const r = await gh(args, cwd, signal);
  const trouble = troubleOf(r);
  if (trouble) return { trouble };
  try {
    return { value: parse(r.stdout) };
  } catch (err) {
    return { trouble: { kind: "failed", why: `gh ${args.slice(0, 2).join(" ")}'s answer didn't read: ${err instanceof Error ? err.message : String(err)}` } };
  }
}

const time = (iso: string | null | undefined): number | null => {
  const t = iso ? Date.parse(iso) : NaN;
  return Number.isFinite(t) && t > 0 ? t : null;
};

// ── The calls ─────────────────────────────────────────────────────────────────

/** What devhq asks of a pull request: its head's repository too, since a branch name alone is anyone's (a fork's PR). */
const PR_FIELDS = "number,title,state,url,headRefName,headRefOid,headRepository,headRepositoryOwner,isCrossRepository,isDraft,createdAt,mergedAt,closedAt";

/**
 * The most pull requests one branch's list asks for. gh gives the newest
 * first and stops there, so a list this long may leave older ones out: it
 * can't say a branch has no open pull request (pr-sync.ts).
 */
export const LIST_LIMIT = 100;

/** The pull requests whose head is a branch called `branch`, open or not, in the repo at `repo`: the newest LIST_LIMIT, from any fork. */
export function branchPRs(repo: string, branch: string, gh: GhRunner = defaultGhRunner, signal?: AbortSignal): Promise<GhAnswer<BranchPR[]>> {
  return ask(gh, ["pr", "list", "--head", branch, "--state", "all", "--limit", String(LIST_LIMIT), "--json", PR_FIELDS], repo, parseBranchPRs, signal);
}

/** The reviews and failed checks on pull request `number`. */
export function prActivity(repo: string, number: number, gh: GhRunner = defaultGhRunner, signal?: AbortSignal): Promise<GhAnswer<Review[]>> {
  return ask(gh, ["pr", "view", String(number), "--json", "reviews,statusCheckRollup"], repo, parseActivity, signal);
}

/** Pull request `number` itself, and what arrived on it: for one devhq has stored as open that no branch's list answered for. */
export function prOf(repo: string, number: number, gh: GhRunner = defaultGhRunner, signal?: AbortSignal): Promise<GhAnswer<{ pr: BranchPR; activity: Review[] }>> {
  return ask(gh, ["pr", "view", String(number), "--json", `${PR_FIELDS},reviews,statusCheckRollup`], repo, (out) => ({ pr: prFrom(JSON.parse(out) as RawPR), activity: parseActivity(out) }), signal);
}

/** A repository as GitHub has it now: its node id and canonical owner/name, which a rename changes and the old name, as an origin may still say it, leads to. */
export interface RepoIdentity {
  id: string;
  nameWithOwner: string;
}

/** `owner/name` (as a remote names it) as GitHub has it now: gh follows a rename. */
export function repoIdentity(ownerName: string, gh: GhRunner = defaultGhRunner, signal?: AbortSignal): Promise<GhAnswer<RepoIdentity>> {
  return ask(gh, ["repo", "view", ownerName, "--json", "nameWithOwner,id"], "/", parseIdentity, signal);
}

/** GitHub's GraphQL budget now. Asking costs none of it. */
export function rateLimit(gh: GhRunner = defaultGhRunner, signal?: AbortSignal): Promise<GhAnswer<RateLimit>> {
  // No repo is needed, so any folder that exists will do.
  return ask(gh, ["api", "rate_limit"], "/", parseRateLimit, signal);
}

// ── Parsing (pure, exported for tests) ────────────────────────────────────────

interface RawPR {
  number: number;
  title: string;
  state: PrState;
  url: string;
  headRefName: string;
  headRefOid?: string | null;
  headRepository?: { id?: string; name?: string } | null;
  headRepositoryOwner?: { login?: string } | null;
  isCrossRepository?: boolean;
  isDraft?: boolean;
  createdAt?: string;
  mergedAt?: string | null;
  closedAt?: string | null;
}

function prFrom(r: RawPR): BranchPR {
  const owner = r.headRepositoryOwner?.login;
  const name = r.headRepository?.name;
  return {
    number: r.number,
    title: r.title,
    state: r.state,
    url: r.url,
    head: r.headRefName,
    headOid: typeof r.headRefOid === "string" && r.headRefOid !== "" ? r.headRefOid : null,
    headRepo: owner && name ? { id: r.headRepository?.id ?? null, owner, name } : null,
    crossRepository: r.isCrossRepository === true,
    isDraft: r.isDraft === true,
    createdAt: time(r.createdAt),
    mergedAt: time(r.mergedAt),
    closedAt: time(r.closedAt) ?? time(r.mergedAt),
  };
}

export function parseBranchPRs(stdout: string): BranchPR[] {
  return (JSON.parse(stdout) as RawPR[]).map(prFrom);
}

/** A repository, as host, owner and name, from a git remote's address (`git@github.com:acme/app.git`, `https://github.com/acme/app`); null for a local path, which names no host. */
export function repoOfRemote(url: string): { host: string; owner: string; name: string } | null {
  const u = url.trim();
  const m = /^(?:[a-z+]+:\/\/(?:[^@/]+@)?([^/:]+)(?::\d+)?\/|[^@/:]+@([^:/]+):)(.+?)\/([^/]+?)(?:\.git)?\/?$/i.exec(u);
  if (!m) return null;
  const owner = m[3].split("/").at(-1)!;
  return owner && m[4] ? { host: (m[1] ?? m[2]).toLowerCase(), owner, name: m[4] } : null;
}

export function parseIdentity(stdout: string): RepoIdentity {
  const r = JSON.parse(stdout) as { id?: unknown; nameWithOwner?: unknown };
  if (typeof r.id !== "string" || typeof r.nameWithOwner !== "string") throw new Error("no id and nameWithOwner in it");
  return { id: r.id, nameWithOwner: r.nameWithOwner };
}

/**
 * Whose a project's pull requests are: its own repository on GitHub (its
 * origin, as GitHub has it now), or, for an origin that is a folder on this
 * disk (as the suite's are) or none, the repository a pull request targets.
 */
export type OwnRepo = { kind: "github"; repo: RepoIdentity } | { kind: "local" };

/**
 * Whether a pull request's head is the project's own repository: the same
 * repository by GitHub's id, or by its canonical name in any case (gh gave
 * no id). A head named by an old name never matches, as GitHub answers
 * with the new one. With a local origin, a pull request is its own when
 * its head is in the repository it targets.
 */
export function headIsOwn(pr: Pick<BranchPR, "headRepo" | "crossRepository">, own: OwnRepo): boolean {
  if (own.kind === "local") return !pr.crossRepository;
  const head = pr.headRepo;
  if (head === null) return false;
  if (head.id !== null) return head.id === own.repo.id;
  return `${head.owner}/${head.name}`.toLowerCase() === own.repo.nameWithOwner.toLowerCase();
}

interface RawReview {
  id?: string | number;
  author?: { login?: string };
  state: string;
  body?: string;
  submittedAt?: string;
}

/** A check run or a commit status, as statusCheckRollup gives either. */
interface RawCheck {
  __typename?: string;
  name?: string;
  workflowName?: string;
  conclusion?: string | null;
  completedAt?: string | null;
  startedAt?: string | null;
  context?: string;
  state?: string;
  createdAt?: string | null;
}

/**
 * What each failing outcome is called on the card. A cancelled, skipped or
 * neutral check isn't a failure: a new push cancels the run before it.
 */
const FAILED: Readonly<Record<string, string>> = {
  FAILURE: "failed",
  TIMED_OUT: "timed out",
  STARTUP_FAILURE: "failed to start",
  ACTION_REQUIRED: "needs action",
  ERROR: "errored",
};

/**
 * A pull request's reviews and failed checks. A review not yet submitted
 * (PENDING) is dropped: it has no submittedAt and asks nothing. So is one
 * with no id, which couldn't be told from the next or acknowledged alone.
 */
export function parseActivity(stdout: string): Review[] {
  const parsed = JSON.parse(stdout) as { reviews?: RawReview[]; statusCheckRollup?: RawCheck[] };
  const reviews: Review[] = (parsed.reviews ?? [])
    .filter((r) => r.state !== "PENDING" && r.submittedAt && r.id != null && String(r.id) !== "")
    .map((r) => ({
      id: String(r.id),
      author: r.author?.login ?? "unknown",
      state: r.state as Review["state"],
      body: r.body ?? "",
      submittedAt: time(r.submittedAt),
    }));
  const checks: Review[] = (parsed.statusCheckRollup ?? []).flatMap((c) => {
    // A check run's outcome is its conclusion; a commit status's, its state.
    const outcome = (c.__typename === "StatusContext" ? c.state : c.conclusion) ?? "";
    const word = FAILED[outcome];
    if (!word) return [];
    const name = c.name ?? c.context ?? "A check";
    const label = c.workflowName && c.workflowName !== name ? `${c.workflowName} / ${name}` : name;
    const ran = c.completedAt ?? c.startedAt ?? c.createdAt ?? null;
    return [{ id: `check:${label}:${ran ?? ""}`, author: label, state: FAILED_CHECK, body: `${label} ${word}`, submittedAt: time(ran) }];
  });
  return [...reviews, ...checks];
}

export function parseRateLimit(stdout: string): RateLimit {
  const g = (JSON.parse(stdout) as { resources?: { graphql?: { limit?: number; remaining?: number; reset?: number } } }).resources?.graphql;
  if (typeof g?.remaining !== "number" || typeof g.reset !== "number") throw new Error("no graphql budget in it");
  return { limit: g.limit ?? g.remaining, remaining: g.remaining, resetAt: g.reset * 1000 };
}
