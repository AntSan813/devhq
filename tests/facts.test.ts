import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { writeFileSync } from "fs";
import { join } from "path";
import { hcTerminal } from "../src/core/agents/terminal-hc";
import { RUN_LABEL, type Terminal } from "../src/core/agents/terminal";
import { getDb, resetDbPath, setDbPath } from "../src/core/db";
import { bootTime, readFacts, type TerminalBackends } from "../src/core/facts";
import { appendEvent, eventsOfTicket } from "../src/core/ledger/events";
import { deck } from "../src/core/needs";
import { createRun, endRun } from "../src/core/ledger/runs";
import { archiveProject, registerProject, registerWorkspace } from "../src/core/registry";
import { createTicket } from "../src/core/tickets";
import type { TranscriptCache } from "../src/core/transcripts/cache";
import { resetUserConfigPath, setUserConfigPath } from "../src/core/user-config";
import { DAY_MS } from "../src/core/when";
import { chat, NOW, terminal } from "./deck-fixtures";
import { cleanupTmpDirs, tmpDir } from "./helpers";
import { makeStandins } from "./standins";
import type { HcFixture } from "./standins/hc";

beforeEach(() => {
  const dir = tmpDir();
  setDbPath(join(dir, "test.db"));
  setUserConfigPath(join(dir, "user-config.yaml"));
});

afterEach(() => {
  resetDbPath();
  resetUserConfigPath();
  cleanupTmpDirs();
});

const noTranscripts = () => null;

function hcRig(fixture: HcFixture) {
  const standins = makeStandins({ hc: fixture });
  const env = { ...process.env, ...standins.env };
  return { backends: { hc: hcTerminal({ env }), tmux: refusing("tmux") } as TerminalBackends, standins };
}

const hcBackends = (fixture: HcFixture): TerminalBackends => hcRig(fixture).backends;

/** A backend no test here should reach. */
function refusing(id: "hc" | "tmux"): Terminal {
  const no = () => {
    throw new Error(`${id} was asked`);
  };
  return { id, label: id === "hc" ? "Herdr Core" : "tmux", can: { status: false, machines: false, events: false, attach: false, manageHosts: false, daemonControl: false }, run: no, get: no, list: no, read: no, kill: no, attachArgv: no, send: no, interrupt: no };
}

describe("readFacts: terminals and machines", () => {
  test("hc on home and each connected machine; one hc can't reach is out of reach, never empty (ui-spec 1.4)", async () => {
    const f = await readFacts({
      now: NOW,
      transcripts: noTranscripts,
      terminals: hcBackends({
        machines: [
          { name: "thinkpad", state: "connected" },
          { name: "wsl", state: "unreachable" },
        ],
        terminals: [
          { address: "t1", cwd: "/home/me/p", status: { state: "working", app: "claude-code" } },
          { address: "thinkpad/t2", cwd: "/w", status: { state: "blocked", app: "claude-code", kind: "permission", msg: "approve Bash: ls" } },
        ],
      }),
    });
    expect(f.sources).toEqual(
      expect.arrayContaining([
        { backend: "hc", machine: null, reach: "reachable", why: null },
        { backend: "hc", machine: "thinkpad", reach: "reachable", why: null },
        { backend: "hc", machine: "wsl", reach: "out-of-reach", why: "Herdr reports it unreachable" },
      ]),
    );
    expect(f.sources).toHaveLength(3);
    const byAddress = Object.fromEntries(f.terminals.map((t) => [t.attach.at(-1), t]));
    expect(Object.keys(byAddress).sort()).toEqual(["t1", "thinkpad/t2"]);
    expect(byAddress["thinkpad/t2"].facts).toMatchObject({ status: "blocked", blockedKind: "permission", message: "approve Bash: ls" });
    expect(byAddress.t1.attach).toEqual(["hc", "attach", "t1"]);
  });

  test("one hc listing a refresh, however many terminals hc holds; a get only for a live run missing from it", async () => {
    const t = createTicket({ project: "app", title: "T" });
    const base = { ticket_id: t.id, project: "app", folder: "/w", harness: "claude" as const, terminal_backend: "hc" as const, trust: "ask" as const, started_by: "you" as const };
    createRun({ ...base, terminal_id: "t1", launch_id: "L1" });
    const ended = Array.from({ length: 40 }, (_, i) => ({ address: `t${(i + 10).toString(36)}`, state: "finished" as const, exit_code: 0 }));
    const rig = hcRig({
      machines: [{ name: "thinkpad", state: "connected" }],
      terminals: [{ address: "t1", state: "finished", exit_code: 0, labels: { [RUN_LABEL]: "L1" } }, ...ended, { address: "thinkpad/t2", cwd: "/x" }],
    });
    const f = await readFacts({ now: NOW, transcripts: noTranscripts, terminals: rig.backends });
    expect(rig.standins.calls("hc").map((c) => c.argv)).toEqual([
      ["machine", "ls", "--json"],
      ["events", "--json"],
      // The live run's terminal isn't in the snapshot: one get tells finished from gone.
      ["get", "--json", "t1"],
    ]);
    expect(f.terminals.map((l) => [l.attach.at(-1), l.facts.state])).toEqual([
      ["thinkpad/t2", "live"],
      ["t1", "finished"],
    ]);
    expect(f.sources).toEqual([
      { backend: "hc", machine: null, reach: "reachable", why: null },
      { backend: "hc", machine: "thinkpad", reach: "reachable", why: null },
    ]);
  });

  test("a run's terminal that can't be read leaves its machine out of reach, never lost", async () => {
    const t = createTicket({ project: "app", title: "T" });
    createRun({ ticket_id: t.id, project: "app", folder: "/w", harness: "claude", machine: "thinkpad", terminal_backend: "hc", terminal_id: "t2", trust: "ask", started_by: "you" });
    const hc: Terminal = {
      ...refusing("hc"),
      machines: async () => [{ name: "thinkpad", state: "connected" }],
      list: async () => [terminal({ id: "t1", app: "claude-code" })],
      get: async () => {
        throw new Error("thinkpad didn't answer");
      },
      attachArgv: (ref) => ["hc", "attach", ref.machine ? `${ref.machine}/${ref.id}` : ref.id],
    };
    const f = await readFacts({ now: NOW, transcripts: noTranscripts, terminals: { hc, tmux: refusing("tmux") } });
    expect(f.terminals.map((l) => l.attach.at(-1))).toEqual(["t1"]);
    expect(f.sources).toEqual([
      { backend: "hc", machine: null, reach: "reachable", why: null },
      { backend: "hc", machine: "thinkpad", reach: "out-of-reach", why: "thinkpad didn't answer" },
    ]);
  });

  test("1.4: machines hc can't list are unknown, not absent, though home answers", async () => {
    const hc: Terminal = {
      ...refusing("hc"),
      machines: async () => {
        throw new Error("the machine list timed out");
      },
      list: async () => [],
      attachArgv: (ref) => ["hc", "attach", ref.id],
    };
    const f = await readFacts({ now: NOW, transcripts: noTranscripts, terminals: { hc, tmux: refusing("tmux") } });
    expect(f.sources).toEqual([{ backend: "hc", machine: null, reach: "reachable", why: null }]);
    expect(f.unanswered).toEqual([{ source: "machines", why: "couldn't ask Herdr which machines are connected: the machine list timed out" }]);
    const fine = await readFacts({ now: NOW, transcripts: noTranscripts, terminals: hcBackends({}) });
    expect(fine.unanswered).toEqual([]);
  });

  test("an hc that can't answer leaves every machine out of reach, with why, and runs elsewhere with them", async () => {
    const t = createTicket({ project: "app", title: "T" });
    createRun({ ticket_id: t.id, project: "app", folder: "/w", harness: "claude", machine: "thinkpad", terminal_backend: "hc", terminal_id: "t2", trust: "ask", started_by: "you" });
    const f = await readFacts({
      now: Date.now(),
      transcripts: noTranscripts,
      terminals: hcBackends({ fail: { kind: "unavailable", message: "the core isn't answering" } }),
    });
    expect(f.terminals).toEqual([]);
    expect(f.sources).toEqual([
      { backend: "hc", machine: null, reach: "out-of-reach", why: "Herdr's hc events failed: the core isn't answering" },
      {
        backend: "hc",
        machine: "thinkpad",
        reach: "out-of-reach",
        why: "couldn't ask Herdr which machines are connected: Herdr's hc machine failed: the core isn't answering",
      },
    ]);
  });

  test("a machine hc names only in its listing counts as reached; one it reports down keeps none of its terminals; tmux is asked only for a live tmux run", async () => {
    const hc: Terminal = {
      ...refusing("hc"),
      id: "hc",
      machines: async () => [
        { name: "thinkpad", state: "connected" },
        { name: "win-desk", state: "connecting" },
      ],
      list: async () => [
        terminal({ id: "t1", app: "claude-code" }),
        terminal({ id: "t9", machine: "thinkpad" }),
        terminal({ id: "t3", machine: "win-desk" }),
        terminal({ id: "t4", machine: "wsl" }),
      ],
      attachArgv: (ref) => ["hc", "attach", ref.machine ? `${ref.machine}/${ref.id}` : ref.id],
    };
    const f = await readFacts({ now: NOW, transcripts: noTranscripts, terminals: { hc, tmux: refusing("tmux") } });
    expect(f.terminals.map((t) => t.attach.at(-1)).sort()).toEqual(["t1", "thinkpad/t9", "wsl/t4"]);
    expect(f.sources).toEqual([
      { backend: "hc", machine: "win-desk", reach: "out-of-reach", why: "Herdr reports it connecting" },
      { backend: "hc", machine: null, reach: "reachable", why: null },
      { backend: "hc", machine: "thinkpad", reach: "reachable", why: null },
      { backend: "hc", machine: "wsl", reach: "reachable", why: null },
    ]);
  });
});

describe("readFacts: what it records (W6, W13)", () => {
  test("a run seen to leave done is recorded once, so its card can't come back from the old finish", async () => {
    const t = createTicket({ project: "app", title: "T" });
    const r = createRun({ ticket_id: t.id, project: "app", folder: "/w", harness: "claude", terminal_backend: "hc", terminal_id: "t1", launch_id: "L1", trust: "ask", started_by: "you" });
    appendEvent({ kind: "run.finished", actor: "daemon", run_id: r.id, ticket_id: t.id, at: Date.now() - 10 * 60_000, data: { turn: 3, message: "Done." } });
    const idle = hcBackends({ terminals: [{ address: "t1", cwd: "/w", labels: { [RUN_LABEL]: "L1" }, status: { state: "idle", app: "claude-code" } }] });
    const leaves = () => eventsOfTicket(t.id).filter((e) => e.kind === "run.left_done");

    const first = await readFacts({ transcripts: noTranscripts, terminals: idle });
    expect(leaves().map((e) => [e.run_id, e.actor, JSON.parse(e.data)])).toEqual([[r.id, "daemon", { status: "idle" }]]);
    expect(first.events.filter((e) => e.kind === "run.left_done")).toHaveLength(1);
    await readFacts({ transcripts: noTranscripts, terminals: idle });
    expect(leaves()).toHaveLength(1);

    // Its machine now out of reach: the old finish stays cleared.
    const away = await readFacts({ transcripts: noTranscripts, terminals: hcBackends({ fail: { kind: "unavailable", message: "down" } }) });
    expect([...deck(away).shown, ...deck(away).more].filter((c) => c.kind === "finished")).toEqual([]);
  });
});

describe("readFacts: the ledger", () => {
  test("tickets, live projects, live workspaces, live and recent runs, and events since the week began", async () => {
    const now = Date.now();
    registerProject("app", "/repos/app");
    registerProject("old", "/repos/old");
    archiveProject("old");
    const a = createTicket({ project: "app", title: "A" });
    const b = createTicket({ project: "app", title: "B" });
    registerWorkspace("app", "/repos/app", { dir: "/ws/app/a", branch: "a", index: 1, created_at: "2026-11-01", ticket_id: a.id });
    registerWorkspace("app", "/repos/app", { dir: "/ws/app/gone", branch: "gone", index: 2, created_at: "2026-11-01", ticket_id: b.id });
    getDb().run("UPDATE workspaces SET removed_at = ? WHERE dir = '/ws/app/gone'", [now]);

    const base = { project: "app", folder: "/w", harness: "claude" as const, terminal_backend: "hc" as const, trust: "ask" as const, started_by: "you" as const };
    const live = createRun({ ...base, ticket_id: a.id, started_at: now - 3 * DAY_MS });
    const recent = endRun(createRun({ ...base, ticket_id: b.id, started_at: now - 2 * DAY_MS }).id, "exited", now - DAY_MS);
    const old = endRun(createRun({ ...base, ticket_id: b.id, started_at: now - 30 * DAY_MS }).id, "exited", now - 20 * DAY_MS);
    appendEvent({ kind: "run.finished", actor: "daemon", run_id: recent.id, ticket_id: b.id, at: now - DAY_MS });
    appendEvent({ kind: "run.started", actor: "you", run_id: old.id, ticket_id: b.id, at: now - 30 * DAY_MS });

    const f = await readFacts({ now, transcripts: noTranscripts, terminals: hcBackends({}) });
    expect(f.tickets.map((t) => [t.slug, t.project])).toEqual([
      [b.slug, "app"],
      [a.slug, "app"],
    ]);
    // An archived project is no session's: only the live ones are matched against.
    expect(f.projects).toEqual([{ name: "app", repo: "/repos/app" }]);
    expect(f.workspaces.map((w) => [w.dir, w.ticket_id])).toEqual([["/ws/app/a", a.id]]);
    expect(f.runs.map((r) => r.id)).toEqual([live.id, recent.id]);
    // v1's own kinds come too, with no actor: the logbook skips what isn't about a ticket.
    expect(f.events.map((e) => e.kind).sort()).toEqual(["project_added", "project_added", "project_archived", "run.finished", "workspace_created", "workspace_created"]);
    expect(f.events.find((e) => e.kind === "project_added")?.actor).toBeNull();
    expect(f.since).toBeLessThanOrEqual(now - DAY_MS);
  });

  test("reviews: those not acknowledged on open pull requests linked to a ticket, and never a dismissed one", async () => {
    registerProject("app", "/repos/app");
    const t = createTicket({ project: "app", title: "T" });
    const db = getDb();
    const pr = (number: number, state: string, ticket: number | null) =>
      (db
        .query(
          `INSERT INTO pull_requests (project, number, head_branch, title, state, url, ticket_id, last_synced_at)
           VALUES ('app', ?, 'b', 'PR', ?, ?, ?, 0) RETURNING id`,
        )
        .get(number, state, `https://github.com/acme/app/pull/${number}`, ticket) as { id: number }).id;
    let ghId = 1;
    const review = (prId: number, node: string, state: string, acknowledged: number | null) =>
      db.run(
        `INSERT INTO pr_reviews (pull_request_id, gh_review_id, gh_node_id, author, state, body, submitted_at, acknowledged_at)
         VALUES (?, ?, ?, 'codex', ?, 'The fit leaks.', 100, ?)`,
        [prId, ghId++, node, state, acknowledged],
      );
    const open = pr(212, "OPEN", t.id);
    review(open, "r1", "COMMENTED", null);
    review(open, "r2", "CHANGES_REQUESTED", 50);
    review(open, "r3", "DISMISSED", null);
    review(pr(213, "MERGED", t.id), "r4", "COMMENTED", null);
    review(pr(214, "OPEN", null), "r5", "COMMENTED", null);

    const f = await readFacts({ transcripts: noTranscripts, terminals: hcBackends({}) });
    expect(f.reviews).toEqual([
      {
        id: expect.any(Number),
        ticket_id: t.id,
        pr: { project: "app", number: 212, url: "https://github.com/acme/app/pull/212", title: "PR" },
        author: "codex",
        state: "COMMENTED",
        body: "The fit leaks.",
        submitted_at: 100,
      },
    ]);
  });
});

describe("readFacts: transcripts and Tidy", () => {
  function fakeCache(chats: ReturnType<typeof chat>[], o: { refreshFolders?: () => Promise<never> } = {}) {
    const calls: string[] = [];
    const none = { files: 0, read: 0, bytesRead: 0, dropped: 0, failed: [] };
    const cache: TranscriptCache = {
      refresh: async () => (calls.push("refresh"), none),
      refreshFolders: o.refreshFolders ?? (async (folders) => (calls.push(`refresh ${[...folders].sort().join(" ")}`), none)),
      chatsForFolder: (folder) => (calls.push(`folder ${folder}`), chats.filter((c) => c.folder === folder)),
      chatsActiveSince: (at) => chats.filter((c) => c.lastActivityAt >= at),
      chatBySession: (harness, id) => (calls.push(`session ${id}`), chats.find((c) => c.harness === harness && c.sessionId === id) ?? null),
      close: () => void calls.push("close"),
    };
    return { cache, calls };
  }

  test("the chats of the live sessions, by session id and by folder, once each, after refreshing only their folders", async () => {
    const t = createTicket({ project: "app", title: "T" });
    createRun({ ticket_id: t.id, project: "app", folder: "/ws/a", harness: "claude", terminal_backend: "hc", terminal_id: "t9", trust: "ask", started_by: "you", harness_session_id: "s-run" });
    const { cache, calls } = fakeCache([
      chat({ sessionId: "s-run", folder: "/ws/a" }),
      chat({ sessionId: "s-hand", folder: "/home/me/p" }),
      chat({ sessionId: "s-shell", folder: "/home/me" }),
      chat({ sessionId: "s-other", folder: "/nowhere" }),
    ]);
    const f = await readFacts({
      transcripts: () => cache,
      terminals: hcBackends({
        terminals: [
          { address: "t9", cwd: "/ws/a" },
          { address: "t1", cwd: "/home/me/p", status: { state: "idle", app: "claude-code" } },
          // A shell is no session: its folder is neither refreshed nor read.
          { address: "t2", cwd: "/home/me" },
        ],
      }),
    });
    expect(f.chats.map((c) => c.sessionId).sort()).toEqual(["s-hand", "s-run"]);
    // Never the full refresh: that is the daemon's. A cold cache is no evidence yet, not a wait.
    expect(calls[0]).toBe("refresh /home/me/p /ws/a");
    expect(calls).not.toContain("refresh");
    expect(calls.at(-1)).toBe("close");
  });

  test("transcripts that can't be refreshed are read as the cache has them, and say so once", async () => {
    const { cache, calls } = fakeCache([chat({ sessionId: "s-hand", folder: "/p" })], { refreshFolders: () => Promise.reject(new Error("disk")) });
    const f = await readFacts({ transcripts: () => cache, terminals: hcBackends({ terminals: [{ address: "t1", cwd: "/p", status: { state: "idle", app: "claude-code" } }] }) });
    expect(f.chats.map((c) => c.sessionId)).toEqual(["s-hand"]);
    expect(f.unanswered).toEqual([{ source: "transcripts", why: "couldn't refresh the transcripts: disk" }]);
    expect(calls).toEqual(["folder /p", "close"]);
  });

  test("a transcript cache that can't be opened fails soft: no transcript evidence, one note, the rest read", async () => {
    const open = () => {
      throw new Error("EACCES: permission denied, open '/h/.devhq/cache/transcripts.db'");
    };
    registerProject("app", "/repos/app");
    createTicket({ project: "app", title: "T" });
    const f = await readFacts({ transcripts: open, terminals: hcBackends({ terminals: [{ address: "t1", cwd: "/p" }] }) });
    expect([f.chats, f.tickets.length, f.terminals.length]).toEqual([[], 1, 1]);
    expect(f.unanswered).toEqual([
      { source: "transcripts", why: "couldn't open the transcript cache: EACCES: permission denied, open '/h/.devhq/cache/transcripts.db'" },
    ]);
  });

  test("Tidy has no source of its own: a merged workspace is the poller's workspace.ready (ruling 8), and doctor's checks are Settings › Doctor's (acme-220)", async () => {
    const plain = await readFacts({ transcripts: noTranscripts, terminals: hcBackends({}) });
    expect("merged" in plain).toBe(false);
    expect("doctor" in plain).toBe(false);
  });
});

describe("when home last started", () => {
  test("the kernel's btime, in ms; none without it", () => {
    const dir = tmpDir();
    const stat = join(dir, "stat");
    writeFileSync(stat, "cpu  1 2 3\nbtime 1795800000\nprocesses 42\n");
    expect(bootTime(stat)).toBe(1795800000 * 1000);
    writeFileSync(stat, "cpu  1 2 3\n");
    expect(bootTime(stat)).toBeNull();
    expect(bootTime(join(dir, "missing"))).toBeNull();
  });
});
