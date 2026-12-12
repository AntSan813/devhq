/**
 * A fake GitHub behind the GhRunner seam (core/pr.ts), for in-process tests
 * of the sync and the poller: what each branch's pull requests are, what
 * arrived on each, the GraphQL budget, and every call it was asked. A test
 * changes what GitHub says by changing these between two syncs.
 */
import type { GhResult, GhRunner } from "../src/core/pr";

export const iso = (at: number) => new Date(at).toISOString();
const ok = (json: unknown): GhResult => ({ exitCode: 0, stdout: JSON.stringify(json), stderr: "" });

export interface RawPR {
  number: number;
  title: string;
  state: "OPEN" | "MERGED" | "CLOSED";
  url: string;
  headRefName: string;
  /** Its head branch's commit on GitHub: what merged, for a merged one. */
  headRefOid: string | null;
  headRepository: { id?: string; name: string } | null;
  headRepositoryOwner: { login: string } | null;
  isCrossRepository: boolean;
  isDraft: boolean;
  createdAt: string;
  mergedAt: string | null;
  closedAt: string | null;
}

export interface FakeGitHub {
  /** Every pull request; one with `repo` is only in the repo gh runs in there (gh finds its repo from its folder). */
  prs: (RawPR & { repo?: string })[];
  /** By pull request number, or `<repo folder>#<number>` for one repo's: what `gh pr view --json reviews,statusCheckRollup` gives. */
  activity: Map<number | string, { reviews?: unknown[]; statusCheckRollup?: unknown[] }>;
  /** What `gh repo view <owner/name>` says each is now (a rename), or how it fails; one not here is itself, its id `R_<owner/name>`. */
  repos: Map<string, { id: string; nameWithOwner: string } | GhResult>;
  /** What `gh api rate_limit` says of the GraphQL budget (reset in epoch seconds). */
  budget: { limit: number; remaining: number; reset: number };
  /** When set, every call answers this (but `gh api rate_limit`, when `refuseBudget` is false). */
  refuse: GhResult | null;
  refuseBudget: boolean;
  calls: { args: string[]; cwd: string }[];
  gh: GhRunner;
}

export function fakeGitHub(): FakeGitHub {
  const hub: FakeGitHub = {
    prs: [],
    activity: new Map(),
    repos: new Map(),
    budget: { limit: 5000, remaining: 5000, reset: 2_000_000_000 },
    refuse: null,
    refuseBudget: true,
    calls: [],
    gh: async (args, cwd) => {
      hub.calls.push({ args, cwd });
      const budget = args[0] === "api" && args[1] === "rate_limit";
      if (hub.refuse && (!budget || hub.refuseBudget)) return hub.refuse;
      if (budget) return ok({ resources: { graphql: hub.budget } });
      if (args[0] === "repo" && args[1] === "view") {
        const known = hub.repos.get(args[2]) ?? { id: `R_${args[2]}`, nameWithOwner: args[2] };
        return "exitCode" in known ? known : ok(known);
      }
      if (args[0] === "pr" && args[1] === "list") {
        const head = args[args.indexOf("--head") + 1];
        const limit = args.includes("--limit") ? Number(args[args.indexOf("--limit") + 1]) : 30;
        // As gh lists them: the newest first, as many as --limit asks for (its default is 30).
        const found = hub.prs.filter((p) => p.headRefName === head && (p.repo === undefined || p.repo === cwd));
        const newest = [...found].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt) || b.number - a.number).slice(0, limit);
        return ok(newest.map(({ repo: _, ...pr }) => pr));
      }
      if (args[0] === "pr" && args[1] === "view") {
        const n = Number(args[2]);
        const activity = { reviews: [], statusCheckRollup: [], ...(hub.activity.get(`${cwd}#${n}`) ?? hub.activity.get(n)) };
        // Asked for the pull request itself too (its number among the fields): one in the repo gh runs in.
        if (!(args[args.indexOf("--json") + 1] ?? "").split(",").includes("number")) return ok(activity);
        const pr = hub.prs.find((p) => p.number === n && (p.repo === undefined || p.repo === cwd));
        if (!pr) return { exitCode: 1, stdout: "", stderr: `GraphQL: Could not resolve to a PullRequest with the number of ${n}. (repository.pullRequest)` };
        const { repo: _, ...raw } = pr;
        return ok({ ...raw, ...activity });
      }
      return { exitCode: 1, stdout: "", stderr: `fake GitHub: no answer for gh ${args.join(" ")}` };
    },
  };
  return hub;
}

/** A pull request on `branch`, opened a minute from now (so after any workspace a test made). */
export function rawPR(number: number, branch: string, state: RawPR["state"] = "OPEN", o: Partial<RawPR> = {}): RawPR {
  const opened = Date.now() + 60_000;
  return {
    number,
    title: `PR ${number}`,
    state,
    url: `https://github.com/acme/app/pull/${number}`,
    headRefName: branch,
    headRefOid: null,
    headRepository: { name: "app" },
    headRepositoryOwner: { login: "acme" },
    isCrossRepository: false,
    isDraft: false,
    createdAt: iso(opened),
    mergedAt: state === "MERGED" ? iso(opened + 60_000) : null,
    closedAt: state === "OPEN" ? null : iso(opened + 60_000),
    ...o,
  };
}

/** The same branch name in a stranger's fork, opened against the same repository. */
export const forkPR = (number: number, branch: string, state: RawPR["state"] = "OPEN"): RawPR =>
  rawPR(number, branch, state, { headRepository: { name: "app" }, headRepositoryOwner: { login: "stranger" }, isCrossRepository: true, url: `https://github.com/acme/app/pull/${number}` });

/** A submitted review, as gh gives it. */
export const review = (id: string, author: string, body: string, state = "COMMENTED") => ({
  id,
  author: { login: author },
  state,
  body,
  submittedAt: iso(Date.now() + 120_000),
});

/**
 * The fake's pull request `number`, moved to `state` (merged or closed a
 * moment after it opened), its head then `headRefOid` when given: what a
 * merge took.
 */
export function movePR(hub: FakeGitHub, number: number, state: RawPR["state"], headRefOid?: string): void {
  const pr = hub.prs.find((p) => p.number === number);
  if (!pr) throw new Error(`no pull request ${number}`);
  const at = iso(Date.now() + 180_000);
  Object.assign(pr, { state, mergedAt: state === "MERGED" ? at : null, closedAt: state === "OPEN" ? null : at }, headRefOid === undefined ? {} : { headRefOid });
}
