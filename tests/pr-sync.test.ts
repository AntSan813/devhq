/**
 * A workspace's pull requests in the ledger (core/pr-sync.ts): what one
 * sync stores, the events it writes once each, and workspace.ready only for
 * a workspace merged and safe to remove. Real workspaces in temp git repos;
 * GitHub is a fake behind the GhRunner seam (tests/fake-github.ts). The
 * `pr sync` command at the end runs the gh stand-in.
 */
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, spyOn, test } from "bun:test";

setDefaultTimeout(20_000);
import { chmodSync, readFileSync, rmSync, writeFileSync } from "fs";
import { getDb } from "../src/core/db";
import { join } from "path";
import { appendEvent, eventsSince, type EventRow } from "../src/core/ledger/events";
import { createRun, endRun } from "../src/core/ledger/runs";
import { FAILED_CHECK, LIST_LIMIT, type GhRunner } from "../src/core/pr";
import { getReviews, getStoredPRs, getUnacknowledgedReviewsForTicket, prsOfTicket, recordReadiness, syncStoredPRs, syncWorkspacePRs } from "../src/core/pr-sync";
import { belongsTo, IDENTITY_TTL_MS } from "../src/core/workspace-prs";
import { markWorkspaceRemoved, registerProject } from "../src/core/registry";
import type { Terminal } from "../src/core/agents/terminal";
import { readConfig } from "../src/core/config";
import { readFacts } from "../src/core/facts";
import { deck } from "../src/core/needs";
import { recordEvent } from "../src/core/telemetry";
import { removeWorkspace } from "../src/core/workspace-remove";
import type { Workspace } from "../src/core/workspaces";
import { setupE2E, makeRepoFixture, stripAnsi, MINIMAL_YAML } from "./e2e-helpers";
import { fakeGitHub, forkPR, iso, movePR, rawPR, review, type FakeGitHub } from "./fake-github";
import { makeStandins } from "./standins";
import { standingLine } from "../src/core/merged";
import { commitAll, git, setupWorld, teardownWorld, type World } from "./workspace-fixtures";
import { createTicket } from "../src/core/tickets";
import { addRepo } from "../src/core/workspace-add-repo";
import { createWorkspace } from "../src/core/workspace-create";

let world: World;
beforeEach(() => {
  world = setupWorld();
});
afterEach(() => teardownWorld());

async function workspace(branch = "feat"): Promise<{ ws: Workspace; checkout: string; ticket: number }> {
  const { repo, config } = world.project("app");
  const ticket = createTicket({ project: "app", title: "Login" });
  const { workspace: ws } = await createWorkspace({ projectRoot: repo, config, branch, ticketId: ticket.id });
  return { ws, checkout: join(ws.dir, ws.project), ticket: ticket.id };
}

const sync = (ws: Workspace, hub: FakeGitHub, actor: "daemon" | "you" = "daemon") => syncWorkspacePRs(ws, { actor, gh: hub.gh });

/** A terminal backend with nothing on it: the Deck's facts ask it nothing that matters here. */
const noTerminals: Terminal = {
  id: "hc",
  label: "Herdr Core",
  can: { status: true, machines: true, events: false, attach: false, manageHosts: false, daemonControl: false },
  run: async () => ({ machine: null, id: "t1" }),
  get: async () => null,
  list: async () => [],
  read: async () => ({ text: "", complete: true }),
  kill: async () => {},
  attachArgv: () => [],
  machines: async () => [],
  send: async () => "gone",
  interrupt: async () => {},
};
/** The commit a checkout has out. */
const head = (checkout: string) => git(checkout, "rev-parse", "HEAD").trim();
const kinds = (events: readonly EventRow[]) => events.map((e) => e.kind);
/** The events a sync writes, in the order written (a test's GitHub times may lie ahead of now). */
const prEvents = () => eventsSince(0).filter((e) => /^(pr|review|workspace)\.(opened|merged|arrived|ready)$/.test(e.kind)).sort((a, b) => a.id - b.id);

describe("syncWorkspacePRs: pull requests found, opened, merged", () => {
  test("a pull request on the workspace's branch is stored, linked to its ticket, and its opening and merge are each written once", async () => {
    const { ws, ticket } = await workspace();
    const hub = fakeGitHub();
    expect(await sync(ws, hub)).toEqual({ wrote: [], trouble: null, open: false });

    hub.prs.push(rawPR(7, "feat"));
    const opened = await sync(ws, hub);
    expect(opened.open).toBe(true);
    expect(kinds(opened.wrote)).toEqual(["pr.opened"]);
    expect(opened.wrote[0]).toMatchObject({
      actor: "daemon",
      project: "app",
      ticket_id: ticket,
      workspace_uid: ws.uid,
      data: JSON.stringify({ number: 7, url: "https://github.com/acme/app/pull/7", title: "PR 7", branch: "feat" }),
      at: Date.parse(hub.prs[0].createdAt),
    });
    expect(prsOfTicket(ticket)).toMatchObject([{ number: 7, state: "OPEN", head_branch: "feat", ticket_id: ticket }]);
    // gh was asked about this branch, then about the open one's reviews and checks.
    expect(hub.calls.map((c) => c.args.slice(0, 4))).toEqual([
      ["pr", "list", "--head", "feat"],
      ["pr", "list", "--head", "feat"],
      ["pr", "view", "7", "--json"],
    ]);
    // In the project's own checkout.
    expect(new Set(hub.calls.map((c) => c.cwd))).toEqual(new Set([world.dir + "/app"]));

    expect((await sync(ws, hub)).wrote).toEqual([]);
    movePR(hub, 7, "MERGED");
    const merged = await sync(ws, hub);
    expect(kinds(merged.wrote)).toContain("pr.merged");
    expect(merged.open).toBe(false);
    expect(getStoredPRs("app")[0].state).toBe("MERGED");
    // A merged one has nothing waiting on it: gh isn't asked about its reviews.
    expect(hub.calls.at(-1)!.args.slice(0, 2)).toEqual(["pr", "list"]);
    expect(kinds(prEvents()).filter((k) => k.startsWith("pr."))).toEqual(["pr.opened", "pr.merged"]);
  });

  test("first seen already merged, it is both opened and merged, at GitHub's times", async () => {
    const { ws } = await workspace();
    const hub = fakeGitHub();
    hub.prs.push(rawPR(8, "feat", "MERGED"));
    const { wrote } = await sync(ws, hub);
    expect(wrote.slice(0, 2).map((e) => [e.kind, e.at])).toEqual([
      ["pr.opened", Date.parse(hub.prs[0].createdAt)],
      ["pr.merged", Date.parse(hub.prs[0].mergedAt!)],
    ]);
  });

  test("a pull request an earlier workspace on a reused branch name merged is none of this one's", async () => {
    const { ws } = await workspace();
    const hub = fakeGitHub();
    const long = Date.now() - 30 * 86_400_000;
    hub.prs.push(rawPR(3, "feat", "MERGED", { createdAt: iso(long), mergedAt: iso(long + 60_000), closedAt: iso(long + 60_000) }));
    expect(await sync(ws, hub)).toEqual({ wrote: [], trouble: null, open: false });
    expect(getStoredPRs()).toEqual([]);
  });

  test("two projects' workspaces on the same branch name each get their own repo's pull request, linked to their own ticket", async () => {
    const { ws: app, ticket: appTicket } = await workspace();
    const { repo: shopRepo, config } = world.project("shop");
    const shopTicket = createTicket({ project: "shop", title: "Checkout" }).id;
    const { workspace: shop } = await createWorkspace({ projectRoot: shopRepo, config, branch: "feat", ticketId: shopTicket });
    const hub = fakeGitHub();
    hub.prs.push({ ...rawPR(7, "feat"), repo: join(world.dir, "app") }, { ...rawPR(7, "feat", "OPEN", { url: "https://github.com/acme/shop/pull/7" }), repo: shopRepo });
    await sync(app, hub);
    await sync(shop, hub);
    expect(prsOfTicket(appTicket).map((p) => [p.project, p.number, p.url])).toEqual([["app", 7, "https://github.com/acme/app/pull/7"]]);
    expect(prsOfTicket(shopTicket).map((p) => [p.project, p.number, p.url])).toEqual([["shop", 7, "https://github.com/acme/shop/pull/7"]]);
  });

  test("belongsTo: open, or closed since the workspace was made", () => {
    expect(belongsTo({ state: "OPEN", closedAt: null }, 1_000)).toBe(true);
    expect(belongsTo({ state: "MERGED", closedAt: 999 }, 1_000)).toBe(false);
    expect(belongsTo({ state: "MERGED", closedAt: 1_000 }, 1_000)).toBe(true);
    expect(belongsTo({ state: "CLOSED", closedAt: 5 }, null)).toBe(true);
  });
});

describe("syncWorkspacePRs: what arrived on an open pull request", () => {
  test("a review is stored and written as review.arrived once; a pending one is nothing; an edit updates it quietly", async () => {
    const { ws, ticket } = await workspace();
    const hub = fakeGitHub();
    hub.prs.push(rawPR(7, "feat"));
    await sync(ws, hub);
    hub.activity.set(7, {
      reviews: [review("PRR_1", "alice", "Fix the validation.\nAnd the styling.", "CHANGES_REQUESTED"), { id: "PRR_p", author: { login: "bob" }, state: "PENDING", body: "" }],
    });
    const { wrote } = await sync(ws, hub);
    expect(kinds(wrote)).toEqual(["review.arrived"]);
    expect(JSON.parse(wrote[0].data)).toEqual({ number: 7, url: "https://github.com/acme/app/pull/7", review: "PRR_1", reviewer: "alice", state: "CHANGES_REQUESTED" });
    expect(wrote[0]).toMatchObject({ actor: "daemon", ticket_id: ticket, workspace_uid: ws.uid });

    hub.activity.set(7, { reviews: [review("PRR_1", "alice", "Fix the validation, please.", "CHANGES_REQUESTED")] });
    expect((await sync(ws, hub)).wrote).toEqual([]);
    const [row] = getReviews(prsOfTicket(ticket)[0].id);
    expect(row).toMatchObject({ gh_node_id: "PRR_1", author: "alice", body: "Fix the validation, please.", acknowledged_at: null });
  });

  test("a failed check is one too, stored beside the reviews once; a passing or cancelled one is nothing", async () => {
    const { ws, ticket } = await workspace();
    const hub = fakeGitHub();
    hub.prs.push(rawPR(7, "feat"));
    const failed = { __typename: "CheckRun", name: "test", workflowName: "CI", status: "COMPLETED", conclusion: "FAILURE", completedAt: iso(Date.now() + 90_000) };
    hub.activity.set(7, {
      statusCheckRollup: [
        failed,
        { __typename: "CheckRun", name: "lint", workflowName: "CI", status: "COMPLETED", conclusion: "SUCCESS" },
        { __typename: "CheckRun", name: "e2e", workflowName: "CI", conclusion: "CANCELLED" },
      ],
    });
    const { wrote } = await sync(ws, hub);
    expect(kinds(wrote)).toEqual(["pr.opened", "review.arrived"]);
    expect(JSON.parse(wrote[1].data)).toMatchObject({ number: 7, reviewer: "CI / test", state: FAILED_CHECK, check: "CI / test" });
    expect(getReviews(prsOfTicket(ticket)[0].id)).toMatchObject([{ author: "CI / test", state: FAILED_CHECK, body: "CI / test failed", acknowledged_at: null }]);
    expect((await sync(ws, hub)).wrote).toEqual([]);

    // The same check failing again, on a later run, arrived again.
    hub.activity.set(7, { statusCheckRollup: [{ ...failed, completedAt: iso(Date.now() + 300_000) }] });
    expect(kinds((await sync(ws, hub)).wrote)).toEqual(["review.arrived"]);
  });
});

describe("workspace.ready: every pull request merged, and nothing unsaved", () => {
  test("merged and clean: ready, once, its head recorded; uncommitted work or a live run holds it back", async () => {
    const { ws, checkout, ticket } = await workspace();
    writeFileSync(join(checkout, "a.txt"), "work\n");
    commitAll(checkout, "The work");
    git(checkout, "push", "-q", "origin", "feat");
    const hub = fakeGitHub();
    hub.prs.push(rawPR(7, "feat"));
    expect(kinds((await sync(ws, hub)).wrote)).toEqual(["pr.opened"]);

    movePR(hub, 7, "MERGED", head(checkout));
    writeFileSync(join(checkout, "b.txt"), "unsaved\n");
    expect(kinds((await sync(ws, hub)).wrote)).toEqual(["pr.merged"]);
    expect((await sync(ws, hub)).wrote).toEqual([]);
    rmSync(join(checkout, "b.txt"));

    const run = createRun({ ticket_id: ticket, workspace_uid: ws.uid, project: "app", folder: ws.dir, harness: "claude", terminal_backend: "hc", terminal_id: "t7", trust: "ask", started_by: "you" });
    expect((await sync(ws, hub)).wrote).toEqual([]);
    endRun(run.id, "stopped");

    const { wrote } = await sync(ws, hub);
    expect(kinds(wrote)).toEqual(["workspace.ready"]);
    expect(wrote[0]).toMatchObject({ actor: "daemon", project: "app", ticket_id: ticket, workspace_uid: ws.uid });
    expect(JSON.parse(wrote[0].data)).toEqual({ branch: "feat", dir: ws.dir, prs: [7], heads: { app: head(checkout) } });
    expect((await sync(ws, hub)).wrote).toEqual([]);

    // Another pull request on it, its work pushed, opened and merged: ready again, once, with the new head.
    writeFileSync(join(checkout, "c.txt"), "more\n");
    commitAll(checkout, "More");
    git(checkout, "push", "-q", "origin", "feat");
    hub.prs.push(rawPR(9, "feat"));
    expect(kinds((await sync(ws, hub)).wrote)).toEqual(["pr.opened"]);
    movePR(hub, 9, "MERGED", head(checkout));
    const again = (await sync(ws, hub)).wrote;
    expect(kinds(again)).toEqual(["pr.merged", "workspace.ready"]);
    expect(JSON.parse(again[1].data).heads).toEqual({ app: head(checkout) });
    expect((await sync(ws, hub)).wrote).toEqual([]);
    expect(kinds(prEvents()).filter((k) => k === "workspace.ready")).toHaveLength(2);
  });

  test("no pull request, one only closed, or one still open beside a merged one: not ready", async () => {
    const { ws } = await workspace();
    const hub = fakeGitHub();
    expect((await sync(ws, hub)).wrote).toEqual([]);
    hub.prs.push(rawPR(5, "feat", "CLOSED"));
    expect(kinds((await sync(ws, hub)).wrote)).toEqual(["pr.opened"]);
    hub.prs.push(rawPR(6, "feat", "MERGED"), rawPR(8, "feat", "OPEN", { isDraft: true }));
    // Newest first, as gh lists them: the draft, then the merged one.
    expect(kinds((await sync(ws, hub)).wrote)).toEqual(["pr.opened", "pr.opened", "pr.merged"]);
    // A closed one that never merged was given up: with the draft merged too, it is ready.
    movePR(hub, 8, "MERGED");
    expect(kinds((await sync(ws, hub)).wrote)).toEqual(["pr.merged", "workspace.ready"]);
  });

  test("a workspace gh couldn't answer for in full isn't judged, and nothing is written for it", async () => {
    const { ws } = await workspace();
    const hub = fakeGitHub();
    hub.prs.push(rawPR(7, "feat", "MERGED"));
    hub.refuse = { exitCode: 1, stdout: "", stderr: "none of the git remotes configured for this repository point to a known GitHub host" };
    expect(await sync(ws, hub)).toEqual({ wrote: [], trouble: { kind: "unknown", why: "none of the git remotes configured for this repository point to a known GitHub host" }, open: false });
    hub.refuse = null;
    expect(kinds((await sync(ws, hub)).wrote)).toEqual(["pr.opened", "pr.merged", "workspace.ready"]);
  });
});

/** A clone of `project`'s origin, standing in for GitHub merging or someone pushing from elsewhere. */
function elsewhere(project = "app"): string {
  const dir = join(world.dir, `${project}-elsewhere`);
  git(world.dir, "clone", "-q", join(world.dir, `${project}-remote.git`), dir);
  return dir;
}

/** Two commits on the workspace's branch, pushed: what its pull request, #7, holds. */
async function pushedWork(): Promise<{ ws: Workspace; checkout: string; hub: FakeGitHub; ticket: number }> {
  const { ws, checkout, ticket } = await workspace();
  writeFileSync(join(checkout, "a.txt"), "one\n");
  commitAll(checkout, "One");
  writeFileSync(join(checkout, "b.txt"), "two\n");
  commitAll(checkout, "Two");
  git(checkout, "push", "-q", "origin", "feat");
  const hub = fakeGitHub();
  hub.prs.push(rawPR(7, "feat"));
  expect(kinds((await sync(ws, hub)).wrote)).toEqual(["pr.opened"]);
  return { ws, checkout, hub, ticket };
}

const readyOf = (wrote: readonly EventRow[]) => wrote.filter((e) => e.kind === "workspace.ready");

describe("merged means every commit the workspace holds went in (CUT-44 fix)", () => {
  test("a squash-merged pull request is merged: its head is the workspace's, though main holds one new commit instead of its two", async () => {
    const { ws, checkout, hub } = await pushedWork();
    const gh = elsewhere();
    git(gh, "merge", "-q", "--squash", "origin/feat");
    git(gh, "commit", "-q", "-m", "Squashed (#7)");
    git(gh, "push", "-q", "origin", "main");
    git(checkout, "fetch", "-q", "origin");
    movePR(hub, 7, "MERGED", head(checkout));
    const [ready] = readyOf((await sync(ws, hub)).wrote);
    expect(JSON.parse(ready.data).heads).toEqual({ app: head(checkout) });
  });

  test("a merge-commit pull request is merged", async () => {
    const { ws, checkout, hub } = await pushedWork();
    const gh = elsewhere();
    git(gh, "merge", "-q", "--no-ff", "-m", "Merge pull request #7", "origin/feat");
    git(gh, "push", "-q", "origin", "main");
    git(checkout, "fetch", "-q", "origin");
    movePR(hub, 7, "MERGED", head(checkout));
    expect(readyOf((await sync(ws, hub)).wrote)).toHaveLength(1);
  });

  test("commits after the merge are not merged, pushed or not: never ready, and a ready line written before them is taken back", async () => {
    const { ws, checkout, hub } = await pushedWork();
    const merged = head(checkout);
    movePR(hub, 7, "MERGED", merged);
    writeFileSync(join(checkout, "c.txt"), "after\n");
    commitAll(checkout, "After the merge");
    git(checkout, "push", "-q", "origin", "feat");
    expect(kinds((await sync(ws, hub)).wrote)).toEqual(["pr.merged"]);
    expect((await sync(ws, hub)).wrote).toEqual([]);

    // Back where it merged: ready, its head recorded. Then a commit, unpushed: the next pass takes the line back.
    git(checkout, "reset", "-q", "--hard", merged);
    const [ready] = readyOf((await sync(ws, hub)).wrote);
    expect(JSON.parse(ready.data).heads).toEqual({ app: merged });
    writeFileSync(join(checkout, "d.txt"), "later\n");
    commitAll(checkout, "Later");
    const { wrote } = await sync(ws, hub);
    expect(kinds(wrote)).toEqual(["workspace.unready"]);
    expect(JSON.parse(wrote[0].data)).toEqual({ branch: "feat", dir: ws.dir, ready: ready.id, why: "feat has commits since it merged." });
    expect((await sync(ws, hub)).wrote).toEqual([]);
    expect(standingLine(ws)).toBeNull();
  });

  test("a pull request whose head has commits the workspace doesn't (pushed from elsewhere, and fetched) is merged", async () => {
    const { ws, checkout, hub } = await pushedWork();
    const gh = elsewhere();
    git(gh, "checkout", "-q", "feat");
    writeFileSync(join(gh, "e.txt"), "theirs\n");
    commitAll(gh, "A fix pushed from elsewhere");
    git(gh, "push", "-q", "origin", "feat");
    git(checkout, "fetch", "-q", "origin");
    const mine = head(checkout);
    movePR(hub, 7, "MERGED", head(gh));
    const [ready] = readyOf((await sync(ws, hub)).wrote);
    expect(JSON.parse(ready.data).heads).toEqual({ app: mine });
  });

  test("a merged head commit this checkout hasn't got (never fetched) can't be judged, so it isn't merged", async () => {
    const { ws, checkout, hub } = await pushedWork();
    const gh = elsewhere();
    git(gh, "checkout", "-q", "feat");
    writeFileSync(join(gh, "e.txt"), "theirs\n");
    commitAll(gh, "A fix pushed from elsewhere");
    git(gh, "push", "-q", "origin", "feat");
    expect(() => git(checkout, "cat-file", "-e", `${head(gh)}^{commit}`)).toThrow();
    movePR(hub, 7, "MERGED", head(gh));
    expect(kinds((await sync(ws, hub)).wrote)).toEqual(["pr.merged"]);
    // gh saying no head commit at all is the same.
    movePR(hub, 7, "MERGED", "");
    expect((await sync(ws, hub)).wrote).toEqual([]);
  });

  test("a workspace of two repos: the one with no work of its own is in its base; work in it since makes it not merged", async () => {
    const { ws, checkout, hub } = await pushedWork();
    const webProject = world.project("web");
    const both = (await addRepo(ws, { project: "web", repoPath: webProject.repo, config: webProject.config })).workspace;
    const web = join(both.dir, "web");
    movePR(hub, 7, "MERGED", head(checkout));
    const [ready] = readyOf((await sync(both, hub)).wrote);
    expect(JSON.parse(ready.data).heads).toEqual({ app: head(checkout), web: head(web) });
    writeFileSync(join(web, "w.txt"), "web work\n");
    commitAll(web, "Web work");
    git(web, "push", "-q", "origin", "feat");
    const { wrote } = await sync(both, hub);
    expect(JSON.parse(wrote[0].data).why).toBe("feat has commits in web since it merged.");
  });
});

describe("the line Tidy shows, by the press's own judgment (MERGED-2)", () => {
  /** Tidy's merged lines, read from the ledger as the Deck reads them. */
  const tidyLines = async () =>
    deck(await readFacts({ terminals: { hc: noTerminals, tmux: { ...noTerminals, id: "tmux" } }, transcripts: () => null })).tidy.filter((t) => t.kind === "merged");

  test("squash-merged, its branch deleted on GitHub and pruned here: the line shows, its commits no remote branch has saved by the merge (#47)", async () => {
    const { ws, checkout, hub } = await pushedWork();
    const gh = elsewhere();
    git(gh, "merge", "-q", "--squash", "origin/feat");
    git(gh, "commit", "-q", "-m", "Squashed (#7)");
    git(gh, "push", "-q", "origin", "main");
    git(gh, "push", "-q", "origin", "--delete", "feat");
    git(checkout, "fetch", "-q", "--prune", "origin");
    expect(git(checkout, "log", "--format=%s", "HEAD", "--not", "--remotes").trim().split("\n")).toEqual(["Two", "One"]);
    movePR(hub, 7, "MERGED", head(checkout));
    const [ready] = readyOf((await sync(ws, hub)).wrote);
    expect(JSON.parse(ready.data).heads).toEqual({ app: head(checkout) });
    expect(await tidyLines()).toEqual([expect.objectContaining({ event: ready.id, branch: "feat" })]);
  });

  test("a pull request reopened on it ends the line, though no pr.opened says so (Gemini item 3)", async () => {
    const { ws, checkout, hub } = await pushedWork();
    hub.prs.push(rawPR(5, "feat", "CLOSED"));
    movePR(hub, 7, "MERGED", head(checkout));
    // A closed one was given up: it holds nothing back.
    expect(kinds((await sync(ws, hub)).wrote)).toEqual(["pr.opened", "pr.merged", "workspace.ready"]);
    expect(await tidyLines()).toHaveLength(1);
    movePR(hub, 5, "OPEN");
    const { wrote } = await sync(ws, hub);
    expect(kinds(wrote)).toEqual(["workspace.unready"]);
    expect(JSON.parse(wrote[0].data).why).toBe("feat has a pull request open: #5.");
    expect(await tidyLines()).toEqual([]);
    // Merged in turn: ready again.
    movePR(hub, 5, "MERGED", head(checkout));
    expect(kinds((await sync(ws, hub)).wrote)).toEqual(["pr.merged", "workspace.ready"]);
  });

  test("a commit since ends the line while gh fails, by what is local: never waiting on GitHub (Gemini item 4)", async () => {
    const { ws, checkout, hub } = await pushedWork();
    movePR(hub, 7, "MERGED", head(checkout));
    const [ready] = readyOf((await sync(ws, hub)).wrote);
    writeFileSync(join(checkout, "c.txt"), "after\n");
    commitAll(checkout, "After the merge");
    // gh logged out stops the sync at its first call; the line is still taken back.
    hub.refuse = { exitCode: 4, stdout: "", stderr: "To get started with GitHub CLI, please run:  gh auth login" };
    const synced = await sync(ws, hub);
    expect(synced.trouble?.kind).toBe("unauthenticated");
    expect(kinds(synced.wrote)).toEqual(["workspace.unready"]);
    expect(JSON.parse(synced.wrote[0].data)).toMatchObject({ ready: ready.id, why: "feat has commits since it merged." });
    expect(await tidyLines()).toEqual([]);
  });

  test("fast-forwarded into its base since (devhq's sync after another workspace's removal), its line stands, as the press would judge it", async () => {
    const { ws, checkout, hub } = await pushedWork();
    const gh = elsewhere();
    git(gh, "merge", "-q", "--no-ff", "-m", "Merge pull request #7", "origin/feat");
    git(gh, "push", "-q", "origin", "main");
    git(checkout, "fetch", "-q", "origin");
    movePR(hub, 7, "MERGED", head(checkout));
    const [ready] = readyOf((await sync(ws, hub)).wrote);
    git(checkout, "merge", "-q", "--ff-only", "origin/main");
    expect((await sync(ws, hub)).wrote).toEqual([]);
    expect(standingLine(ws)?.id).toBe(ready.id);
    // A commit of its own after that is still one since.
    writeFileSync(join(checkout, "c.txt"), "after\n");
    commitAll(checkout, "After the merge");
    expect(kinds((await sync(ws, hub)).wrote)).toEqual(["workspace.unready"]);
  });

  test("only a certain answer ends a line: devhq stopping, or git that can't say, leaves it, and nothing is written once stopped (MERGED-2 review item 1)", async () => {
    const { ws, checkout, hub } = await pushedWork();
    hub.prs.push(rawPR(5, "feat", "CLOSED"));
    movePR(hub, 7, "MERGED", head(checkout));
    const [ready] = readyOf((await sync(ws, hub)).wrote);
    // devhq stopping: git isn't run, so a commit since can't be told, and the line stands.
    writeFileSync(join(checkout, "c.txt"), "after\n");
    commitAll(checkout, "After the merge");
    expect((await syncWorkspacePRs(ws, { actor: "daemon", gh: hub.gh, signal: AbortSignal.abort() })).wrote).toEqual([]);
    expect(standingLine(ws)?.id).toBe(ready.id);
    // #5 reopened, as a `pr sync` by hand beside it stored it: certain, but a pass stopped writes nothing.
    getDb().run("UPDATE pull_requests SET state = 'OPEN' WHERE number = 5");
    const at = { actor: "daemon" as const, now: Date.now() };
    expect(await recordReadiness(ws, null, at, AbortSignal.abort())).toBeNull();
    expect(standingLine(ws)?.id).toBe(ready.id);
    // Running, with git answering: the commit since ends it.
    expect(JSON.parse((await recordReadiness(ws, null, at))!.data)).toMatchObject({ ready: ready.id, why: "feat has commits since it merged." });
    expect(standingLine(ws)).toBeNull();
  });

  test("a line whose recorded head git can't find (gone from the checkout) stays, though a commit came since: the press judges it", async () => {
    const { ws, checkout, hub } = await pushedWork();
    movePR(hub, 7, "MERGED", head(checkout));
    expect(readyOf((await sync(ws, hub)).wrote)).toHaveLength(1);
    const ready = appendEvent({ kind: "workspace.ready", actor: "daemon", project: ws.project, workspace_uid: ws.uid, data: { branch: "feat", dir: ws.dir, prs: [7], heads: { app: "f".repeat(40) } } });
    writeFileSync(join(checkout, "c.txt"), "after\n");
    commitAll(checkout, "After the merge");
    expect((await sync(ws, hub)).wrote).toEqual([]);
    expect(standingLine(ws)?.id).toBe(ready.id);
  });

  test("a repo whose base isn't on origin (its base master, devhq judging by main) loses its line to a commit since: that the commit isn't in its recorded head is certain, and no base holds it (TIDY-3 review, finding 5)", async () => {
    const { ws, checkout, hub } = await pushedWork();
    git(join(world.dir, "app-remote.git"), "branch", "-m", "main", "master");
    git(join(world.dir, "app"), "fetch", "-q", "--prune", "origin");
    expect(git(checkout, "branch", "-r")).not.toContain("origin/main");
    movePR(hub, 7, "MERGED", head(checkout));
    const [ready] = readyOf((await sync(ws, hub)).wrote);
    expect(ready).toBeDefined();
    writeFileSync(join(checkout, "c.txt"), "after\n");
    commitAll(checkout, "After the merge");
    const { wrote } = await sync(ws, hub);
    expect(wrote.map((e) => [e.kind, JSON.parse(e.data).why])).toEqual([["workspace.unready", "feat has commits since it merged."]]);
    expect(standingLine(ws)).toBeNull();
  });

  test("made again in its folder, it is judged afresh: its line is written though the one before's workspace.ready was the newest (Gemini item 3)", async () => {
    const { ws, checkout, hub, ticket } = await pushedWork();
    movePR(hub, 7, "MERGED", head(checkout));
    const [first] = readyOf((await sync(ws, hub)).wrote);
    await removeWorkspace(ws);
    const repo = join(world.dir, "app");
    const { workspace: again } = await createWorkspace({ projectRoot: repo, config: readConfig(repo).config, branch: "feat", ticketId: ticket });
    expect(again.uid).toBe(ws.uid);
    const [second] = readyOf((await sync(again, hub)).wrote);
    expect(second.id).toBeGreaterThan(first.id);
    expect(await tidyLines()).toEqual([expect.objectContaining({ event: second.id })]);
  });

  describe("what was judged is what it is written of (Gemini item 5)", () => {
    /** Sync `ws` with `during` done as git compares its head with what merged: while the poller awaits it. */
    async function syncWhile(ws: Workspace, hub: FakeGitHub, during: () => void): Promise<EventRow[]> {
      const spawn = Bun.spawn;
      let done = false;
      const spy = spyOn(Bun, "spawn").mockImplementation(((cmd: string[], o: unknown) => {
        if (!done && cmd[0] === "git" && cmd.includes("merge-base")) {
          done = true;
          during();
        }
        return spawn(cmd as never, o as never);
      }) as never);
      try {
        return (await sync(ws, hub)).wrote;
      } finally {
        spy.mockRestore();
      }
    }
    const merged = async () => {
      const { ws, checkout, hub, ticket } = await pushedWork();
      movePR(hub, 7, "MERGED", head(checkout));
      return { ws, hub, ticket };
    };

    test("a run begun in it while git was asked: no line", async () => {
      const { ws, hub, ticket } = await merged();
      const wrote = await syncWhile(ws, hub, () => {
        createRun({ ticket_id: ticket, workspace_uid: ws.uid, project: "app", folder: ws.dir, harness: "claude", terminal_backend: "hc", terminal_id: "t7", trust: "ask", started_by: "you" });
      });
      expect(kinds(wrote)).toEqual(["pr.merged"]);
    });

    test("removed, or made again in its folder (its uid kept), while git was asked: no line", async () => {
      const { ws, hub } = await merged();
      expect(kinds(await syncWhile(ws, hub, () => void recordEvent("workspace_created", "app", ws.dir, Date.now())))).toEqual(["pr.merged"]);
      expect(kinds(await syncWhile(ws, hub, () => void markWorkspaceRemoved("app", "feat")))).toEqual([]);
    });
  });
});

describe("which pull requests are the workspace's, and all of them", () => {
  test("a stranger's fork with the same branch name is none of the workspace's: not stored, no review, and no false workspace.ready", async () => {
    const { ws } = await workspace();
    const hub = fakeGitHub();
    hub.prs.push(forkPR(12, "feat", "MERGED"));
    hub.activity.set(12, { reviews: [review("PRR_f", "stranger", "Looks good to me.")] });
    expect(await sync(ws, hub)).toEqual({ wrote: [], trouble: null, open: false });
    expect(getStoredPRs()).toEqual([]);
    // Its own, beside it, is.
    hub.prs.push(rawPR(13, "feat"));
    expect(kinds((await sync(ws, hub)).wrote)).toEqual(["pr.opened"]);
    expect(getStoredPRs().map((p) => p.number)).toEqual([13]);
  });

  test("an open pull request older than the newest twenty still holds readiness back: the list is long enough, and the stored row counts", async () => {
    const { ws } = await workspace();
    const hub = fakeGitHub();
    hub.prs.push(rawPR(1, "feat", "OPEN", { createdAt: iso(Date.now() + 1_000) }));
    expect(kinds((await sync(ws, hub)).wrote)).toEqual(["pr.opened"]);
    for (let n = 2; n <= 21; n++) hub.prs.push(rawPR(n, "feat", "MERGED", { createdAt: iso(Date.now() + 10_000 + n) }));
    const { wrote } = await sync(ws, hub);
    expect(kinds(wrote).filter((k) => k === "workspace.ready")).toEqual([]);
    expect(prsOfTicket(ws.ticket_id!).find((p) => p.number === 1)?.state).toBe("OPEN");
  });

  test("a list that fills the limit can't say none is open: the one it left out is asked for by its number, and nothing is judged ready", async () => {
    const { ws } = await workspace();
    const hub = fakeGitHub();
    hub.prs.push(rawPR(1, "feat", "OPEN", { createdAt: iso(Date.now() + 1_000) }));
    await sync(ws, hub);
    for (let n = 2; n <= LIST_LIMIT + 1; n++) hub.prs.push(rawPR(n, "feat", "MERGED", { createdAt: iso(Date.now() + 10_000 + n) }));
    const before = hub.calls.length;
    const synced = await sync(ws, hub);
    expect(synced.trouble).toEqual({ kind: "unknown", why: `gh lists only the newest ${LIST_LIMIT} pull requests on feat, so whether an older one is open can't be told` });
    expect(kinds(synced.wrote).filter((k) => k === "workspace.ready")).toEqual([]);
    expect(hub.calls.slice(before).some((c) => c.args[1] === "view" && c.args[2] === "1" && c.args[4].startsWith("number,"))).toBe(true);
    // Asked by its number, the left-out one merged: recorded as merged, still nothing ready while the list can't say.
    movePR(hub, 1, "MERGED");
    expect(kinds((await sync(ws, hub)).wrote)).toEqual(["pr.merged"]);
    expect(prsOfTicket(ws.ticket_id!).find((p) => p.number === 1)?.state).toBe("MERGED");
  });

  test("two syncs at once: the older answer, written last, takes back neither a merge nor its card, and pr.merged is written once", async () => {
    const { ws, ticket } = await workspace();
    const hub = fakeGitHub();
    hub.prs.push(rawPR(7, "feat"));
    hub.activity.set(7, { reviews: [review("PRR_1", "alice", "Nit.")] });
    await sync(ws, hub);
    // The watcher's sync reads it open, then waits on its reviews...
    let release = () => {};
    const held = new Promise<void>((r) => (release = r));
    const slow: GhRunner = async (args, cwd) => {
      const answer = await hub.gh(args, cwd);
      if (args[1] === "view") await held;
      return answer;
    };
    const watcher = syncWorkspacePRs(ws, { actor: "daemon", gh: slow, now: Date.now() });
    await Bun.sleep(20);
    // ...while he runs pr sync, which reads it merged.
    movePR(hub, 7, "MERGED");
    expect(kinds((await syncWorkspacePRs(ws, { actor: "you", gh: hub.gh, now: Date.now() + 1 })).wrote)).toEqual(["pr.merged", "workspace.ready"]);
    release();
    expect((await watcher).wrote).toEqual([]);
    expect(prsOfTicket(ticket).map((p) => p.state)).toEqual(["MERGED"]);
    // And again later, an answer that says open about a merged one changes nothing.
    movePR(hub, 7, "OPEN");
    expect((await sync(ws, hub)).wrote).toEqual([]);
    expect(prsOfTicket(ticket).map((p) => p.state)).toEqual(["MERGED"]);
    expect(kinds(prEvents()).filter((k) => k === "pr.merged")).toHaveLength(1);
  });

  test("an open pull request whose workspace was removed is still followed until it merges, and its card leaves then", async () => {
    const { ws, ticket } = await workspace();
    const hub = fakeGitHub();
    hub.prs.push(rawPR(7, "feat"));
    hub.activity.set(7, { reviews: [review("PRR_1", "alice", "Nit.")] });
    await sync(ws, hub);
    markWorkspaceRemoved(ws.project, ws.branch);
    movePR(hub, 7, "MERGED");
    const stored = await syncStoredPRs({ actor: "daemon", gh: hub.gh });
    expect(stored.asked).toBe(1);
    expect(stored.wrote.map((e) => [e.kind, e.ticket_id, e.workspace_uid])).toEqual([["pr.merged", ticket, ws.uid]]);
    expect(prsOfTicket(ticket).map((p) => p.state)).toEqual(["MERGED"]);
    // Merged: no longer asked about.
    expect((await syncStoredPRs({ actor: "daemon", gh: hub.gh })).asked).toBe(0);
  });

  test("pr ack names a review in whichever of the ticket's pull requests it is on", async () => {
    const { ws: app, ticket } = await workspace();
    const hub = fakeGitHub();
    const appRepo = join(world.dir, "app");
    const lib = world.project("lib");
    await addRepo(app, { project: "lib", repoPath: lib.repo, config: lib.config });
    hub.prs.push({ ...rawPR(7, "feat"), repo: appRepo }, { ...rawPR(99, "feat", "OPEN", { url: "https://github.com/acme/lib/pull/99" }), repo: lib.repo });
    hub.activity.set(`${appRepo}#7`, { reviews: [review("PRR_app", "alice", "Rename it.")] });
    await sync(app, hub);
    expect(prsOfTicket(ticket).map((p) => [p.project, p.number])).toEqual([["lib", 99], ["app", 7]]);
    expect(getUnacknowledgedReviewsForTicket(ticket, "PRR_app").map((r) => r.gh_node_id)).toEqual(["PRR_app"]);
  });
});

describe("whose pull requests they are, as GitHub has it now (Codex C4–C7)", () => {
  /** A row as devhq stored one before it asked whose head a pull request was, and a review on it. */
  function storedBefore(o: { number: number; branch: string; ticket?: number | null; at?: number }): void {
    const db = getDb();
    db.run("INSERT INTO pull_requests (project, number, head_branch, title, state, is_draft, url, ticket_id, last_synced_at) VALUES ('app', ?, ?, 'Old', 'OPEN', 0, ?, ?, ?)", [
      o.number,
      o.branch,
      `https://github.com/acme/app/pull/${o.number}`,
      o.ticket ?? null,
      o.at ?? Date.now() - 86_400_000,
    ]);
    const { id } = db.query("SELECT id FROM pull_requests WHERE number = ?").get(o.number) as { id: number };
    db.run("INSERT INTO pr_reviews (pull_request_id, gh_review_id, gh_node_id, author, state, body, submitted_at) VALUES (?, 'PRR_old', 'PRR_old', 'stranger', 'COMMENTED', 'Hi.', ?)", [id, Date.now()]);
  }

  test("a renamed repository's own pull requests are its own: its origin, under the old name still, is what GitHub says it is now, asked once a day (C5)", async () => {
    const { ws } = await workspace();
    git(join(world.dir, "app"), "remote", "set-url", "origin", "git@github.com:acme/app-renamed-from.git");
    const hub = fakeGitHub();
    hub.repos.set("acme/app-renamed-from", { id: "R_app", nameWithOwner: "acme/app" });
    hub.prs.push(rawPR(7, "feat", "OPEN", { headRepository: { id: "R_app", name: "app" } }), forkPR(8, "feat"));
    expect(kinds((await sync(ws, hub)).wrote)).toEqual(["pr.opened"]);
    expect(getStoredPRs().map((p) => p.number)).toEqual([7]);
    const views = () => hub.calls.filter((c) => c.args[0] === "repo").map((c) => c.args.join(" "));
    expect(views()).toEqual(["repo view acme/app-renamed-from --json nameWithOwner,id"]);
    await sync(ws, hub);
    expect(views()).toHaveLength(1);
    await syncWorkspacePRs(ws, { actor: "daemon", gh: hub.gh, now: Date.now() + IDENTITY_TTL_MS + 1 });
    expect(views()).toHaveLength(2);
  });

  test("when which repository is its own can't be told (git can't read its origin, or gh can't say), nothing is guessed: the repo is skipped, a failed answer (C6)", async () => {
    const { ws } = await workspace();
    const repo = join(world.dir, "app");
    const hub = fakeGitHub();
    // Upstream's own branch of the same name: from its own repository, so a guess by that would take it for his.
    hub.prs.push(rawPR(7, "feat"));
    chmodSync(join(repo, ".git", "config"), 0o000);
    try {
      expect(await sync(ws, hub)).toMatchObject({ wrote: [], trouble: { kind: "failed", why: expect.stringContaining("which repository is its own can't be told") } });
    } finally {
      chmodSync(join(repo, ".git", "config"), 0o644);
    }
    git(repo, "remote", "set-url", "origin", "git@github.com:acme/app-unsaid.git");
    hub.repos.set("acme/app-unsaid", { exitCode: 1, stdout: "", stderr: "HTTP 502: Bad Gateway (https://api.github.com/graphql)" });
    expect(await sync(ws, hub)).toMatchObject({ wrote: [], trouble: { kind: "failed", why: "gh couldn't say which repository acme/app-unsaid is: HTTP 502: Bad Gateway (https://api.github.com/graphql)" } });
    expect(getStoredPRs()).toEqual([]);
  });

  test("a fork's pull request stored before devhq asked whose it was is retired once an answer shows it, its review with it, and isn't asked about again (C7)", async () => {
    const { ws } = await workspace();
    storedBefore({ number: 12, branch: "feat" });
    markWorkspaceRemoved(ws.project, ws.branch);
    const hub = fakeGitHub();
    hub.prs.push(forkPR(12, "feat", "MERGED"));
    expect((await syncStoredPRs({ actor: "daemon", gh: hub.gh })).asked).toBe(1);
    expect([getStoredPRs(), getDb().query("SELECT COUNT(*) AS n FROM pr_reviews").get()]).toEqual([[], { n: 0 }]);
    expect((await syncStoredPRs({ actor: "daemon", gh: hub.gh })).asked).toBe(0);
  });

  test("a fork's row stored as open on the workspace's branch is retired as its list shows it, and holds no readiness back (C7)", async () => {
    const { ws } = await workspace();
    storedBefore({ number: 12, branch: "feat" });
    const hub = fakeGitHub();
    hub.prs.push(forkPR(12, "feat"), rawPR(13, "feat", "MERGED"));
    expect(kinds((await sync(ws, hub)).wrote)).toEqual(["pr.opened", "pr.merged", "workspace.ready"]);
    expect(getStoredPRs().map((p) => p.number)).toEqual([13]);
  });

  test("a branch used again: an earlier workspace's pull request stored as open, merged since, is brought up to date, and holds no readiness back (C4)", async () => {
    const { ws } = await workspace();
    const long = Date.now() - 30 * 86_400_000;
    storedBefore({ number: 3, branch: "feat", at: long });
    const hub = fakeGitHub();
    hub.prs.push(rawPR(3, "feat", "MERGED", { createdAt: iso(long), mergedAt: iso(long + 60_000), closedAt: iso(long + 60_000) }), rawPR(7, "feat", "MERGED"));
    const { wrote } = await sync(ws, hub);
    expect(getStoredPRs().map((p) => [p.number, p.state])).toEqual([
      [7, "MERGED"],
      [3, "MERGED"],
    ]);
    expect(kinds(wrote)).toContain("workspace.ready");
    // Its merge is no event of this workspace's: no workspace was made by the time it opened.
    expect(wrote.filter((e) => e.kind === "pr.merged" && JSON.parse(e.data).number === 3).map((e) => e.workspace_uid)).toEqual([null]);
  });
});

describe("a failure outranks an unknown in a round's trouble (Codex's review of S3-fix2, #7)", () => {
  test("a workspace whose first repo can't be told and whose second's call fails reports the failure, so the banner hears of it", async () => {
    const { ws: app } = await workspace();
    const lib = world.project("lib");
    await addRepo(app, { project: "lib", repoPath: lib.repo, config: lib.config });
    git(join(world.dir, "app"), "remote", "set-url", "origin", "git@gitlab.example.com:acme/app.git");
    git(lib.repo, "remote", "set-url", "origin", "git@github.com:acme/lib.git");
    const hub = fakeGitHub();
    hub.repos.set("acme/lib", { exitCode: 1, stdout: "", stderr: "HTTP 502: Bad Gateway (https://api.github.com/graphql)" });
    expect((await sync(app, hub)).trouble).toEqual({ kind: "failed", why: "gh couldn't say which repository acme/lib is: HTTP 502: Bad Gateway (https://api.github.com/graphql)" });
  });

  test("so does the round over pull requests whose workspace is gone: one whose repo isn't here, then one GitHub fails on", async () => {
    world.project("app");
    // A project whose checkout isn't on this machine.
    registerProject("gone", join(world.dir, "gone"));
    const db = getDb();
    for (const [project, number] of [["gone", 9], ["app", 5]] as const) {
      db.run("INSERT INTO pull_requests (project, number, head_branch, title, state, is_draft, url, ticket_id, last_synced_at) VALUES (?, ?, 'old', 'Old', 'OPEN', 0, ?, NULL, ?)", [
        project,
        number,
        `https://github.com/acme/${project}/pull/${number}`,
        Date.now() - 86_400_000,
      ]);
    }
    const stored = await syncStoredPRs({ actor: "daemon", gh: fakeGitHub().gh });
    expect(stored.trouble).toMatchObject({ kind: "failed", why: expect.stringContaining("Could not resolve to a PullRequest with the number of 5") });
  });
});

describe("once each, across restarts and beside pr sync", () => {
  test("a second sync, a fresh process's, or him running pr sync writes nothing seen already", async () => {
    const { ws } = await workspace();
    const hub = fakeGitHub();
    hub.prs.push(rawPR(7, "feat"));
    hub.activity.set(7, { reviews: [review("PRR_1", "alice", "Nit.")] });
    expect(kinds((await sync(ws, hub, "you")).wrote)).toEqual(["pr.opened", "review.arrived"]);
    expect((await sync(ws, hub)).wrote).toEqual([]);
    movePR(hub, 7, "MERGED");
    expect(kinds((await sync(ws, hub)).wrote)).toEqual(["pr.merged", "workspace.ready"]);
    expect((await sync(ws, hub, "you")).wrote).toEqual([]);
    expect(prEvents().map((e) => [e.kind, e.actor])).toEqual([
      ["pr.opened", "you"],
      ["review.arrived", "you"],
      ["pr.merged", "daemon"],
      ["workspace.ready", "daemon"],
    ]);
  });
});

describe("devhq pr sync, through the CLI and the gh stand-in", () => {
  test("asks gh about the workspace's branch in its project's repo, links the PR to its ticket, and stores gh's recorded reviews", () => {
    const e = setupE2E();
    const repo = makeRepoFixture(e.home, "app", { yaml: MINIMAL_YAML, withOrigin: true });
    expect(e.run(["projects", "add", repo]).status).toBe(0);
    expect(e.run(["ticket", "new", "Login"], { cwd: repo }).status).toBe(0);
    expect(e.run(["workspace", "create", "login", "--ticket", "devhq-1", "--no-template"], { cwd: repo }).status).toBe(0);
    const prList = JSON.stringify([
      { number: 15152, title: "Add login", state: "OPEN", url: "https://github.com/x/y/pull/15152", headRefName: "login", isDraft: false, createdAt: iso(Date.now() + 60_000) },
    ]);
    const s = makeStandins({
      gh: {
        answers: [
          { args: ["pr", "list", "--head", "login"], stdout: prList },
          { args: ["pr", "view", "15152", "--json", "reviews,statusCheckRollup"], stdoutFile: join(import.meta.dir, "gh-pr-view-reviews.json") },
        ],
      },
    });

    const synced = e.run(["pr", "sync"], { env: s.env });
    expect(synced.status).toBe(0);
    const out = stripAnsi(synced.stdout);
    expect(out).toContain("pr.opened");
    expect(out).toContain("PR 15152: copilot-pull-request-reviewer commented");
    expect(out).toContain("Synced the pull requests of 1 workspace: 3 changes recorded");
    expect(s.calls("gh").map((c) => [c.cwd, c.argv.slice(0, 2)])).toEqual([[repo, ["pr", "list"]], [repo, ["pr", "view"]]]);

    const reviews = e.run(["pr", "reviews", "devhq-1"], { env: s.env });
    expect(reviews.status).toBe(0);
    const recorded = JSON.parse(readFileSync(join(import.meta.dir, "gh-pr-view-reviews.json"), "utf8")).reviews as { id: string }[];
    for (const r of recorded) expect(stripAnsi(reviews.stdout)).toContain(r.id);

    // Again: nothing new.
    expect(stripAnsi(e.run(["pr", "sync"], { env: s.env }).stdout)).toContain("nothing new");
  });

  test("gh not logged in is an error that says so, and records nothing", () => {
    const e = setupE2E();
    const repo = makeRepoFixture(e.home, "app", { yaml: MINIMAL_YAML, withOrigin: true });
    expect(e.run(["projects", "add", repo]).status).toBe(0);
    expect(e.run(["workspace", "create", "login", "--no-template"], { cwd: repo }).status).toBe(0);
    const s = makeStandins();
    const r = e.run(["pr", "sync"], { env: s.env });
    expect(r.status).not.toBe(0);
    expect(stripAnsi(r.stderr)).toContain("Couldn't ask GitHub about pull requests: gh (stand-in): no answer scripted");
    expect(stripAnsi(r.stdout + r.stderr)).toContain("Log in first: gh auth login");
  });
});
