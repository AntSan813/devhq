/**
 * The GitHub adapter (core/pr.ts): what devhq asks gh, how it reads the
 * answers, and what a failure means. The calls run the gh stand-in.
 */
import { describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "fs";
import { join } from "path";
import {
  branchPRs,
  defaultGhRunner,
  FAILED_CHECK,
  parseActivity,
  headIsOwn,
  parseBranchPRs,
  parseRateLimit,
  prActivity,
  prOf,
  rateLimit,
  repoOfRemote,
  troubleOf,
} from "../src/core/pr";
import { makeStandins } from "./standins";

/** Run `fn` with gh's environment pointed at `env` (a stand-in set's, or a PATH with no gh). */
async function withEnv<T>(env: Record<string, string>, fn: () => Promise<T>): Promise<T> {
  const before = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
  Object.assign(process.env, env);
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(before)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

describe("parseBranchPRs", () => {
  test("reads gh pr list's JSON: state, draft, its head commit, and when it opened, merged or closed", () => {
    const oid = "4c9fba64f77d0d12ecc3a1f8093e74c8d0afe9f7";
    const prs = parseBranchPRs(
      JSON.stringify([
        { number: 7, title: "Add login", state: "MERGED", url: "https://github.com/x/y/pull/7", headRefName: "login", headRefOid: oid, isDraft: false, createdAt: "2026-11-20T10:00:00Z", mergedAt: "2026-11-21T10:00:00Z", closedAt: "2026-11-21T10:00:00Z" },
        { number: 9, title: "Retry", state: "OPEN", url: "https://github.com/x/y/pull/9", headRefName: "login", isDraft: true, createdAt: "2026-11-22T10:00:00Z", mergedAt: null, closedAt: null },
      ]),
    );
    expect(prs).toEqual([
      { number: 7, title: "Add login", state: "MERGED", url: "https://github.com/x/y/pull/7", head: "login", headOid: oid, headRepo: null, crossRepository: false, isDraft: false, createdAt: Date.parse("2026-11-20T10:00:00Z"), mergedAt: Date.parse("2026-11-21T10:00:00Z"), closedAt: Date.parse("2026-11-21T10:00:00Z") },
      { number: 9, title: "Retry", state: "OPEN", url: "https://github.com/x/y/pull/9", head: "login", headOid: null, headRepo: null, crossRepository: false, isDraft: true, createdAt: Date.parse("2026-11-22T10:00:00Z"), mergedAt: null, closedAt: null },
    ]);
  });

  test("its head's repository, and whether that is a fork's", () => {
    const [own, fork] = parseBranchPRs(
      JSON.stringify([
        { number: 7, title: "a", state: "OPEN", url: "u", headRefName: "feat", headRepository: { id: "R_1", name: "app" }, headRepositoryOwner: { id: "O_1", login: "acme" }, isCrossRepository: false },
        { number: 8, title: "b", state: "OPEN", url: "u", headRefName: "feat", headRepository: { id: "R_2", name: "app" }, headRepositoryOwner: { id: "O_2", login: "stranger" }, isCrossRepository: true },
      ]),
    );
    expect([own.headRepo, own.crossRepository, fork.headRepo, fork.crossRepository]).toEqual([{ id: "R_1", owner: "acme", name: "app" }, false, { id: "R_2", owner: "stranger", name: "app" }, true]);
  });
});

describe("whose pull request it is", () => {
  test("a remote's repository, with its host, from each way git writes one; a folder on this disk names none", () => {
    expect(["git@github.com:acme/app.git", "https://github.com/acme/app", "https://github.com/acme/app.git/", "ssh://git@github.com/acme/app.git", "https://x:tok@github.com/acme/app.git", "ssh://git@GitHub.com:22/acme/app"].map(repoOfRemote)).toEqual(
      Array(6).fill({ host: "github.com", owner: "acme", name: "app" }),
    );
    expect(repoOfRemote("git@gitlab.com:acme/app.git")).toEqual({ host: "gitlab.com", owner: "acme", name: "app" });
    expect(["/tmp/w/app-remote.git", "../app.git", "file:///tmp/app.git"].map(repoOfRemote)).toEqual([null, null, null]);
  });

  const github = (id: string, nameWithOwner: string) => ({ kind: "github" as const, repo: { id, nameWithOwner } });
  const pr = (owner: string | null, cross: boolean, id: string | null = null) => ({ headRepo: owner ? { id, owner, name: "app" } : null, crossRepository: cross });

  test("its head is the project's own repository: by GitHub's id, so a rename keeps it; by its canonical name in any case when gh gave no id", () => {
    // Origin still says acme/app-old; GitHub answers with what it is now (Codex C5).
    const renamed = github("R_app", "acme/app");
    expect(headIsOwn(pr("acme", false, "R_app"), renamed)).toBe(true);
    expect(headIsOwn(pr("acme", false), renamed)).toBe(true);
    expect(headIsOwn(pr("Acme", false), github("R_app", "acme/APP"))).toBe(true);
    expect(headIsOwn(pr("stranger", true, "R_fork"), renamed)).toBe(false);
    expect(headIsOwn(pr("stranger", true), renamed)).toBe(false);
    // His fork is origin, and gh asks the repository it came from: his own pull requests are cross-repository there.
    expect(headIsOwn(pr("acme", true, "R_mine"), github("R_mine", "acme/app"))).toBe(true);
    expect(headIsOwn(pr(null, true), renamed)).toBe(false);
  });

  test("with an origin that is a folder on this disk, a pull request from the repository it targets", () => {
    expect([headIsOwn(pr("acme", false), { kind: "local" }), headIsOwn(pr("stranger", true), { kind: "local" })]).toEqual([true, false]);
  });
});

describe("troubleOf: what a failure means", () => {
  test("missing, logged out, rate-limited, or anything else, with gh's own reason", () => {
    expect(troubleOf({ exitCode: 0, stdout: "[]", stderr: "" })).toBeNull();
    expect(troubleOf({ exitCode: 127, stdout: "", stderr: "gh isn't on the PATH" })).toEqual({ kind: "missing", why: "gh isn't on the PATH" });
    expect(troubleOf({ exitCode: 4, stdout: "", stderr: "To get started with GitHub CLI, please run:  gh auth login\n" })).toMatchObject({ kind: "unauthenticated" });
    expect(troubleOf({ exitCode: 1, stdout: "", stderr: "GraphQL: API rate limit exceeded for user ID 1. (rateLimit)\n" })).toEqual({ kind: "rate-limited", why: "GraphQL: API rate limit exceeded for user ID 1. (rateLimit)" });
    expect(troubleOf({ exitCode: 1, stdout: "", stderr: "You have exceeded a secondary rate limit." })).toMatchObject({ kind: "rate-limited" });
    // A repo that isn't on GitHub is nothing of GitHub's failing, whatever gh suggests after it.
    expect(
      troubleOf({ exitCode: 1, stdout: "", stderr: "none of the git remotes configured for this repository point to a known GitHub host. To tell gh about a new GitHub host, please use `gh auth login`\n" }),
    ).toEqual({
      kind: "unknown",
      why: "none of the git remotes configured for this repository point to a known GitHub host. To tell gh about a new GitHub host, please use `gh auth login`",
    });
    expect(troubleOf({ exitCode: 1, stdout: "", stderr: "HTTP 502: Bad Gateway (https://api.github.com/graphql)\n" })).toEqual({ kind: "failed", why: "HTTP 502: Bad Gateway (https://api.github.com/graphql)" });
    expect(troubleOf({ exitCode: 2, stdout: "", stderr: "" })).toEqual({ kind: "failed", why: "gh exited 2" });
  });
});

describe("the calls, through the gh stand-in", () => {
  test("each asks gh exactly this, in the repo's folder, and reads its answer", async () => {
    const s = makeStandins();
    const repo = s.dir;
    s.script("gh", {
      answers: [
        { args: ["pr", "list", "--head", "login"], stdout: JSON.stringify([{ number: 7, title: "Add login", state: "OPEN", url: "https://github.com/x/y/pull/7", headRefName: "login", isDraft: false }]) },
        { args: ["pr", "view", "7", "--json", "reviews,statusCheckRollup"], stdoutFile: join(import.meta.dir, "gh-pr-view-reviews.json") },
        { args: ["pr", "view", "7"], stdout: JSON.stringify({ number: 7, title: "Add login", state: "MERGED", url: "https://github.com/x/y/pull/7", headRefName: "login", headRepository: { name: "y" }, headRepositoryOwner: { login: "x" }, reviews: [], statusCheckRollup: [] }) },
        { args: ["api", "rate_limit"], stdout: JSON.stringify({ resources: { graphql: { limit: 5000, remaining: 4990, reset: 1_795_000_000 } } }) },
      ],
    });
    await withEnv(s.env, async () => {
      expect(await branchPRs(repo, "login")).toMatchObject({ value: [{ number: 7, state: "OPEN", head: "login" }] });
      expect(await prActivity(repo, 7)).toMatchObject({ value: [{ author: "copilot-pull-request-reviewer" }, { author: "a-maintainer" }] });
      expect(await prOf(repo, 7)).toMatchObject({ value: { pr: { number: 7, state: "MERGED", headRepo: { owner: "x", name: "y" } }, activity: [] } });
      expect(await rateLimit()).toEqual({ value: { limit: 5000, remaining: 4990, resetAt: 1_795_000_000_000 } });
    });
    const fields = "number,title,state,url,headRefName,headRefOid,headRepository,headRepositoryOwner,isCrossRepository,isDraft,createdAt,mergedAt,closedAt";
    expect(s.calls("gh").map((c) => [c.argv, c.cwd])).toEqual([
      [["pr", "list", "--head", "login", "--state", "all", "--limit", "100", "--json", fields], repo],
      [["pr", "view", "7", "--json", "reviews,statusCheckRollup"], repo],
      [["pr", "view", "7", "--json", `${fields},reviews,statusCheckRollup`], repo],
      [["api", "rate_limit"], "/"],
    ]);
  });

  test("the stand-in, like gh, refuses a JSON field gh has no such field as, before anything else: every one devhq asks for is gh's", async () => {
    const s = makeStandins({ gh: { answers: [{ args: ["pr"], stdout: "[]" }] } });
    const refused = await withEnv(s.env, () => defaultGhRunner(["pr", "list", "--json", "number,headRepo"], s.dir));
    expect(refused.exitCode).toBe(1);
    expect(refused.stderr).toStartWith('Unknown JSON field: "headRepo"\nAvailable fields:\n  additions\n');
    expect(await withEnv(s.env, () => branchPRs(s.dir, "x"))).toEqual({ value: [] });
  });

  test("a gh that isn't logged in (the stand-in with nothing scripted) is unauthenticated, not an empty list", async () => {
    const s = makeStandins();
    const got = await withEnv(s.env, () => branchPRs(s.dir, "login"));
    expect(got).toEqual({
      trouble: {
        kind: "unauthenticated",
        why: "gh (stand-in): no answer scripted for: gh pr list --head login --state all --limit 100 --json number,title,state,url,headRefName,headRefOid,headRepository,headRepositoryOwner,isCrossRepository,isDraft,createdAt,mergedAt,closedAt",
      },
    });
  });

  test("a gh that doesn't answer in time is stopped, with whatever it started, and is a failure that says so", async () => {
    const bin = join(makeStandins().dir, "slow-bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "gh"), "#!/bin/sh\nsleep 30 &\nsleep 30\n", { mode: 0o755 });
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 200);
    const at = Date.now();
    const got = await withEnv({ PATH: `${bin}:${process.env.PATH}` }, () => defaultGhRunner(["api", "rate_limit"], "/", ac.signal));
    expect(Date.now() - at).toBeLessThan(2_000);
    expect(troubleOf(got)).toEqual({ kind: "failed", why: "gh was stopped: devhq is stopping" });
  });

  test("a gh that exited 0, stopped while something it started still held its output, is a failure that says so, never an empty answer (TIDY-3 review, finding 7)", async () => {
    const bin = join(makeStandins().dir, "held-bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "gh"), "#!/bin/sh\nsleep 30 &\nexit 0\n", { mode: 0o755 });
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 200);
    const got = await withEnv({ PATH: `${bin}:${process.env.PATH}` }, () => defaultGhRunner(["pr", "list"], "/", ac.signal));
    expect(troubleOf(got)).toEqual({ kind: "failed", why: "gh was stopped: devhq is stopping" });
  });

  test("no gh on the PATH is missing, and nothing is spawned", async () => {
    const got = await withEnv({ PATH: "/nonexistent" }, () => defaultGhRunner(["api", "rate_limit"], "/"));
    expect(got).toEqual({ exitCode: 127, stdout: "", stderr: "gh isn't on the PATH" });
    expect(troubleOf(got)?.kind).toBe("missing");
  });

  test("an answer that doesn't read is a failure that says so", async () => {
    const s = makeStandins({ gh: { answers: [{ args: ["pr", "list"], stdout: "not json" }] } });
    const got = await withEnv(s.env, () => branchPRs(s.dir, "x"));
    expect(got).toMatchObject({ trouble: { kind: "failed" } });
    expect((got as { trouble: { why: string } }).trouble.why).toStartWith("gh pr list's answer didn't read:");
  });
});
