/**
 * The pull request poller (daemon/poller.ts): its cadence, GitHub's rate
 * limit, gh missing or logged out, a restart, and the S3 check's shape: a
 * review on the Deck within two minutes with no page open, a page that
 * never calls gh, and a review never typed into an agent's pane.
 *
 * In process, GitHub is a fake behind the GhRunner seam and time is a
 * scripted clock: each sleep moves it on, then runs the test's next step.
 * Through the CLI, it is the gh (and tmux) stand-in.
 */
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";

setDefaultTimeout(20_000);
import { readdirSync, writeFileSync } from "fs";
import { join } from "path";
import type { Terminal } from "../src/core/agents/terminal";
import { resetDbPath, setDbPath } from "../src/core/db";
import { readFacts } from "../src/core/facts";
import { appendEvent, eventsSince, type EventRow } from "../src/core/ledger/events";
import { createRun } from "../src/core/ledger/runs";
import { deck, type ReviewCard } from "../src/core/needs";
import { gitHubQuiet, readGitHubStatus } from "../src/core/github-status";
import { defaultGhRunner, GH_MISSING } from "../src/core/pr";
import { getStoredPRs } from "../src/core/pr-sync";
import { standingLine } from "../src/core/merged";
import { markWorkspaceRemoved } from "../src/core/registry";
import { createTicket } from "../src/core/tickets";
import { resetUserConfigPath, setUserConfigPath } from "../src/core/user-config";
import { addRepo } from "../src/core/workspace-add-repo";
import { createWorkspace } from "../src/core/workspace-create";
import type { Workspace } from "../src/core/workspaces";
import { FAST_MS, prPoller, SLOW_MS } from "../src/daemon/poller";
import type { Clock } from "../src/daemon/supervisor";
import { handleRequest } from "../src/server/app";
import { findDevice } from "../src/core/devices";
import { webContext, type WebContext } from "../src/web/context";
import { regionsNow } from "../src/web/routes";
import { makeRepoFixture, MINIMAL_YAML, setupE2E, stripAnsi, type E2E } from "./e2e-helpers";
import { fakeGitHub, iso, movePR, rawPR, review, type FakeGitHub } from "./fake-github";
import { eventually, makeStandins, type Standins } from "./standins";
import { startV1Agent } from "./v1-agents";
import { commitAll, git, setupWorld, teardownWorld, type World } from "./workspace-fixtures";

let world: World;
beforeEach(() => {
  world = setupWorld();
});
afterEach(() => teardownWorld());

async function workspace(): Promise<{ ws: Workspace; ticket: number }> {
  const { repo, config } = world.project("app");
  const ticket = createTicket({ project: "app", title: "Login" });
  const { workspace: ws } = await createWorkspace({ projectRoot: repo, config, branch: "feat", ticketId: ticket.id });
  return { ws, ticket: ticket.id };
}

/**
 * Time that moves only when the poller sleeps. Each sleep moves it on by
 * the sleep's length, then runs the next step; with none left, it stops
 * the poller.
 */
function scriptedClock(steps: Array<() => void | Promise<void>>) {
  let now = Date.now();
  const ac = new AbortController();
  const slept: number[] = [];
  const clock: Clock = {
    now: () => now,
    sleep: async (ms) => {
      slept.push(ms);
      now += ms;
      const step = steps.shift();
      if (step) await step();
      else ac.abort();
    },
  };
  return { clock, signal: ac.signal, slept, now: () => now };
}

/** The gh calls since `from`, as their first two words ("pr list", "api rate_limit"). */
const callsOf = (hub: FakeGitHub, from = 0) => hub.calls.slice(from).map((c) => c.args.slice(0, 2).join(" "));

/** A terminal backend with nothing on it: the Deck's facts ask hc nothing that matters here. */
const empty: Terminal = {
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

async function reviewCards(): Promise<ReviewCard[]> {
  const d = deck(await readFacts({ terminals: { hc: empty, tmux: { ...empty, id: "tmux" } }, transcripts: () => null }));
  return [...d.shown, ...d.more].filter((c): c is ReviewCard => c.kind === "review");
}

describe("the S3 check, in process: a review is on the Deck within two minutes, with no page open", () => {
  test("a review that arrives after a round is recorded at the next, FAST_MS later, and its card is there for the next page", async () => {
    const { ticket } = await workspace();
    const hub = fakeGitHub();
    hub.prs.push(rawPR(7, "feat"));
    // Each event written, with how many times the poller had slept by then.
    const wrote: [string, number][] = [];
    const time = scriptedClock([
      // While it sleeps after its first round, codex leaves a review.
      () => hub.activity.set(7, { reviews: [review("PRR_1", "codex", "The fit leaks next-day fills.\nSee importer.ts.", "CHANGES_REQUESTED")] }),
    ]);
    await prPoller({ gh: hub.gh, clock: time.clock, onWrite: (e) => wrote.push([e.kind, time.slept.length]) }).run(time.signal);

    // The pull request at once; the review at the round after the one sleep, a minute later.
    expect(wrote).toEqual([["pr.opened", 0], ["review.arrived", 1]]);
    expect(time.slept[0]).toBe(FAST_MS);
    expect(FAST_MS).toBeLessThan(2 * 60_000);

    const [card] = await reviewCards();
    expect(card).toMatchObject({ ticket: { id: ticket }, pr: { number: 7 }, reviewer: "codex", check: false, firstLine: "The fit leaks next-day fills.", count: 1, move: { kind: "open-chat" } });
  });

  test("a failed check makes a Review card too, saying a check failed; the card leaves when the pull request closes", async () => {
    await workspace();
    const hub = fakeGitHub();
    hub.prs.push(rawPR(7, "feat"));
    hub.activity.set(7, { statusCheckRollup: [{ __typename: "CheckRun", name: "test", workflowName: "CI", conclusion: "FAILURE", completedAt: iso(Date.now() + 30_000) }] });
    const poller = prPoller({ gh: hub.gh });
    await poller.pass();
    expect(await reviewCards()).toMatchObject([{ pr: { number: 7 }, reviewer: "CI / test", check: true, firstLine: "CI / test failed", count: 1, checks: 1 }]);
    movePR(hub, 7, "CLOSED");
    await poller.pass();
    expect(await reviewCards()).toEqual([]);
  });
});

describe("how often", () => {
  test("a quiet workspace is asked every SLOW_MS; once a run is live in it, within a minute and then every FAST_MS", async () => {
    const { ws, ticket } = await workspace();
    const hub = fakeGitHub();
    // When, from the start, the poller asked GitHub about the workspace's branch.
    const askedAt: number[] = [];
    const gh: typeof hub.gh = (args, cwd) => {
      if (args[1] === "list") askedAt.push(time.now() - start);
      return hub.gh(args, cwd);
    };
    const steps: Array<() => void> = Array.from({ length: 12 }, () => () => {});
    // Twelve minutes in, an agent starts in it.
    steps.push(() => {
      createRun({ ticket_id: ticket, workspace_uid: ws.uid, project: "app", folder: ws.dir, harness: "claude", terminal_backend: "hc", terminal_id: "t1", trust: "ask", started_by: "you" });
    });
    steps.push(() => {}, () => {});
    const time = scriptedClock(steps);
    const start = time.now();
    await prPoller({ gh, clock: time.clock }).run(time.signal);
    // It wakes every FAST_MS to look for what is due, and asks GitHub nothing (not even its budget) until something is.
    expect(time.slept.every((ms) => ms === FAST_MS)).toBe(true);
    expect(askedAt).toEqual([0, SLOW_MS, 13 * FAST_MS, 14 * FAST_MS, 15 * FAST_MS]);
    expect(hub.calls.filter((c) => c.args[0] === "api")).toHaveLength(askedAt.length);
  });
});

describe("the S3 check with no agent: close every tab, and a review on a pull request is on the Deck within two minutes", () => {
  test("a workspace whose branch is pushed is asked every FAST_MS, so a pull request opened and reviewed after an empty poll is recorded within a minute", async () => {
    const { ws } = await workspace();
    git(join(ws.dir, ws.project), "push", "-q", "-u", "origin", "feat");
    const hub = fakeGitHub();
    const wrote: [string, number][] = [];
    const time = scriptedClock([
      // A minute after the empty poll, he opens a pull request and codex reviews it; no agent is in the workspace.
      () => {
        hub.prs.push(rawPR(7, "feat"));
        hub.activity.set(7, { reviews: [review("PRR_1", "codex", "Rename it.")] });
      },
      () => {},
    ]);
    const start = time.now();
    await prPoller({ gh: hub.gh, clock: time.clock, onWrite: (e) => wrote.push([e.kind, time.now() - start]) }).run(time.signal);
    expect(wrote).toEqual([["pr.opened", FAST_MS], ["review.arrived", FAST_MS]]);
    expect(FAST_MS).toBeLessThan(2 * 60_000);
    expect(await reviewCards()).toMatchObject([{ pr: { number: 7 }, reviewer: "codex" }]);
  });

  test("one repo's merge doesn't slow another's pushed branch: with app's pull request merged, lib's pushed branch keeps the workspace at FAST_MS (Codex C8)", async () => {
    const { ws } = await workspace();
    const lib = world.project("lib");
    const added = (await addRepo(ws, { project: "lib", repoPath: lib.repo, config: lib.config })).workspace;
    git(join(added.dir, "lib"), "push", "-q", "-u", "origin", "feat");
    const hub = fakeGitHub();
    hub.prs.push({ ...rawPR(7, "feat", "MERGED"), repo: join(world.dir, "app") });
    const wrote: [string, number, number][] = [];
    const time = scriptedClock([
      // A minute after app's merge is recorded, a pull request opens on lib's branch and codex reviews it.
      () => {
        hub.prs.push({ ...rawPR(9, "feat", "OPEN", { url: "https://github.com/acme/lib/pull/9" }), repo: lib.repo });
        hub.activity.set(`${lib.repo}#9`, { reviews: [review("PRR_9", "codex", "Rename it.")] });
      },
      () => {},
    ]);
    const start = time.now();
    await prPoller({ gh: hub.gh, clock: time.clock, onWrite: (e) => wrote.push([e.kind, JSON.parse(e.data).number, time.now() - start]) }).run(time.signal);
    expect(wrote.filter(([, n]) => n === 9)).toEqual([
      ["pr.opened", 9, FAST_MS],
      ["review.arrived", 9, FAST_MS],
    ]);
  });

  test("an open pull request whose workspace was removed is still asked about: a fresh poller records its merge, and its card leaves", async () => {
    const { ws } = await workspace();
    const hub = fakeGitHub();
    hub.prs.push(rawPR(7, "feat"));
    hub.activity.set(7, { reviews: [review("PRR_1", "codex", "Rename it.")] });
    await prPoller({ gh: hub.gh }).pass();
    expect(await reviewCards()).toHaveLength(1);
    markWorkspaceRemoved(ws.project, ws.branch);
    movePR(hub, 7, "MERGED");
    const before = hub.calls.length;
    const { wrote } = await prPoller({ gh: hub.gh }).pass();
    expect(callsOf(hub, before)).toEqual(["api rate_limit", "pr view"]);
    expect(wrote.map((e) => [e.kind, e.workspace_uid])).toEqual([["pr.merged", ws.uid]]);
    expect(getStoredPRs().map((p) => p.state)).toEqual(["MERGED"]);
    expect(await reviewCards()).toEqual([]);
  });
});

describe("stopping", () => {
  test("a gh call that hangs is stopped with the watcher: the poller lets go at once", async () => {
    await workspace();
    let calls = 0;
    // A gh that never answers, but is stopped when it is told to be (defaultGhRunner kills it: pr.test.ts).
    const hung: typeof defaultGhRunner = (_args, _cwd, signal) =>
      new Promise((resolve) => {
        calls++;
        signal?.addEventListener("abort", () => resolve({ exitCode: 137, stdout: "", stderr: "gh was stopped: devhq is stopping" }), { once: true });
      });
    const ac = new AbortController();
    const running = prPoller({ gh: hung }).run(ac.signal);
    await Bun.sleep(50);
    expect(calls).toBe(1);
    const at = Date.now();
    ac.abort();
    await running;
    expect(Date.now() - at).toBeLessThan(1_000);
  });
});

describe("stopping mid-pass (MERGED-2 review item 1)", () => {
  test("the watcher stopping while it asks GitHub leaves a merged line as it was: what git couldn't say then ends nothing", async () => {
    const { ws } = await workspace();
    const checkout = join(ws.dir, ws.project);
    const ready = appendEvent({ kind: "workspace.ready", actor: "daemon", project: ws.project, workspace_uid: ws.uid, data: { branch: "feat", dir: ws.dir, prs: [7], heads: { app: git(checkout, "rev-parse", "HEAD").trim() } } });
    let listing = false;
    // GitHub answers for its budget, then never answers the list, until the watcher stops it.
    const hung: typeof defaultGhRunner = (args, _cwd, signal) =>
      args[0] === "api"
        ? Promise.resolve({ exitCode: 0, stdout: JSON.stringify({ resources: { graphql: { limit: 5000, remaining: 5000, reset: 2_000_000_000 } } }), stderr: "" })
        : new Promise((resolve) => {
            listing = true;
            signal?.addEventListener("abort", () => resolve({ exitCode: 137, stdout: "", stderr: "gh was stopped: devhq is stopping" }), { once: true });
          });
    const ac = new AbortController();
    const running = prPoller({ gh: hung }).run(ac.signal);
    while (!listing) await Bun.sleep(10);
    ac.abort();
    await running;
    expect(eventsSince(0).filter((e) => e.kind === "workspace.unready")).toEqual([]);
    expect(standingLine(ws)?.id).toBe(ready.id);
  });
});

describe("GitHub's rate limit", () => {
  test("with less than a tenth of the budget left it asks nothing until the budget refills", async () => {
    await workspace();
    const hub = fakeGitHub();
    hub.prs.push(rawPR(7, "feat"));
    const resetAt = Math.ceil((Date.now() + 25 * 60_000) / 1000);
    hub.budget = { limit: 5000, remaining: 499, reset: resetAt };
    const notes: string[] = [];
    let beforeReset: string[] = [];
    const time = scriptedClock([
      () => {
        beforeReset = callsOf(hub);
        hub.budget = { limit: 5000, remaining: 5000, reset: resetAt + 3600 };
      },
    ]);
    const start = time.now();
    await prPoller({ gh: hub.gh, clock: time.clock, onNote: (l) => notes.push(l) }).run(time.signal);
    // Its first round read the budget and stopped there, then slept until the reset.
    expect(beforeReset).toEqual(["api rate_limit"]);
    expect(time.slept[0]).toBe(resetAt * 1000 - start);
    expect(notes[0]).toStartWith("GitHub's API budget is down to 499 of 5000: leaving it to the agents and you, and polling pull requests again at ");
    // Refilled, it asked.
    expect(callsOf(hub).slice(1)).toEqual(["api rate_limit", "pr list", "pr view"]);
    expect(notes).toHaveLength(2);
    expect(notes[1]).toBe("gh answers again: polling pull requests.");
    expect(getStoredPRs()).toHaveLength(1);
  });

  test("a call refused for a rate limit backs off, doubling, said once, until GitHub answers", async () => {
    await workspace();
    const hub = fakeGitHub();
    hub.prs.push(rawPR(7, "feat"));
    hub.refuseBudget = false;
    hub.refuse = { exitCode: 1, stdout: "", stderr: "You have exceeded a secondary rate limit. Please wait a few minutes before you try again." };
    const notes: string[] = [];
    const time = scriptedClock([() => {}, () => {}, () => (hub.refuse = null)]);
    await prPoller({ gh: hub.gh, clock: time.clock, onNote: (l) => notes.push(l) }).run(time.signal);
    expect(time.slept.slice(0, 3)).toEqual([60_000, 120_000, 240_000]);
    expect(notes).toHaveLength(2);
    expect(notes[0]).toStartWith("GitHub refused for its rate limit (You have exceeded a secondary rate limit. Please wait a few minutes before you try again.): pull requests are polled again at ");
    expect(notes[1]).toBe("gh answers again: polling pull requests.");
    expect(getStoredPRs()).toHaveLength(1);
  });
});

describe("gh missing or not logged in", () => {
  for (const [what, refuse, said] of [
    ["missing", { exitCode: GH_MISSING, stdout: "", stderr: "gh isn't on the PATH" }, "gh isn't on the PATH"],
    ["logged out", { exitCode: 4, stdout: "", stderr: "To get started with GitHub CLI, please run:  gh auth login" }, "gh isn't logged in (gh auth login)"],
  ] as const) {
    test(`${what}: said once, nothing recorded and no row changed, asked again FAST_MS later to be sure, then every SLOW_MS, and the watcher goes on`, async () => {
      await workspace();
      const hub = fakeGitHub();
      hub.prs.push(rawPR(7, "feat"));
      // What an earlier poll stored stays as it was.
      await prPoller({ gh: hub.gh }).pass();
      const stored = getStoredPRs();
      const events = eventsSince(0).length;
      movePR(hub, 7, "MERGED");
      hub.refuse = refuse;
      const notes: string[] = [];
      const time = scriptedClock([() => {}, () => {}, () => {}]);
      await prPoller({ gh: hub.gh, clock: time.clock, onNote: (l) => notes.push(l) }).run(time.signal);
      expect(notes).toEqual([`${said}, so pull requests are unknown: nothing is recorded for them until it is. Asking again in 1 min, then every 10 min.`]);
      expect(time.slept).toEqual([FAST_MS, SLOW_MS, SLOW_MS, SLOW_MS]);
      expect(getStoredPRs()).toEqual(stored);
      expect(eventsSince(0)).toHaveLength(events);
    });
  }

  test("a merged line is taken back by what is local while gh is missing: within FAST_MS, though GitHub is held for SLOW_MS (Gemini item 4)", async () => {
    const { ws } = await workspace();
    const checkout = join(ws.dir, "app");
    const hub = fakeGitHub();
    hub.prs.push(rawPR(7, "feat", "MERGED", { headRefOid: git(checkout, "rev-parse", "HEAD").trim() }));
    await prPoller({ gh: hub.gh }).pass();
    expect(standingLine(ws)).not.toBeNull();
    hub.refuse = { exitCode: GH_MISSING, stdout: "", stderr: "gh isn't on the PATH" };
    const asked = hub.calls.length;
    const written: EventRow[] = [];
    // A minute in, GitHub is held for SLOW_MS; a commit is made then.
    const time = scriptedClock([() => {}, () => {
      writeFileSync(join(checkout, "c.txt"), "after\n");
      commitAll(checkout, "After the merge");
    }, () => {}]);
    await prPoller({ gh: hub.gh, clock: time.clock, onWrite: (e) => written.push(e) }).run(time.signal);
    expect(written.map((e) => [e.kind, JSON.parse(e.data).why])).toEqual([["workspace.unready", "feat has commits since it merged."]]);
    // It woke every FAST_MS while the line stood, asking GitHub nothing while held; then slept out the hold.
    expect(time.slept.slice(0, 3)).toEqual([FAST_MS, FAST_MS, SLOW_MS - FAST_MS]);
    expect(callsOf(hub, asked)).toEqual(["api rate_limit", "api rate_limit", "api rate_limit"]);
    expect(standingLine(ws)).toBeNull();
  });

  test("it keeps when GitHub last answered and why it can't since: quiet once it has failed twice running, never for gh missing, and over at the next good round", async () => {
    await workspace();
    const hub = fakeGitHub();
    const file = join(world.dir, "github.json");
    const poller = (clock?: Clock) => prPoller({ gh: hub.gh, statusFile: file, ...(clock ? { clock } : {}) });
    await poller().pass();
    const good = readGitHubStatus(file);
    expect(good).toEqual({ checkedAt: expect.any(Number), failing: null });
    hub.refuse = { exitCode: 4, stdout: "", stderr: "To get started with GitHub CLI, please run:  gh auth login" };
    // A minute later, to be sure, then every SLOW_MS: the second failure in a row is the banner's.
    const seen: (ReturnType<typeof gitHubQuiet>)[] = [];
    const time = scriptedClock([() => void seen.push(gitHubQuiet(readGitHubStatus(file))), () => void seen.push(gitHubQuiet(readGitHubStatus(file)))]);
    await poller(time.clock).run(time.signal);
    expect(seen).toEqual([null, { loggedOut: true, since: good.checkedAt }]);
    expect(readGitHubStatus(file).failing).toMatchObject({ rounds: 3, kind: "unauthenticated" });
    hub.refuse = { exitCode: 1, stdout: "", stderr: "error connecting to api.github.com" };
    await poller().pass();
    expect(gitHubQuiet(readGitHubStatus(file))).toEqual({ loggedOut: false, since: good.checkedAt });
    hub.refuse = { exitCode: GH_MISSING, stdout: "", stderr: "gh isn't on the PATH" };
    await poller().pass();
    expect(gitHubQuiet(readGitHubStatus(file))).toBeNull();
    hub.refuse = null;
    await poller().pass();
    expect(readGitHubStatus(file)).toEqual({ checkedAt: expect.any(Number), failing: null });
  });

  test("a round whose pull request calls fail couldn't ask, though the budget answered: twice running, the banner says GitHub isn't answering (Codex C10)", async () => {
    await workspace();
    const hub = fakeGitHub();
    const file = join(world.dir, "github.json");
    hub.refuseBudget = false;
    hub.refuse = { exitCode: 1, stdout: "", stderr: "HTTP 502: Bad Gateway (https://api.github.com/graphql)" };
    await prPoller({ gh: hub.gh, statusFile: file }).pass();
    await prPoller({ gh: hub.gh, statusFile: file }).pass();
    expect(readGitHubStatus(file).failing).toMatchObject({ rounds: 2, kind: "failed", why: "HTTP 502: Bad Gateway (https://api.github.com/graphql)" });
    expect(gitHubQuiet(readGitHubStatus(file))).toEqual({ loggedOut: false, since: null });
    hub.refuse = null;
    await prPoller({ gh: hub.gh, statusFile: file }).pass();
    expect(readGitHubStatus(file)).toEqual({ checkedAt: expect.any(Number), failing: null });
  });

  test("a repo gh can't answer for (no GitHub remote) is said once for its workspace, and the others go on", async () => {
    await workspace();
    const hub = fakeGitHub();
    hub.refuseBudget = false;
    hub.refuse = { exitCode: 1, stdout: "", stderr: "none of the git remotes configured for this repository point to a known GitHub host" };
    const notes: string[] = [];
    const time = scriptedClock(Array.from({ length: 11 }, () => () => {}));
    await prPoller({ gh: hub.gh, clock: time.clock, onNote: (l) => notes.push(l) }).run(time.signal);
    expect(notes).toEqual(["Some pull requests of feat are unknown: none of the git remotes configured for this repository point to a known GitHub host."]);
    // A repo that isn't on GitHub is nothing of GitHub's failing: no banner for it.
    expect(readGitHubStatus().failing).toBeNull();
  });
});

describe("a restart", () => {
  test("a fresh poller asks about every workspace at once, and writes nothing the last one did", async () => {
    await workspace();
    const hub = fakeGitHub();
    hub.prs.push(rawPR(7, "feat"));
    hub.activity.set(7, { reviews: [review("PRR_1", "alice", "Nit.")] });
    expect((await prPoller({ gh: hub.gh }).pass()).wrote.map((e) => e.kind)).toEqual(["pr.opened", "review.arrived"]);
    const again = await prPoller({ gh: hub.gh }).pass();
    expect(again).toEqual({ wrote: [], asked: 1 });
    expect(eventsSince(0).filter((e) => e.kind === "review.arrived")).toHaveLength(1);
  });
});

// ── Through the CLI: the gh and tmux stand-ins ──────────────────────────────

/** A project with a workspace on `login` linked to its ticket devhq-1, in an e2e home. */
function e2eWorkspace(): { e: E2E; repo: string } {
  const e = setupE2E();
  const repo = makeRepoFixture(e.home, "app", { yaml: MINIMAL_YAML, withOrigin: true });
  expect(e.run(["projects", "add", repo]).status).toBe(0);
  expect(e.run(["ticket", "new", "Login"], { cwd: repo }).status).toBe(0);
  expect(e.run(["workspace", "create", "login", "--ticket", "devhq-1", "--no-template"], { cwd: repo }).status).toBe(0);
  return { e, repo };
}

/** GitHub, through the stand-in: PR 212 open on `login`, with codex's review and a failed check (minutes ago, so the logbook tells them). */
function scriptGitHub(s: Standins): void {
  const ago = (min: number) => iso(Date.now() - min * 60_000);
  s.script("gh", {
    answers: [
      { args: ["api", "rate_limit"], stdout: JSON.stringify({ resources: { graphql: { limit: 5000, remaining: 4990, reset: 2_000_000_000 } } }) },
      {
        args: ["pr", "list", "--head", "login"],
        stdout: JSON.stringify([{ number: 212, title: "Add login", state: "OPEN", url: "https://github.com/acme/app/pull/212", headRefName: "login", isDraft: false, createdAt: ago(10) }]),
      },
      {
        args: ["pr", "view", "212"],
        stdout: JSON.stringify({
          reviews: [{ ...review("PRR_kwDOcodex1", "codex", "The fit leaks next-day fills."), submittedAt: ago(5) }],
          statusCheckRollup: [{ __typename: "CheckRun", name: "test", workflowName: "CI", status: "COMPLETED", conclusion: "FAILURE", completedAt: ago(4) }],
        }),
      },
    ],
  });
}

/** Point this process's ledger (and gh's environment) at the e2e home and its stand-ins, for a page request. */
async function inHome<T>(e: E2E, s: Standins, fn: () => Promise<T>): Promise<T> {
  setDbPath(join(e.home, ".devhq", "devhq.db"));
  setUserConfigPath(join(e.home, ".devhq", "config.yaml"));
  const before = { PATH: process.env.PATH, DEVHQ_STANDIN_DIR: process.env.DEVHQ_STANDIN_DIR };
  Object.assign(process.env, s.env);
  try {
    return await fn();
  } finally {
    Object.assign(process.env, before);
    resetDbPath();
    resetUserConfigPath();
  }
}

describe("through the CLI", () => {
  test("watch --once records the review from gh alone; the Deck shows its card, and neither the Deck nor the Chart calls gh", async () => {
    const { e } = e2eWorkspace();
    const s = makeStandins();
    scriptGitHub(s);
    const once = e.run(["watch", "--once", "--json"], { env: s.env });
    expect(once.status).toBe(0);
    const line = JSON.parse(once.stdout.trim());
    expect(line.wrote.map((w: { kind: string }) => w.kind)).toEqual(["pr.opened", "review.arrived", "review.arrived"]);
    expect(line.wrote[1]).toMatchObject({ actor: "daemon", data: { number: 212, reviewer: "codex", review: "PRR_kwDOcodex1" } });
    expect(line.wrote[2]).toMatchObject({ actor: "daemon", data: { number: 212, check: "CI / test" } });
    const asked = s.calls("gh").length;
    expect(s.calls("gh").map((c) => c.argv.slice(0, 2).join(" "))).toEqual(["api rate_limit", "pr list", "pr view"]);

    await inHome(e, s, async () => {
      const web: WebContext = webContext({
        backends: { hc: empty, tmux: { ...empty, id: "tmux" } },
        openTranscripts: () => null,
        tidy: { doctor: () => [] },
        supervising: true,
        regions: regionsNow,
      });
      try {
        const req = (path: string) => handleRequest(new Request(`http://127.0.0.1:18558${path}`, { headers: { host: "127.0.0.1:18558" } }), "::ffff:127.0.0.1", { served: { names: new Set(["127.0.0.1"]), domain: "dev.localhost", machine: "devbox" }, requirePairing: false, findDevice }, () => web);
        const page = await (await req("/")).text();
        expect(page).toContain("PR 212 · codex reviewed");
        expect(page).toContain("The fit leaks next-day fills.");
        expect(page).toContain("The first of 2 comments and failed checks.");
        // The logbook tells both.
        expect(page).toContain("codex reviewed ");
        expect(page).toContain("CI / test failed on ");
        // The Chart link lands on the first view in his list (C7), which reads the ledger alone.
        expect((await req("/chart")).headers.get("location")).toBe("/chart/view/1");
        expect((await req("/chart/view/1")).status).toBe(200);
      } finally {
        web.stop();
      }
    });
    // No page request ran gh.
    expect(s.calls("gh")).toHaveLength(asked);
  });

  test("devhq watch, following, polls GitHub with no page open and prints each event as it writes it", async () => {
    const { e } = e2eWorkspace();
    const s = makeStandins();
    scriptGitHub(s);
    const watcher = Bun.spawn(["bun", "run", join(import.meta.dir, "..", "src", "index.ts"), "watch", "--json"], {
      env: { ...process.env, ...s.env, HOME: e.home, DEVHQ_HOME: e.home },
      stdout: "pipe",
      stderr: "pipe",
    });
    let out = "";
    const reading = (async () => {
      const decoder = new TextDecoder();
      for await (const chunk of watcher.stdout) out += decoder.decode(chunk, { stream: true });
    })();
    try {
      expect(await eventually(() => out.split("\n").filter((l) => l.includes('"review.arrived"')).length === 2, 20_000)).toBe(true);
      const kinds = out.split("\n").filter((l) => l !== "").map((l) => JSON.parse(l).kind);
      expect(kinds).toEqual(["pr.opened", "review.arrived", "review.arrived"]);
    } finally {
      watcher.kill("SIGTERM");
      expect(await watcher.exited).toBe(0);
      await reading;
    }
  }, 30_000);

  test("devhq serve: with no page open its watcher records the review; the Deck then shows the card and asks gh nothing", async () => {
    const { e } = e2eWorkspace();
    const s = makeStandins();
    scriptGitHub(s);
    const port = 20000 + Math.floor(Math.random() * 9000);
    const server = Bun.spawn(["bun", "run", join(import.meta.dir, "..", "src", "index.ts"), "serve", "--port", String(port)], {
      env: { ...process.env, ...s.env, HOME: e.home, DEVHQ_HOME: e.home },
      stdout: "pipe",
      stderr: "pipe",
    });
    let out = "";
    const drain = async (stream: ReadableStream<Uint8Array>) => {
      const decoder = new TextDecoder();
      for await (const chunk of stream) out += decoder.decode(chunk, { stream: true });
    };
    const reading = Promise.all([drain(server.stdout), drain(server.stderr)]);
    try {
      expect(await eventually(() => (stripAnsi(out).match(/review\.arrived/g) ?? []).length === 2, 20_000)).toBe(true);
      const asked = s.calls("gh").length;
      const page = await (await fetch(`http://127.0.0.1:${port}/`)).text();
      expect(page).toContain("PR 212 · codex reviewed");
      expect(page).toContain("The fit leaks next-day fills.");
      expect(s.calls("gh")).toHaveLength(asked);
    } finally {
      server.kill("SIGTERM");
      expect(await server.exited).toBe(0);
      await reading;
    }
  }, 30_000);

  test("gh logged out: watch --once says so on stderr, records nothing, and still exits 0", () => {
    const { e } = e2eWorkspace();
    const s = makeStandins();
    const once = e.run(["watch", "--once", "--json"], { env: s.env });
    expect(once.status).toBe(0);
    expect(JSON.parse(once.stdout.trim())).toMatchObject({ ok: true, wrote: [] });
    expect(stripAnsi(once.stderr)).toContain("gh isn't logged in (gh auth login), so pull requests are unknown");
  });

  test("pr ack marks the review read and types nothing into the agent's live pane: no review file, no send-keys", () => {
    const { e } = e2eWorkspace();
    const s = makeStandins();
    scriptGitHub(s);
    expect(e.run(["pr", "sync"], { env: s.env }).status).toBe(0);
    // v1's agent, live in its tmux window (the stand-in's), where the old ack typed its prompt.
    s.script("claude", { then: "hang" });
    startV1Agent(e, s, { slug: "devhq-1", branch: "login" });
    const typedBefore = s.calls("tmux").filter((c) => c.argv[0] === "send-keys").length;
    // The positive control: the stand-in records keys typed, as the line that started the agent was.
    expect(typedBefore).toBeGreaterThan(0);
    const ack = e.run(["pr", "ack", "devhq-1"], { env: s.env });
    try {
      expect(ack.status).toBe(0);
      expect(stripAnsi(ack.stdout)).toContain("Marked 2 reviews on devhq-1 read. Nothing was sent to the agent.");
      expect(s.calls("tmux").filter((c) => c.argv[0] === "send-keys")).toHaveLength(typedBefore);
      // The old ack wrote the review into the workspace for the agent to read: nothing writes it now.
      expect((readdirSync(e.home, { recursive: true }) as string[]).filter((p) => p.endsWith(join(".devhq", "reviews")))).toEqual([]);
      const reviews = stripAnsi(e.run(["pr", "reviews", "devhq-1"], { env: s.env }).stdout);
      expect(reviews).toContain("✓ acked");
    } finally {
      s.shutdown();
    }
  });
});
