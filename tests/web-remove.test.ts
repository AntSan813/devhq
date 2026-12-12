/**
 * Removing a workspace from the pages (N3, W16) against real workspaces in
 * temp git repos: Tidy's two presses on a merged workspace's line, and Mark
 * it removed, through the routes as a browser posts them. The press asks
 * GitHub now, through the gh stand-in (tests/standins/gh.ts).
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { rmSync, writeFileSync } from "fs";
import { join } from "path";
import type { Terminal } from "../src/core/agents/terminal";
import { findDevice } from "../src/core/devices";
import { appendEvent, type EventRow } from "../src/core/ledger/events";
import { createRun } from "../src/core/ledger/runs";
import { resetLogPath, setLogPath } from "../src/core/logger";
import { getDb } from "../src/core/db";
import { LINE_GONE, standingLine } from "../src/core/merged";
import { syncWorkspacePRs } from "../src/core/pr-sync";
import { createTicket } from "../src/core/tickets";
import { addRepo } from "../src/core/workspace-add-repo";
import { createWorkspace } from "../src/core/workspace-create";
import type { CleanupResult } from "../src/core/workspace-verbs";
import { getWorkspaceByUid, type Workspace } from "../src/core/workspaces";
import { handleRequest } from "../src/server/app";
import type { GuardContext, ServedHosts } from "../src/server/guard";
import { webContext, type WebContext } from "../src/web/context";
import { regionsNow, verbContext } from "../src/web/routes";
import { verbNamed } from "../src/core/verbs";
import type { DevhqError } from "../src/ui";
import { fakeGitHub, rawPR, type FakeGitHub, type RawPR } from "./fake-github";
import { makeStandins, type Standins } from "./standins";
import { commitAll, git, setupWorld, teardownWorld, type World } from "./workspace-fixtures";

const SERVED: ServedHosts = { names: new Set(["localhost", "127.0.0.1"]), domain: "dev.localhost", machine: "devbox" };
const guard: GuardContext = { served: SERVED, requirePairing: false, findDevice };
const LOCAL = "::ffff:127.0.0.1";
const HOST = "127.0.0.1:18558";

const idle: Terminal = {
  id: "hc",
  label: "Herdr Core",
  can: { status: true, machines: true, events: false, attach: false, manageHosts: false, daemonControl: false },
  run: async () => ({ machine: null, id: "t1" }),
  get: async () => null,
  list: async () => [],
  read: async () => ({ text: "", complete: true }),
  kill: async () => {},
  attachArgv: (ref) => ["hc", "attach", ref.id],
  machines: async () => [],
  send: async () => "sent",
  interrupt: async () => {},
};

let world: World;
let web: WebContext;
let standins: Standins;
/** This process's gh environment before the test's stand-ins took it. */
let ghEnv: { PATH?: string; DEVHQ_STANDIN_DIR?: string };

/** The pages as the service serves them, on the clock `now` gives (the real one unless it says). */
const pages = (now?: () => number): WebContext =>
  webContext({
    backends: { hc: idle, tmux: { ...idle, id: "tmux" } },
    openTranscripts: () => null,
    tidy: { doctor: () => [] },
    readFuel: async () => [],
    supervising: true,
    regions: regionsNow,
    ...(now ? { now } : {}),
  });

beforeEach(() => {
  world = setupWorld();
  setLogPath(join(world.dir, "logs"));
  web = pages();
  // The press's gh is this process's: the stand-in, answering from this test's fixture.
  standins = makeStandins();
  ghEnv = { PATH: process.env.PATH, DEVHQ_STANDIN_DIR: process.env.DEVHQ_STANDIN_DIR };
  Object.assign(process.env, standins.env);
});

afterEach(() => {
  Object.assign(process.env, ghEnv);
  web.stop();
  resetLogPath();
  teardownWorld();
});

/** A request as the service serves it: an upgrade's undefined never comes back for these. */
async function call(path: string, o: { method?: string; headers?: Record<string, string>; body?: BodyInit } = {}): Promise<Response> {
  const req = new Request(`http://${HOST}${path}`, { method: o.method ?? "GET", headers: { host: HOST, ...o.headers }, body: o.body });
  return (await handleRequest(req, LOCAL, guard, () => web))!;
}

const post = (path: string, fields: Record<string, string> = {}) =>
  call(path, {
    method: "POST",
    headers: { origin: `http://${HOST}`, "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    body: new URLSearchParams(fields).toString(),
  });

const page = async (path: string) => (await call(path)).text();

async function workspace(branch = "feat"): Promise<Workspace> {
  const { repo, config } = world.project(`app-${branch}`);
  return (await createWorkspace({ projectRoot: repo, config, branch, layout: "folder" })).workspace;
}

/** The checkout of `ws`'s own repo. */
const checkoutOf = (ws: Workspace) => join(ws.dir, ws.project);

/** The commit `ws`'s repo has out. */
const headOf = (ws: Workspace) => git(checkoutOf(ws), "rev-parse", "HEAD").trim();

/** The poller's workspace.ready for `ws`, its head as it is now recorded: Tidy's merged line. */
const ready = (ws: Workspace): EventRow =>
  appendEvent({ kind: "workspace.ready", actor: "daemon", project: ws.project, workspace_uid: ws.uid, data: { branch: ws.branch, dir: ws.dir, prs: [7], heads: { [ws.project]: headOf(ws) } } });

/** GitHub, as the gh stand-in answers `gh pr list` for every branch: these pull requests. */
const github = (...prs: RawPR[]) => standins.script("gh", { answers: [{ args: ["pr", "list"], stdout: JSON.stringify(prs) }] });

/** `ws`'s pull request #7, merged from its head as it is now. */
const mergedPR = (ws: Workspace, o: Partial<RawPR> = {}) => rawPR(7, ws.branch, "MERGED", { headRefOid: headOf(ws), ...o });

const removedAt = (ws: Workspace) => getWorkspaceByUid(ws.uid)!.removed_at;

const removePath = (line: EventRow) => `/workspaces/merged/${line.id}/remove`;

/** Both presses: the first's token, brought back by the second. */
async function pressTwice(line: EventRow): Promise<Record<string, unknown>> {
  const first = (await (await post(removePath(line))).json()) as { confirm: string };
  return (await post(removePath(line), { token: first.confirm })).json();
}

/** A press as a form posts it with scripts off: the redirect's address. */
const formPress = async (line: EventRow, fields: Record<string, string>) =>
  (
    await call(removePath(line), {
      method: "POST",
      headers: { origin: `http://${HOST}`, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ card: `merged:${line.id}`, ...fields }).toString(),
    })
  ).headers.get("location")!;

/** Both presses with scripts off: the Deck the second lands on. */
async function formPressTwice(line: EventRow): Promise<string> {
  const armed = new URL(await formPress(line, {}), `http://${HOST}`).searchParams.get("token")!;
  return page(await formPress(line, { token: armed }));
}

/** workspace.cleanup as the command line runs it: null once it removed it, else its refusal. */
const cleanup = (args: Record<string, unknown>) => verbNamed("workspace.cleanup").handler(args, verbContext(web, null)).then(() => null, (e: DevhqError) => e);

/** A clone of `project`'s origin, standing in for GitHub merging or someone pushing from elsewhere. */
function elsewhere(project: string): string {
  const dir = join(world.dir, `${project}-elsewhere`);
  git(world.dir, "clone", "-q", join(world.dir, `${project}-remote.git`), dir);
  return dir;
}

/** Two commits on `ws`'s branch, pushed: what its pull request holds. */
function pushedWork(ws: Workspace): void {
  const checkout = checkoutOf(ws);
  writeFileSync(join(checkout, "a.txt"), "one\n");
  commitAll(checkout, "One");
  writeFileSync(join(checkout, "b.txt"), "two\n");
  commitAll(checkout, "Two");
  git(checkout, "push", "-q", "-u", "origin", ws.branch);
}

describe("a refused Remove it leaves the line, with the refusal (Gemini G8)", () => {
  test("refused for uncommitted work, the workspace stays and so does its line, the refusal beneath it; once committed away, two presses remove it", async () => {
    const ws = await workspace();
    const line = ready(ws);
    github(mergedPR(ws));
    const dirty = join(ws.dir, ws.project, "unsaved.txt");
    writeFileSync(dirty, "work\n");
    // The fact in his words: no list of paths, and no command line's flag (CUT-44 fix, item 4).
    const said = "It has unsaved work in app-feat: 1 file not committed. Commit and push it first.";
    expect(await pressTwice(line)).toMatchObject({ ok: false, error: { code: "WORKSPACE_HAS_WORK", message: said } });
    expect(removedAt(ws)).toBeNull();
    expect(await page("/")).toContain(`action="${removePath(line)}"`);
    // With scripts off, the second press's answer is the Deck, the line there with why beneath it.
    const refused = await formPressTwice(line);
    expect(refused).toContain(`is merged. Every commit is on a remote.</p><p class="field-error" role="alert">${said}</p>`);
    expect(refused).not.toContain("--force");
    // The command line keeps its own: each file, and the flag that removes it anyway; --merged, which is never
    // forced, names no flag (Gemini item 7).
    const cli = await cleanup({ branch: "feat" });
    expect([cli?.message, cli?.detail?.hint]).toEqual([expect.stringContaining("?? unsaved.txt"), "Commit and push it, or pass --force to remove the workspace anyway."]);
    const merged = await cleanup({ merged: line.id });
    expect([merged?.code, merged?.message, merged?.detail?.hint]).toEqual(["WORKSPACE_HAS_WORK", expect.stringContaining("?? unsaved.txt"), "Commit and push it first."]);
    rmSync(dirty);
    expect(await pressTwice(line)).toMatchObject({ ok: true, toast: "Workspace feat removed. Its commits are all on a remote." });
    expect(removedAt(ws)).not.toBeNull();
    expect(await page("/")).not.toContain(removePath(line));
  });

  test("a line that stands no longer (a pull request opened on it since) is refused on its first press, and removes nothing", async () => {
    const ws = await workspace();
    const line = ready(ws);
    appendEvent({ kind: "pr.opened", actor: "daemon", project: ws.project, workspace_uid: ws.uid, data: { number: 8 } });
    expect(await (await post(removePath(line))).json()).toMatchObject({ ok: false, error: { code: "NOT_MERGED" } });
    expect(removedAt(ws)).toBeNull();
    expect(await page("/")).not.toContain(removePath(line));
  });
});

describe("Mark it removed asks once, so it never removes a folder that is there (Gemini G1)", () => {
  test("refused whatever fields come: no project, an empty one, or the right one; the workspace and its notes stay, and the page says it with no command line (Gemini item 7)", async () => {
    const ws = await workspace();
    writeFileSync(join(ws.dir, "NOTES.md"), "# Notes\n\nThe fix needed a migration.\n");
    for (const fields of [{ branch: "feat" }, { branch: "feat", project: "" }, { branch: "feat", project: ws.project }] as Record<string, string>[]) {
      expect(await (await post("/workspaces/cleanup", fields)).json()).toMatchObject({
        ok: false,
        error: { code: "WORKSPACE_FOLDER_PRESENT", message: "The folder of feat is still there, so devhq won't mark it removed. It is back, so there is nothing to mark." },
      });
      expect(removedAt(ws)).toBeNull();
    }
  });

  test("a workspace whose folder is gone is marked removed, found by its branch alone too", async () => {
    const ws = await workspace();
    rmSync(ws.dir, { recursive: true, force: true });
    expect(await (await post("/workspaces/cleanup", { branch: "feat" })).json()).toMatchObject({ ok: true, toast: "Marked feat removed. Its folder was already gone." });
    expect(removedAt(ws)).not.toBeNull();
  });
});

describe("Remove it's token is good once, and its armed Deck shows it (Gemini G4, G6)", () => {
  test("a second press sent twice removes once: the copy is refused, the line standing no longer, and removes nothing more", async () => {
    const ws = await workspace();
    const line = ready(ws);
    github(mergedPR(ws));
    const { confirm } = (await (await post(removePath(line))).json()) as { confirm: string };
    expect(await (await post(removePath(line), { token: confirm })).json()).toMatchObject({ ok: true, toast: "Workspace feat removed. Its commits are all on a remote." });
    const copy = await (await post(removePath(line), { token: confirm })).json();
    expect(copy).toMatchObject({ ok: false, error: { code: "NOT_MERGED" } });
  });

  test("with scripts off, the first press's armed Deck has Tidy open, so the second press and what else goes are in sight", async () => {
    const ws = await workspace();
    writeFileSync(join(ws.dir, "NOTES.md"), "# Notes\n\nThe fix needed a migration.\n");
    const armed = await page(await formPress(ready(ws), {}));
    expect(armed).toContain('<details class="fold tidy" data-key="fold-tidy" open>');
    expect(armed).toMatch(/data-armed="1" data-armed-ms="\d+" data-label="Remove it">/);
    expect(armed).toContain("NOTES.md goes with it.");
    // Not armed, it is closed, as Tidy is by default.
    expect(await page("/")).toContain('<details class="fold tidy" data-key="fold-tidy"><summary>');
  });
});

describe("the press removes only what is merged by what is true when it is pressed (MERGED-2)", () => {
  test("GitHub asked now: a pull request open on it, or one reopened since the line was written, refuses the press; nothing is removed and the line stays", async () => {
    const ws = await workspace();
    // Written while #5 was closed, given up: it held nothing back. GitHub has reopened it since, and no poll has run.
    const line = ready(ws);
    github(mergedPR(ws), rawPR(5, "feat", "OPEN"));
    const said = "feat has a pull request open: #5.";
    expect(await pressTwice(line)).toMatchObject({ ok: false, error: { code: "NOT_MERGED", message: said } });
    expect(removedAt(ws)).toBeNull();
    expect(await page("/")).toContain(`action="${removePath(line)}"`);
    expect(await formPressTwice(line)).toContain(`<p class="field-error" role="alert">${said}</p>`);
    expect(standins.calls("gh").map((c) => c.argv.slice(0, 4).join(" "))).toContain("pr list --head feat");
    expect(removedAt(ws)).toBeNull();
  });

  test("gh failing or logged out refuses: devhq can't reach GitHub, and never takes the rows stored of it instead", async () => {
    const ws = await workspace();
    // The poller found it merged, so the rows say so.
    const hub = fakeGitHub();
    hub.prs.push(mergedPR(ws));
    const [line] = (await syncWorkspacePRs(ws, { actor: "daemon", gh: hub.gh })).wrote.filter((e) => e.kind === "workspace.ready");
    const said = "devhq can't reach GitHub to check feat is merged.";
    standins.script("gh", { answers: [{ args: ["pr", "list"], exitCode: 1, stderr: "HTTP 502: Bad Gateway (https://api.github.com/graphql)" }] });
    expect(await pressTwice(line)).toMatchObject({ ok: false, error: { code: "GITHUB_UNANSWERED", message: said } });
    // No answer scripted: the stand-in fails as a logged-out gh does.
    standins.script("gh", { answers: [] });
    expect(await pressTwice(line)).toMatchObject({ ok: false, error: { code: "GITHUB_UNANSWERED", message: said } });
    const cli = await cleanup({ merged: line.id });
    expect([cli?.message, cli?.detail?.why]).toEqual([said, expect.stringContaining("no answer scripted")]);
    expect(removedAt(ws)).toBeNull();
  });

  test("commits since it merged, pushed or not, refuse the press under the workspace's lock, saying so, and end its line, which no poller had yet: nothing is removed, and Tidy stops offering it (TIDY-3 review, finding 5)", async () => {
    const ws = await workspace();
    let line = ready(ws);
    github(mergedPR(ws));
    const checkout = checkoutOf(ws);
    const merged = headOf(ws);
    const refused = { ok: false, error: { code: "NOT_MERGED", message: "feat has commits since it merged." } };
    writeFileSync(join(checkout, "later.txt"), "more work\n");
    commitAll(checkout, "More work after the merge");
    git(checkout, "push", "-q", "origin", "feat");
    expect(await pressTwice(line)).toMatchObject(refused);
    expect(removedAt(ws)).toBeNull();
    expect(standingLine(ws)).toBeNull();
    expect(await page("/")).not.toContain(removePath(line));
    // Not pushed, the line written again first: the same. With scripts off, the refusal is said in the toast, its line gone.
    git(checkout, "reset", "-q", "--hard", merged);
    line = ready(ws);
    writeFileSync(join(checkout, "local.txt"), "here only\n");
    commitAll(checkout, "Only here");
    const deck = await formPressTwice(line);
    expect(deck).toContain("feat has commits since it merged.");
    expect(deck).not.toContain(removePath(line));
    expect(standingLine(ws)).toBeNull();
    expect(removedAt(ws)).toBeNull();
  });

  test("a run live in it: the first press is refused, never armed, as Tidy hides the line (Gemini item 6); one begun after the first press refuses the second", async () => {
    const ws = await workspace();
    const line = ready(ws);
    github(mergedPR(ws));
    const ticket = createTicket({ project: ws.project, title: "T" });
    const runIn = () => createRun({ ticket_id: ticket.id, workspace_uid: ws.uid, project: ws.project, folder: ws.dir, harness: "claude", terminal_backend: "hc", terminal_id: "t1", trust: "ask", started_by: "you" });
    const run = runIn();
    expect(await page("/")).not.toContain(removePath(line));
    const first = await (await post(removePath(line))).json();
    expect(first).toMatchObject({ ok: false, error: { code: "WORKSPACE_HAS_LIVE_RUN", message: expect.stringContaining("while a run is live in it") } });
    expect(first).not.toHaveProperty("confirm");
    // With scripts off, no armed Deck: the refusal, said in the toast since Tidy has no line to put it beneath.
    expect(new URL(await formPress(line, {}), `http://${HOST}`).searchParams.get("why")).toStartWith("Can't remove feat while a run is live in it");
    getDb().run("UPDATE runs SET ended_at = ?, end_reason = 'stopped' WHERE id = ?", [Date.now(), run.id]);
    const { confirm } = (await (await post(removePath(line))).json()) as { confirm: string };
    runIn();
    expect(await (await post(removePath(line), { token: confirm })).json()).toMatchObject({ ok: false, error: { code: "WORKSPACE_HAS_LIVE_RUN" } });
    expect(removedAt(ws)).toBeNull();
  });

  test("a workspace made again in its folder since, the same uid, is never what goes: by what was written after, whatever the clocks say", async () => {
    const { repo, config } = world.project("app-feat");
    const first = (await createWorkspace({ projectRoot: repo, config, branch: "feat", layout: "folder" })).workspace;
    const line = ready(first);
    github(mergedPR(first));
    const { confirm } = (await (await post(removePath(line))).json()) as { confirm: string };
    expect(await (await post("/workspaces/cleanup", { branch: "feat" })).json()).toMatchObject({ ok: false });
    // Removed by hand and made again in the same folder, its creation stamped before the line by a clock that stepped back.
    rmSync(first.dir, { recursive: true, force: true });
    expect(await (await post("/workspaces/cleanup", { branch: "feat" })).json()).toMatchObject({ ok: true });
    const again = (await createWorkspace({ projectRoot: repo, config, branch: "feat", layout: "folder" })).workspace;
    expect(again.uid).toBe(first.uid);
    getDb().run("UPDATE workspaces SET created_at = ? WHERE uid = ?", [new Date(line.at - 60_000).toISOString(), again.uid]);
    expect(await page("/")).not.toContain(removePath(line));
    expect(await (await post(removePath(line), { token: confirm })).json()).toMatchObject({ ok: false, error: { code: "NOT_MERGED" } });
    expect(removedAt(again)).toBeNull();
  });

  test("squash-merged, its branch deleted on GitHub and pruned here, it goes: its commits no remote branch has are in the merged pull request's head (#47); a plain cleanup still refuses them", async () => {
    const ws = await workspace();
    pushedWork(ws);
    const gh = elsewhere(ws.project);
    git(gh, "merge", "-q", "--squash", "origin/feat");
    git(gh, "commit", "-q", "-m", "Squashed (#7)");
    git(gh, "push", "-q", "origin", "main");
    git(gh, "push", "-q", "origin", "--delete", "feat");
    git(checkoutOf(ws), "fetch", "-q", "--prune", "origin");
    expect(git(checkoutOf(ws), "branch", "-r")).not.toContain("origin/feat");
    github(mergedPR(ws));
    const line = ready(ws);
    // Its two commits are on no remote branch: only the merged path counts them saved.
    expect((await cleanup({ branch: "feat" }))?.message).toContain("2 commits no remote has");
    expect(await pressTwice(line)).toMatchObject({ ok: true, toast: "Workspace feat removed. Its commits are all on a remote." });
    expect(removedAt(ws)).not.toBeNull();
  });

  test("merged with a merge commit, it goes", async () => {
    const ws = await workspace();
    pushedWork(ws);
    const gh = elsewhere(ws.project);
    git(gh, "merge", "-q", "--no-ff", "-m", "Merge pull request #7", "origin/feat");
    git(gh, "push", "-q", "origin", "main");
    github(mergedPR(ws));
    expect(await pressTwice(ready(ws))).toMatchObject({ ok: true });
    expect(removedAt(ws)).not.toBeNull();
  });

  test("a workspace of two repos, one with no work of its own (in its base) and no pull request, goes", async () => {
    const ws = await workspace();
    pushedWork(ws);
    const web = world.project("web");
    const both = (await addRepo(ws, { project: "web", repoPath: web.repo, config: web.config })).workspace;
    const pr = JSON.stringify([mergedPR(ws)]);
    standins.script("gh", {
      answers: [
        { args: ["pr", "list", "--head", "feat"], cwd: join(world.dir, "app-feat"), stdout: pr },
        { args: ["pr", "list", "--head", "feat"], cwd: web.repo, stdout: "[]" },
      ],
    });
    expect(await pressTwice(ready(both))).toMatchObject({ ok: true });
    expect(removedAt(both)).not.toBeNull();
    // Each repo asked, before anything went and again once its services stopped.
    expect(standins.calls("gh").filter((c) => c.argv[1] === "list")).toHaveLength(4);
  });

  test("a line written before devhq recorded each repo's head is judged by what is true now: merged, it goes", async () => {
    const ws = await workspace();
    const line = appendEvent({ kind: "workspace.ready", actor: "daemon", project: ws.project, workspace_uid: ws.uid, data: { branch: ws.branch, dir: ws.dir, prs: [7] } });
    github(mergedPR(ws));
    expect(await pressTwice(line)).toMatchObject({ ok: true });
  });

  test("its verb, workspace.cleanup --merged, names the workspace by the line alone and never forces", async () => {
    const ws = await workspace();
    const line = ready(ws);
    github(mergedPR(ws));
    for (const extra of [{ branch: "feat" }, { project: ws.project }, { force: true }, { stale: true }, { "mark-removed": true }]) {
      expect((await cleanup({ merged: line.id, ...extra }))?.code).toBe("USAGE");
    }
    expect(removedAt(ws)).toBeNull();
    expect(await cleanup({ merged: line.id })).toBeNull();
    expect(removedAt(ws)).not.toBeNull();
  });

  test("a pull request first seen after the line, opened long before the week, ends it for Tidy and the press alike (Gemini item 1)", async () => {
    const ws = await workspace();
    const line = ready(ws);
    github(mergedPR(ws));
    appendEvent({ kind: "pr.opened", actor: "daemon", project: ws.project, workspace_uid: ws.uid, data: { number: 3 }, at: Date.now() - 30 * 86_400_000 });
    expect(await page("/")).not.toContain(removePath(line));
    expect(await (await post(removePath(line))).json()).toMatchObject({ ok: false, error: { code: "NOT_MERGED", message: LINE_GONE } });
    expect(removedAt(ws)).toBeNull();
  });

  test("its folder gone, it has no merged line and no press: Tidy's Mark it removed is its line (Gemini item 4)", async () => {
    const ws = await workspace();
    const line = ready(ws);
    github(mergedPR(ws));
    rmSync(ws.dir, { recursive: true, force: true });
    const deck = await page("/");
    expect(deck).not.toContain(removePath(line));
    expect(deck).toContain('action="/workspaces/cleanup"');
    expect(await (await post(removePath(line))).json()).toMatchObject({ ok: false, error: { code: "NOT_MERGED", message: LINE_GONE } });
  });

  test("a workspace on another machine has no merged line and no press, whatever is at its path here: one rule for Tidy and the press (MERGED-2 review item 3)", async () => {
    const ws = await workspace();
    const line = ready(ws);
    github(mergedPR(ws));
    getDb().run("UPDATE workspaces SET machine = 'laptop' WHERE uid = ?", [ws.uid]);
    expect(await page("/")).not.toContain(removePath(line));
    const first = await (await post(removePath(line))).json();
    expect(first).toMatchObject({ ok: false, error: { code: "NOT_MERGED", message: LINE_GONE } });
    expect(first).not.toHaveProperty("confirm");
    expect(removedAt(ws)).toBeNull();
  });
});

describe("two second presses at once (CUT-44 fix, review item 2)", () => {
  /** The same armed token, pressed twice at once (two tabs). */
  async function racing(line: EventRow): Promise<Record<string, unknown>[]> {
    const { confirm } = (await (await post(removePath(line))).json()) as { confirm: string };
    const answers = await Promise.all([post(removePath(line), { token: confirm }), post(removePath(line), { token: confirm })]);
    return Promise.all(answers.map((a) => a.json() as Promise<Record<string, unknown>>));
  }

  test("one removes it; the other is never armed again, and is told it is gone", async () => {
    const ws = await workspace();
    github(mergedPR(ws));
    const answers = await racing(ready(ws));
    expect(answers.filter((a) => a.ok === true)).toEqual([expect.objectContaining({ toast: "Workspace feat removed. Its commits are all on a remote." })]);
    const other = answers.find((a) => a.ok !== true);
    expect(other).toMatchObject({ ok: false, error: { code: "NOT_MERGED", message: LINE_GONE } });
    expect(other).not.toHaveProperty("confirm");
  });

  test("one is refused; the other waits for it and is told the same, not armed", async () => {
    const ws = await workspace();
    const line = ready(ws);
    github(mergedPR(ws));
    writeFileSync(join(ws.dir, ws.project, "unsaved.txt"), "work\n");
    const answers = await racing(line);
    expect(answers).toEqual([
      expect.objectContaining({ ok: false, error: expect.objectContaining({ code: "WORKSPACE_HAS_WORK" }) }),
      expect.objectContaining({ ok: false, error: expect.objectContaining({ code: "WORKSPACE_HAS_WORK" }) }),
    ]);
    expect(answers.some((a) => "confirm" in a)).toBe(false);
    expect(removedAt(ws)).toBeNull();
  });
});

describe("the sync after a removal leaves a finished workspace alone (TIDY-3)", () => {
  /** Workspaces of one project, `app`, on these branches. */
  async function siblings(...branches: string[]): Promise<Workspace[]> {
    const { repo, config } = world.project("app");
    const made: Workspace[] = [];
    for (const branch of branches) made.push((await createWorkspace({ projectRoot: repo, config, branch, layout: "folder" })).workspace);
    return made;
  }

  /** A commit of `ws`'s own, pushed: what its pull request holds. */
  function workOf(ws: Workspace): void {
    writeFileSync(join(checkoutOf(ws), `${ws.branch}.txt`), `${ws.branch}\n`);
    commitAll(checkoutOf(ws), `Work on ${ws.branch}`);
    git(checkoutOf(ws), "push", "-q", "-u", "origin", ws.branch);
  }

  /** GitHub squash-merging `branch` as pull request `n` (from `clone`, elsewhere's) and deleting the branch, #47's way: main gets one new commit. */
  function squashMerge(clone: string, branch: string, n: number): void {
    git(clone, "fetch", "-q", "origin");
    git(clone, "merge", "-q", "--squash", `origin/${branch}`);
    git(clone, "commit", "-q", "-m", `Squashed (#${n})`);
    git(clone, "push", "-q", "origin", "main");
    git(clone, "push", "-q", "origin", "--delete", branch);
  }

  /** The poller's pass over `ws`, GitHub answering from `hub`: what it wrote. */
  const poll = async (ws: Workspace, hub: FakeGitHub) => (await syncWorkspacePRs(ws, { actor: "daemon", gh: hub.gh })).wrote;

  /** workspace.cleanup --merged, as the press runs it: what it did. */
  const removeAsMerged = async (line: EventRow) => (await verbNamed("workspace.cleanup").handler({ merged: line.id }, verbContext(web, null))) as Pick<CleanupResult, "cascade">;

  test("a squash-merged sibling isn't merged into: its line survives the first removal, and its own press then removes it (#47)", async () => {
    const [feat, other] = await siblings("feat", "other");
    workOf(feat);
    workOf(other);
    const merger = elsewhere("app");
    squashMerge(merger, "feat", 7);
    squashMerge(merger, "other", 8);
    git(join(world.dir, "app"), "fetch", "-q", "--prune", "origin");
    const prs = [mergedPR(feat), rawPR(8, "other", "MERGED", { headRefOid: headOf(other) })];
    const hub = fakeGitHub();
    hub.prs.push(...prs);
    const [featLine] = (await poll(feat, hub)).filter((e) => e.kind === "workspace.ready");
    const [otherLine] = (await poll(other, hub)).filter((e) => e.kind === "workspace.ready");
    standins.script("gh", { answers: prs.map((pr) => ({ args: ["pr", "list", "--head", pr.headRefName], stdout: JSON.stringify([pr]) })) });
    const otherHead = headOf(other);

    const { cascade } = await removeAsMerged(featLine);
    expect(removedAt(feat)).not.toBeNull();
    expect(cascade).toEqual([{ project: "app", baseBranch: "main", fetchFailed: false, siblings: [{ branch: "other", status: "skipped", reason: "merged", dir: checkoutOf(other) }] }]);
    // Not merged into: its head is what merged, so its line stands, and the poller's next pass leaves it.
    expect(headOf(other)).toBe(otherHead);
    expect(await poll(other, hub)).toEqual([]);
    expect(standingLine(other)?.id).toBe(otherLine.id);
    expect(await page("/")).toContain(`action="${removePath(otherLine)}"`);
    expect(await pressTwice(otherLine)).toMatchObject({ ok: true, toast: "Workspace other removed. Its commits are all on a remote." });
    expect(removedAt(other)).not.toBeNull();
  });

  test("a sibling with a pull request open (another of it merged), with none, or with only what an earlier workspace on its branch name merged, is synced as before", async () => {
    const [feat, open, none, again] = await siblings("feat", "open", "none", "again");
    workOf(feat);
    workOf(open);
    squashMerge(elsewhere("app"), "feat", 7);
    const hub = fakeGitHub();
    // `open` had #5 merged, and its next, #9, is open.
    hub.prs.push(mergedPR(feat), rawPR(5, "open", "MERGED"), rawPR(9, "open", "OPEN"));
    const [featLine] = (await poll(feat, hub)).filter((e) => e.kind === "workspace.ready");
    expect((await poll(open, hub)).map((e) => e.kind).sort()).toEqual(["pr.merged", "pr.opened", "pr.opened"]);
    // What the poller stored of an earlier workspace on `again`: its #3, merged a month before this one was made.
    const month = Date.now() - 30 * 86_400_000;
    getDb().run("INSERT INTO pull_requests (project, number, head_branch, title, state, is_draft, url, ticket_id, last_synced_at) VALUES ('app', 3, 'again', 'PR 3', 'MERGED', 0, 'https://github.com/acme/app/pull/3', NULL, ?)", [month]);
    appendEvent({ kind: "pr.merged", actor: "daemon", project: "app", data: { number: 3, url: "https://github.com/acme/app/pull/3", title: "PR 3", branch: "again" }, at: month });
    github(mergedPR(feat));

    const { cascade } = await removeAsMerged(featLine);
    expect(cascade[0].siblings).toEqual(["open", "none", "again"].map((branch) => expect.objectContaining({ branch, status: "synced" })));
    // Each has origin/main, feat's squash with it.
    for (const ws of [open, none, again]) expect(() => git(checkoutOf(ws), "merge-base", "--is-ancestor", "origin/main", "HEAD")).not.toThrow();
  });

  /** Whether `ws`'s own repo has origin/main, which the sync merges in. */
  const hasBase = (ws: Workspace) => () => git(checkoutOf(ws), "merge-base", "--is-ancestor", "origin/main", "HEAD");

  test("a merged sibling with work since its merge is synced: its rows still say its one pull request merged and none is open (TIDY-3 review, finding 2)", async () => {
    const [feat, later] = await siblings("feat", "later");
    workOf(feat);
    workOf(later);
    const merger = elsewhere("app");
    squashMerge(merger, "feat", 7);
    squashMerge(merger, "later", 8);
    git(join(world.dir, "app"), "fetch", "-q", "--prune", "origin");
    const prs = [mergedPR(feat), rawPR(8, "later", "MERGED", { headRefOid: headOf(later) })];
    const hub = fakeGitHub();
    hub.prs.push(...prs);
    const [featLine] = (await poll(feat, hub)).filter((e) => e.kind === "workspace.ready");
    expect((await poll(later, hub)).map((e) => e.kind)).toContain("workspace.ready");
    standins.script("gh", { answers: prs.map((pr) => ({ args: ["pr", "list", "--head", pr.headRefName], stdout: JSON.stringify([pr]) })) });
    // Its next piece, committed, no pull request for it yet: the poller ends its line, and its rows are as they were.
    writeFileSync(join(checkoutOf(later), "next.txt"), "next\n");
    commitAll(checkoutOf(later), "Next piece");
    expect((await poll(later, hub)).map((e) => e.kind)).toEqual(["workspace.unready"]);

    const { cascade } = await removeAsMerged(featLine);
    expect(cascade[0].siblings).toEqual([expect.objectContaining({ branch: "later", status: "synced" })]);
    expect(hasBase(later)).not.toThrow();
  });

  test("a new workspace on a branch name whose pull request v1 stored as merged is synced, with work of its own or none (TIDY-3 review, finding 3)", async () => {
    const [feat, again, fresh] = await siblings("feat", "again", "fresh");
    workOf(feat);
    squashMerge(elsewhere("app"), "feat", 7);
    const hub = fakeGitHub();
    hub.prs.push(mergedPR(feat));
    const [featLine] = (await poll(feat, hub)).filter((e) => e.kind === "workspace.ready");
    // As v1 stored an earlier workspace's merges on these branch names: a row each, merged, and no pr.merged.
    const month = Date.now() - 30 * 86_400_000;
    for (const [n, branch] of [[3, "again"], [4, "fresh"]] as const) {
      getDb().run("INSERT INTO pull_requests (project, number, head_branch, title, state, is_draft, url, ticket_id, last_synced_at) VALUES ('app', ?, ?, ?, 'MERGED', 0, ?, NULL, ?)", [n, branch, `PR ${n}`, `https://github.com/acme/app/pull/${n}`, month]);
    }
    writeFileSync(join(checkoutOf(again), "again.txt"), "again\n");
    commitAll(checkoutOf(again), "Work on again");
    github(mergedPR(feat));

    const { cascade } = await removeAsMerged(featLine);
    expect(cascade[0].siblings).toEqual(["again", "fresh"].map((branch) => expect.objectContaining({ branch, status: "synced" })));
    for (const ws of [again, fresh]) expect(hasBase(ws)).not.toThrow();
  });

  test("a workspace of two repos, its added repo's pull request merged and its own repo's work not, is synced (TIDY-3 review, finding 4)", async () => {
    const [feat, both] = await siblings("feat", "both");
    workOf(feat);
    squashMerge(elsewhere("app"), "feat", 7);
    const api = world.project("api");
    const two = (await addRepo(both, { project: "api", repoPath: api.repo, config: api.config })).workspace;
    // api's work, pushed and merged as its #5; app's, committed, with no pull request yet.
    const apiCheckout = join(two.dir, "api");
    writeFileSync(join(apiCheckout, "api.txt"), "api\n");
    commitAll(apiCheckout, "API work");
    git(apiCheckout, "push", "-q", "-u", "origin", "both");
    writeFileSync(join(checkoutOf(two), "app.txt"), "app\n");
    commitAll(checkoutOf(two), "App work");
    const hub = fakeGitHub();
    hub.prs.push(mergedPR(feat), { ...rawPR(5, "both", "MERGED", { headRefOid: git(apiCheckout, "rev-parse", "HEAD").trim() }), repo: api.repo });
    const [featLine] = (await poll(feat, hub)).filter((e) => e.kind === "workspace.ready");
    expect((await poll(two, hub)).map((e) => e.kind)).toEqual(["pr.opened", "pr.merged"]);
    github(mergedPR(feat));

    const { cascade } = await removeAsMerged(featLine);
    expect(cascade[0].siblings).toEqual([expect.objectContaining({ branch: "both", status: "synced" })]);
    expect(hasBase(two)).not.toThrow();
  });
});
