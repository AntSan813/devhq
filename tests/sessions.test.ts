import { describe, expect, test } from "bun:test";
import { ORCHESTRATOR_ROLE, PROJECT_LABEL, ROLE_LABEL, RUN_LABEL } from "../src/core/agents/terminal";
import { findTarget, sessionDisplayName, sessionsOf } from "../src/core/sessions";
import { chat, claudeTerminal, facts, hoursAgo, listed, minutesAgo, run, terminal, ticket, workspace } from "./deck-fixtures";

describe("sessions: live runs", () => {
  test("a run finds its terminal by its label (its launch_id) first, then by its id (design §5.1)", () => {
    const byLabel = claudeTerminal({ id: "t7", labels: { [RUN_LABEL]: "launch-a" } });
    const byId = claudeTerminal({ id: "t3" });
    const f = facts({
      tickets: [ticket({ id: 10 }), ticket({ id: 11 })],
      // The second was adopted: no launch_id, so only its terminal id finds it.
      runs: [run({ id: 1, ticket_id: 10, terminal_id: "t3", launch_id: "launch-a" }), run({ id: 2, ticket_id: 11, terminal_id: "t3" })],
      terminals: [listed(byId), listed(byLabel)],
    });
    const [one, two] = sessionsOf(f);
    expect(one).toMatchObject({ key: "run:1", terminal: byLabel, attach: ["hc", "attach", "t7"], lost: false });
    expect(two).toMatchObject({ key: "run:2", terminal: byId, ticket: { id: 11 } });
  });

  test("a terminal carrying another run's label is not this run's", () => {
    const f = facts({
      tickets: [ticket({ id: 10 })],
      runs: [run({ id: 1, ticket_id: 10, terminal_id: "t3" })],
      terminals: [listed(claudeTerminal({ id: "t3", labels: { [RUN_LABEL]: "launch-other" } }))],
    });
    expect(sessionsOf(f)[0]).toMatchObject({ key: "run:1", terminal: null, lost: true });
  });

  test("a run whose terminal is gone from a machine that answered is lost (ui-spec 9.3)", () => {
    const f = facts({ tickets: [ticket({ id: 10 })], runs: [run({ id: 1, ticket_id: 10, terminal_id: "t3" })] });
    expect(sessionsOf(f)).toMatchObject([{ key: "run:1", terminal: null, lost: true, reach: "reachable" }]);
  });

  test("a run still being started has no terminal yet, and isn't lost until the launch grace has passed", () => {
    const starting = (startedAt: number) =>
      facts({ tickets: [ticket({ id: 10 })], runs: [run({ id: 1, ticket_id: 10, terminal_id: null, launch_id: "L", started_at: startedAt })] });
    expect(sessionsOf(starting(minutesAgo(0.5)))).toMatchObject([{ key: "run:1", terminal: null, lost: false }]);
    expect(sessionsOf(starting(minutesAgo(2)))).toMatchObject([{ key: "run:1", terminal: null, lost: true }]);
  });

  test("1.4: a run on a machine out of reach keeps its place and is not lost", () => {
    const f = facts({
      sources: [
        { backend: "hc", machine: null, reach: "reachable", why: null },
        { backend: "hc", machine: "thinkpad", reach: "out-of-reach", why: "Herdr reports it unreachable" },
      ],
      tickets: [ticket({ id: 10 })],
      runs: [run({ id: 1, ticket_id: 10, machine: "thinkpad", terminal_id: "t3" })],
    });
    expect(sessionsOf(f)).toMatchObject([{ key: "run:1", machine: "thinkpad", reach: "out-of-reach", lost: false, ticket: { id: 10 } }]);
  });

  test("a run whose terminal finished isn't live, and wasn't lost: the supervisor ends it", () => {
    const f = facts({
      tickets: [ticket({ id: 10 })],
      runs: [run({ id: 1, ticket_id: 10, terminal_id: "t3" })],
      terminals: [listed(claudeTerminal({ id: "t3", state: "finished", exitCode: 0 }))],
    });
    expect(sessionsOf(f)).toEqual([]);
  });

  test("an ended run is not a session", () => {
    const f = facts({
      tickets: [ticket({ id: 10 })],
      runs: [run({ id: 1, ticket_id: 10, terminal_id: "t3", ended_at: hoursAgo(1), end_reason: "stopped" })],
    });
    expect(sessionsOf(f)).toEqual([]);
  });

  test("a run's project is its run's, whatever checkout its folder is in", () => {
    const f = facts({
      tickets: [ticket({ id: 10, project: "payroll-api" })],
      projects: [{ name: "devhq", repo: "/ws" }],
      runs: [run({ id: 1, ticket_id: 10, project: "payroll-api", folder: "/ws/x", terminal_id: "t3" })],
      terminals: [listed(claudeTerminal({ id: "t3" }))],
    });
    expect(sessionsOf(f)[0].project).toBe("payroll-api");
  });
});

describe("sessions: started by hand", () => {
  test("V2: a live terminal hc names a harness for, which no run claims, is a session on no ticket", () => {
    const f = facts({
      terminals: [
        listed(claudeTerminal({ id: "t5", cwd: "/home/me/projects/conn", status: "working" })),
        listed(terminal({ id: "t6", app: null, cwd: "/home/me" })),
        listed(terminal({ id: "t8", app: "bash" })),
        listed(claudeTerminal({ id: "t9", state: "finished" })),
      ],
    });
    expect(sessionsOf(f)).toMatchObject([{ key: "hc:t5", run: null, harness: "claude", ticket: null, folder: "/home/me/projects/conn" }]);
  });

  test("one hc names no app for is known by its foreground program (codex, pi, agy report no status)", () => {
    const f = facts({
      terminals: [
        listed(terminal({ id: "t5", cwd: "/home/me/p", foreground: { name: "codex", argv: ["codex"] } })),
        listed(terminal({ id: "t6", cwd: "/home/me/q", foreground: { name: "node", argv: ["node", "/opt/pi-node/bin/pi"] } })),
        listed(terminal({ id: "t7", cwd: "/home/me", foreground: { name: "zsh", argv: ["-zsh"] } })),
      ],
    });
    expect(sessionsOf(f).map((s) => [s.key, s.harness])).toEqual([
      ["hc:t5", "codex"],
      ["hc:t6", "pi"],
    ]);
  });

  test("V1: one in a ticket's workspace on its machine is on that ticket, in its project; elsewhere, on none", () => {
    const f = facts({
      tickets: [ticket({ id: 10, project: "app" })],
      workspaces: [workspace({ dir: "/ws/app/a", ticket_id: 10 }), workspace({ dir: "/ws/app/b", ticket_id: 10, machine: "thinkpad" })],
      sources: [
        { backend: "hc", machine: null, reach: "reachable", why: null },
        { backend: "hc", machine: "thinkpad", reach: "reachable", why: null },
      ],
      terminals: [
        listed(claudeTerminal({ id: "t1", cwd: "/ws/app/a/src" })),
        listed(claudeTerminal({ id: "t2", machine: "thinkpad", cwd: "/ws/app/a" })),
        listed(claudeTerminal({ id: "t3", cwd: "/home/me/projects/conn" })),
      ],
    });
    const [inWorkspace, otherMachine, elsewhere] = sessionsOf(f);
    expect(inWorkspace).toMatchObject({ key: "hc:t1", ticket: { id: 10 }, project: "app" });
    expect(otherMachine).toMatchObject({ key: "hc:thinkpad/t2", ticket: null, project: null });
    expect(elsewhere).toMatchObject({ key: "hc:t3", ticket: null, project: null });
  });

  test("acme-225: one on no ticket is in its label's project, else its workspace's, else its checkout's, else a clone's by folder name", () => {
    const f = facts({
      projects: [
        { name: "devhq", repo: "/home/me/projects/devhq" },
        { name: "payroll-api", repo: "/home/me/projects/payroll-api" },
        // Two checkouts named alike name neither.
        { name: "site-a", repo: "/srv/a/site" },
        { name: "site-b", repo: "/srv/b/site" },
      ],
      workspaces: [workspace({ dir: "/ws/payroll-api/x", project: "payroll-api", ticket_id: null, branch: "spike" })],
      terminals: [
        // His label outranks every folder.
        listed(claudeTerminal({ id: "t1", cwd: "/home/me/projects/devhq/src", labels: { [PROJECT_LABEL]: "payroll-api" } })),
        listed(claudeTerminal({ id: "t2", cwd: "/ws/payroll-api/x/src" })),
        listed(claudeTerminal({ id: "t3", cwd: "/home/me/projects/devhq/src/web" })),
        // Another clone of devhq: its folder name says so.
        listed(claudeTerminal({ id: "t4", cwd: "/home/me/workspaces/devhq/feat-x/devhq/src" })),
        listed(claudeTerminal({ id: "t5", cwd: "/tmp/site" })),
        listed(claudeTerminal({ id: "t6", cwd: "/home/me" })),
      ],
    });
    const byKey = new Map(sessionsOf(f).map((s) => [s.key, s.project]));
    expect(Object.fromEntries(byKey)).toEqual({ "hc:t1": "payroll-api", "hc:t2": "payroll-api", "hc:t3": "devhq", "hc:t4": "devhq", "hc:t5": null, "hc:t6": null });
  });

  test("acme-192: any chat on no ticket labelled devhq.project=<p> is that project's", () => {
    const f = facts({
      tickets: [ticket({ id: 10, project: "devhq" })],
      workspaces: [workspace({ dir: "/ws/app/a", ticket_id: 10 })],
      terminals: [
        listed(claudeTerminal({ id: "t1", cwd: "/home/me", labels: { [PROJECT_LABEL]: "devhq" } })),
        listed(claudeTerminal({ id: "t2", cwd: "/home/me", labels: { [PROJECT_LABEL]: " meal-plan " } })),
        // Unlabelled, in no project's folder: no project.
        listed(claudeTerminal({ id: "t3", cwd: "/home/me" })),
        // On a ticket by its workspace: the ticket's project wins over a label.
        listed(claudeTerminal({ id: "t4", cwd: "/ws/app/a", labels: { [PROJECT_LABEL]: "meal-plan" } })),
        // An orchestrator keeps its label, as before.
        listed(terminal({ id: "t5", cwd: "/home/me/projects/devhq", app: "antigravity", labels: { [ROLE_LABEL]: ORCHESTRATOR_ROLE, [PROJECT_LABEL]: "devhq" } })),
      ],
    });
    const byKey = new Map(sessionsOf(f).map((s) => [s.key, s]));
    expect(byKey.get("hc:t1")).toMatchObject({ ticket: null, role: null, project: "devhq" });
    expect(byKey.get("hc:t2")).toMatchObject({ ticket: null, project: "meal-plan" });
    expect(byKey.get("hc:t3")).toMatchObject({ ticket: null, project: null });
    expect(byKey.get("hc:t4")).toMatchObject({ ticket: { id: 10 }, project: "devhq" });
    expect(byKey.get("hc:t5")).toMatchObject({ role: "orchestrator", project: "devhq" });
  });

  test("a terminal labelled for a live run is that run's, never a second session", () => {
    const f = facts({
      tickets: [ticket({ id: 10 })],
      runs: [run({ id: 1, ticket_id: 10, terminal_id: "t3", launch_id: "launch-a" })],
      terminals: [
        listed(claudeTerminal({ id: "t3", labels: { [RUN_LABEL]: "launch-a" } })),
        listed(claudeTerminal({ id: "t4", labels: { [RUN_LABEL]: "launch-a" }, state: "live" })),
      ],
    });
    expect(sessionsOf(f).map((s) => s.key)).toEqual(["run:1"]);
  });
});

describe("sessions: chats", () => {
  test("a run's chat is the one its session id names", () => {
    const named = chat({ sessionId: "s-1", folder: "/elsewhere" });
    const f = facts({
      tickets: [ticket({ id: 10 })],
      runs: [run({ id: 1, ticket_id: 10, terminal_id: "t3", harness_session_id: "s-1" })],
      terminals: [listed(claudeTerminal({ id: "t3" }))],
      chats: [chat({ sessionId: "s-2", folder: "/ws/app/a" }), named],
    });
    expect(sessionsOf(f)[0].chat).toBe(named);
  });

  test("otherwise the one chat of its harness in its folder that began after its terminal did", () => {
    const mine = chat({ sessionId: "s-new", folder: "/p", startedAt: hoursAgo(1), lastActivityAt: hoursAgo(0.1) });
    const f = facts({
      terminals: [listed(claudeTerminal({ id: "t3", cwd: "/p", startedAt: hoursAgo(2) }))],
      chats: [chat({ sessionId: "s-old", folder: "/p", startedAt: hoursAgo(30), lastActivityAt: hoursAgo(5) }), mine, chat({ sessionId: "c", folder: "/p", harness: "codex" })],
    });
    expect(sessionsOf(f)[0].chat).toBe(mine);
  });

  test("a new session never inherits an older session's chat link: only a transcript begun since it began is its", () => {
    const yesterday = chat({ sessionId: "s-old", folder: "/ws/app/a", startedAt: hoursAgo(24), chatUrl: "https://claude.ai/code/session_old" });
    const run1 = run({ id: 1, ticket_id: 10, terminal_id: "t3", started_at: minutesAgo(10) });
    const base = { tickets: [ticket({ id: 10 })], runs: [run1], terminals: [listed(claudeTerminal({ id: "t3", cwd: "/ws/app/a", startedAt: minutesAgo(9) }))] };
    expect(sessionsOf(facts({ ...base, chats: [yesterday] }))[0].chat).toBeNull();
    const today = chat({ sessionId: "s-new", folder: "/ws/app/a", startedAt: minutesAgo(8) });
    expect(sessionsOf(facts({ ...base, chats: [yesterday, today] }))[0].chat).toBe(today);
    // Two begun since: either could be its, so neither is.
    const another = chat({ sessionId: "s-other", folder: "/ws/app/a", startedAt: minutesAgo(5) });
    expect(sessionsOf(facts({ ...base, chats: [today, another] }))[0].chat).toBeNull();
  });

  test("a session started by hand whose terminal's start is unknown gets no chat by folder", () => {
    const f = facts({
      terminals: [listed(claudeTerminal({ id: "t3", cwd: "/p", startedAt: null }))],
      chats: [chat({ sessionId: "s", folder: "/p", startedAt: hoursAgo(1) })],
    });
    expect(sessionsOf(f)[0].chat).toBeNull();
  });

  test("an adopted run began with its terminal, before the adoption: a transcript begun since the terminal is its", () => {
    const own = chat({ sessionId: "s-hand", folder: "/p", startedAt: hoursAgo(2) });
    const f = facts({
      tickets: [ticket({ id: 10 })],
      runs: [run({ id: 1, ticket_id: 10, folder: "/p", terminal_id: "t3", started_at: minutesAgo(1) })],
      terminals: [listed(claudeTerminal({ id: "t3", cwd: "/p", startedAt: hoursAgo(3) }))],
      chats: [chat({ sessionId: "s-older", folder: "/p", startedAt: hoursAgo(30) }), own],
    });
    expect(sessionsOf(f)[0].chat).toBe(own);
  });

  test("two sessions of one harness in one folder get no guessed chat", () => {
    const f = facts({
      terminals: [listed(claudeTerminal({ id: "t3", cwd: "/p" })), listed(claudeTerminal({ id: "t4", cwd: "/p" }))],
      chats: [chat({ sessionId: "s", folder: "/p" })],
    });
    expect(sessionsOf(f).map((s) => s.chat)).toEqual([null, null]);
  });

  test("a session on another machine has no chat: transcripts are read on home", () => {
    const f = facts({
      sources: [
        { backend: "hc", machine: null, reach: "reachable", why: null },
        { backend: "hc", machine: "thinkpad", reach: "reachable", why: null },
      ],
      terminals: [listed(claudeTerminal({ id: "t3", machine: "thinkpad", cwd: "/p" }))],
      chats: [chat({ sessionId: "s", folder: "/p" })],
    });
    expect(sessionsOf(f)[0].chat).toBeNull();
  });
});

describe("sessionDisplayName: what a session calls itself, apart from its ticket", () => {
  const named = (over: Partial<Parameters<typeof terminal>[0]>, chatTitle: string | null = null) =>
    sessionDisplayName({ terminal: terminal({ id: "t1", ...over }), chat: chatTitle === null ? null : chat({ sessionId: "s1", folder: "/", title: chatTitle }) });

  test("its Herdr name; a title that says the name and more stands for it; a different title doesn't", () => {
    expect(named({ name: "Manager" })).toBe("Manager");
    expect(named({ name: "devhq v2", title: "◑ devhq-v2: boat titles" })).toBe("devhq-v2: boat titles");
    expect(named({ name: "Manager", title: "✳ Fix the login bug" })).toBe("Manager");
    expect(named({ name: "  UX triage bottleneck  " })).toBe("UX triage bottleneck");
  });

  test("else the tab it sits in, never one Herdr named; with a different title, both", () => {
    expect(named({ labels: { where: "agents / planner" } })).toBe("planner");
    for (const where of ["work / tab 1", "work / Tab2", "main", "agents / shell", "x / terminal"]) expect([where, named({ labels: { where } })]).toEqual([where, null]);
    expect(named({ labels: { where: "agents / planner" }, title: "● Planner" })).toBe("planner");
    expect(named({ labels: { where: "agents / planner" }, title: "planner: the week's tickets" })).toBe("planner: the week's tickets");
    expect(named({ labels: { where: "agents / planner" }, title: "Fix the login bug" })).toBe("planner — Fix the login bug");
  });

  test("else its terminal's title, else its chat's, without its status glyph", () => {
    expect(named({ title: "● Fix boat captions" })).toBe("Fix boat captions");
    expect(named({ title: "⠋ Fix boat captions" })).toBe("Fix boat captions");
    expect(named({ title: "• Fix boat captions" })).toBe("Fix boat captions");
    expect(named({}, "Retry the upload")).toBe("Retry the upload");
    expect(named({ title: "claude" }, "Retry the upload")).toBe("Retry the upload");
  });

  test("null for a path, a shell's prompt, the bare name of the program, or nothing at all, so its folder stands for it", () => {
    for (const title of ["/", "~", "~/projects/devhq", "/home/me/x", "dev@dev-server: ~/projects", "claude", "✳ Claude Code", "claude-code", "AGY", "codex", "pi", "zsh", "bash", "●", "   "]) {
      expect([title, named({ title })]).toEqual([title, null]);
    }
    expect(named({ name: "claude", labels: { where: "x / tab 1" } }, "~/notes")).toBeNull();
    expect(named({})).toBeNull();
    expect(sessionDisplayName({ terminal: null, chat: null })).toBeNull();
  });
});

describe("findTarget", () => {
  const f = facts({
    tickets: [ticket({ id: 10, slug: "acme-10" }), ticket({ id: 11, slug: "acme-11" })],
    workspaces: [workspace({ dir: "/ws/app/b", ticket_id: 11 })],
    runs: [run({ id: 1, ticket_id: 10, terminal_id: "t3" }), run({ id: 2, ticket_id: 11, ended_at: hoursAgo(3), end_reason: "exited" })],
    terminals: [listed(claudeTerminal({ id: "t3" })), listed(claudeTerminal({ id: "t4", cwd: "/ws/app/b" }))],
  });
  const sessions = sessionsOf(f);

  test("a ticket names its live run's session, or a session in its workspace", () => {
    expect(findTarget(f, sessions, "acme-10")).toMatchObject({ ticket: { id: 10 }, run: { id: 1 }, session: { key: "run:1" } });
    expect(findTarget(f, sessions, "acme-11")).toMatchObject({ ticket: { id: 11 }, run: null, session: { key: "hc:t4" } });
  });

  test("a run id names that run, live or ended; a terminal names its session", () => {
    expect(findTarget(f, sessions, "2")).toMatchObject({ ticket: { id: 11 }, run: { id: 2 }, session: null });
    expect(findTarget(f, sessions, "t4")).toMatchObject({ session: { key: "hc:t4" } });
    expect(findTarget(f, sessions, "t3")).toMatchObject({ session: { key: "run:1" }, ticket: { id: 10 } });
  });

  test("anything else is refused, saying what it takes", () => {
    expect(() => findTarget(f, sessions, "nope")).toThrow('Nothing called "nope" is here');
    expect(() => findTarget(f, sessions, "t99")).toThrow(/Nothing called "t99"/);
  });
});
