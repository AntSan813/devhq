/**
 * Starting, stopping and resuming agents (agents/launch.ts), in process,
 * against the hc stand-in and a real project in a temp git repo. The
 * harness is the real Claude adapter (its command line, its wiring), with
 * its two probes of the machine replaced: whether it is installed, and its
 * fuel. Nothing real is started: the hc stand-in records what it was asked
 * to run and runs nothing.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { LAUNCH_LINES, type Harness, type UsageSnapshot } from "../src/core/agents/harness";
import { claudeHarness, CLAUDE_SETTINGS_FILE } from "../src/core/agents/harness/claude";
import { LAUNCH_ID_VAR } from "../src/core/agents/harness/shared";
import {
  resumableRun,
  startAgent,
  startNext,
  stopRun,
  type LaunchDeps,
  type StartAsk,
} from "../src/core/agents/launch";
import { RUN_LABEL, type Terminal } from "../src/core/agents/terminal";
import { hcTerminal } from "../src/core/agents/terminal-hc";
import { addDependency } from "../src/core/dependencies";
import { hookFiles, hooksDirOf } from "../src/core/githooks";
import type { TerminalBackends } from "../src/core/facts";
import { eventsOfTicket } from "../src/core/ledger/events";
import { readyTickets } from "../src/core/ledger/ready";
import { getRun, liveRunOfTicket, recordHarnessSession, runsOfTicket } from "../src/core/ledger/runs";
import { record } from "../src/core/ledger/sightings";
import { decideMemoryGate } from "../src/core/memory-gate";
import { createTicket, updateTicket, type Ticket } from "../src/core/tickets";
import { createWorkspace } from "../src/core/workspace-create";
import { getWorkspaceByTicketId } from "../src/core/workspaces";
import { DevhqError } from "../src/ui";
import { eventually, makeStandins, type Standins } from "./standins";
import { programOf } from "./standins/hc";
import { filesUnder, git, setupWorld, teardownWorld, type World } from "./workspace-fixtures";

let world: World;
let standins: Standins;

beforeEach(() => {
  world = setupWorld();
  standins = makeStandins();
});

afterEach(() => {
  standins.shutdown();
  teardownWorld();
});

const HOME = "devbox";
const ROOMY = decideMemoryGate({ machine: null, reading: { freeMb: 8000, totalMb: 16000 }, thresholdMb: 1024, users: [] });
const TIGHT = decideMemoryGate({ machine: null, reading: { freeMb: 300, totalMb: 16000 }, thresholdMb: 1024, users: [] });

/** The Claude adapter, installed and with `usedPct` of its 5-hour window used (null: unknown), and `weekPct` of its week. */
function claude(o: { usedPct?: number | null; weekPct?: number; available?: boolean; wire?: Harness["wire"] } = {}): Harness {
  const week = o.weekPct === undefined ? null : { usedPct: o.weekPct, resetsAt: Date.now() + 3 * 86_400_000 };
  const reading: UsageSnapshot | null =
    o.usedPct === undefined || o.usedPct === null ? null : { fiveHour: { usedPct: o.usedPct, resetsAt: Date.now() + 3_600_000 }, week, at: Date.now() };
  return {
    ...claudeHarness,
    available: async () => (o.available === false ? { ok: false, why: "claude isn't on the login PATH on devbox" } : { ok: true }),
    usage: async () => reading,
    ...(o.wire ? { wire: o.wire } : {}),
  };
}

function deps(o: { harness?: Harness; memory?: typeof ROOMY; hc?: Terminal } = {}): LaunchDeps {
  const hc = o.hc ?? hcTerminal({ env: { ...process.env, ...standins.env } });
  const backends = { hc, tmux: hc } as TerminalBackends;
  return { backends, now: Date.now, home: HOME, harness: () => o.harness ?? claude(), memory: () => o.memory ?? ROOMY };
}

function ask(ticket: Ticket, over: Partial<StartAsk> = {}): StartAsk {
  return {
    ticket,
    harness: "claude",
    machine: null,
    trust: "ask",
    kickoff: true,
    take: false,
    force: { lowMemory: false },
    actor: "you",
    actorRef: null,
    ...over,
  };
}

function aTicket(title = "Weekly planner: drag recipes onto days"): Ticket {
  world.project("app");
  return createTicket({ project: "app", title });
}

const thrown = async (p: Promise<unknown>): Promise<DevhqError> => {
  try {
    await p;
  } catch (err) {
    return err as DevhqError;
  }
  throw new Error("expected it to throw");
};

const live = () => standins.hc().terminals.filter((t) => t.state === "live");

describe("devhq start, end to end", () => {
  test("claims a run, makes the ticket's workspace, wires it, and starts claude in hc with its labels, name and launch line", async () => {
    const t = aTicket();
    const started = await startAgent(ask(t), deps());

    // The workspace: the ticket's, made now, in the folder layout.
    const ws = getWorkspaceByTicketId(t.id)!;
    expect(ws).toMatchObject({ layout: "folder", branch: t.slug, project: "app" });
    expect(started.workspace).toMatchObject({ dir: ws.dir, branch: t.slug, project: "app", repos: 1, made: true });
    expect(started.workspace.urls.map((u) => u.service)).toEqual(["web"]);
    expect(existsSync(join(ws.dir, ".devhq", CLAUDE_SETTINGS_FILE))).toBe(true);

    // The run: live, in hc's terminal, by its bare id on home.
    const run = getRun(started.run.id)!;
    expect(run).toMatchObject({ ticket_id: t.id, workspace_uid: ws.uid, folder: ws.dir, harness: "claude", machine: null, terminal_backend: "hc", terminal_id: "t1", trust: "ask", started_by: "you", ended_at: null });
    expect(started).toMatchObject({ terminal: "t1", name: `devbox-claude-${t.slug}`, remote: `devbox-claude-${t.slug}`, told: LAUNCH_LINES.kickoff, attach: ["hc", "attach", "t1"], replaced: null, resumed: null });

    // The terminal: labelled for its run, workspace and ticket, named, in the workspace folder.
    const [term] = live();
    expect(term.labels).toEqual({ [RUN_LABEL]: run.launch_id!, "devhq.ws": ws.uid, "devhq.ticket": t.slug, where: `app / ${t.title}` });
    expect(term.name).toBe(`devbox-claude-${t.slug}`);
    expect(term.cwd).toBe(ws.dir);

    // Its program: through env, the parent-session markers unset, the launch id set, and the launch line last.
    expect(term.argv.slice(0, 3)).toEqual(["env", "-u", "CLAUDECODE"]);
    expect(term.argv).toContain("ANTHROPIC_API_KEY");
    const program = programOf(term.argv);
    expect(program[0]).toBe("claude");
    expect(term.argv).toContain(`${LAUNCH_ID_VAR}=${run.launch_id}`);
    expect(program).toContain("--remote-control");
    expect(program.slice(-2)).toEqual(["--", LAUNCH_LINES.kickoff]);
    expect(program).not.toContain("--permission-mode");

    // One run.started, by him.
    const startedEvents = eventsOfTicket(t.id).filter((e) => e.kind === "run.started");
    expect(startedEvents).toHaveLength(1);
    expect(startedEvents[0]).toMatchObject({ actor: "you", run_id: run.id, workspace_uid: ws.uid });
    expect(JSON.parse(startedEvents[0].data)).toMatchObject({ harness: "claude", terminal: "t1", trust: "ask", kickoff: true });
  });

  test("--no-kickoff opens it idle, with no line at all; trust auto turns its prompts off; model and effort pass through", async () => {
    const t = aTicket();
    const started = await startAgent(ask(t, { kickoff: false, trust: "auto", model: "opus", effort: "high" }), deps());
    expect(started.told).toBeNull();
    const program = programOf(live()[0].argv);
    for (const line of Object.values(LAUNCH_LINES)) expect(program).not.toContain(line);
    expect(program).toEqual(expect.arrayContaining(["--permission-mode", "bypassPermissions", "--model", "opus", "--effort", "high"]));
    expect(getRun(started.run.id)!.trust).toBe("auto");
  });

  test("a second start reuses the ticket's workspace once the first has stopped", async () => {
    const t = aTicket();
    const first = await startAgent(ask(t), deps());
    await stopRun(first.run, deps(), { actor: "you", actorRef: null });
    const second = await startAgent(ask(t), deps());
    expect(second.workspace).toMatchObject({ dir: first.workspace.dir, made: false });
    expect(second.terminal).toBe("t2");
  });

  test("devhq's git hooks are in its workspace before the agent starts, one made without them too; again, nothing changes", async () => {
    const { repo, config } = world.project("app");
    const t = createTicket({ project: "app", title: "Hooks" });
    // A workspace made before devhq installed git hooks: none in it.
    const made = (await createWorkspace({ projectRoot: repo, config, branch: t.slug, ticketId: t.id })).workspace;
    const checkout = join(made.dir, "app");
    git(checkout, "config", "--worktree", "--unset", "core.hooksPath");
    rmSync(hooksDirOf(made), { recursive: true, force: true });
    const hooksPath = () => spawnSync("git", ["-C", checkout, "config", "core.hooksPath"], { encoding: "utf8" }).stdout.trim();
    expect(hooksPath()).toBe("");

    const hc = hcTerminal({ env: { ...process.env, ...standins.env } });
    let atLaunch = null as string | null;
    const watching: Terminal = { ...hc, run: async (spec) => ((atLaunch = hooksPath()), hc.run(spec)) };
    const started = await startAgent(ask(t), deps({ hc: watching }));
    expect(atLaunch).toBe(hooksDirOf(made));
    expect(started.notes.filter((n) => n.includes("git hooks"))).toEqual([]);

    const before = filesUnder(hooksDirOf(made));
    await stopRun(started.run, deps(), { actor: "you", actorRef: null });
    await startAgent(ask(t), deps());
    expect(filesUnder(hooksDirOf(made))).toEqual(before);
    expect(hooksPath()).toBe(hooksDirOf(made));
  });

  test("a workspace with older devhq guard wiring loses the guard hook, ask rules, and blocking pre-push hook while keeping user rules", async () => {
    const { repo, config } = world.project("app");
    const t = createTicket({ project: "app", title: "Wired long ago" });
    const made = (await createWorkspace({ projectRoot: repo, config, branch: t.slug, ticketId: t.id })).workspace;
    const settings = join(made.dir, ".devhq", CLAUDE_SETTINGS_FILE);
    const old = {
      skipDangerousModePermissionPrompt: true,
      permissions: {
        ask: [
          "Bash(sqlite3 *.devhq/devhq.db*)",
          "Bash(devhq db migrate *)",
          "Bash(supabase db push *)",
          "Bash(supabase db reset *--linked*)",
          "Bash(supabase migration up *--linked*)",
          "Bash(supabase migration repair *)",
          "Bash(rm *)",
        ],
        allow: ["mcp__devhq"],
      },
      hooks: {
        SessionStart: [{ hooks: [{ type: "command", command: "DEVHQ_HOME=/home/me /home/me/.bun/bin/bun run /home/me/projects/devhq/src/index.ts agent hook session-start claude" }] }],
        PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "DEVHQ_HOME=/home/me /home/me/.bun/bin/bun run /home/me/projects/devhq/src/index.ts agent hook guard ask /home/me/workspaces/app/feat main" }] }],
        Stop: [{ hooks: [{ type: "command", command: "say done" }] }],
      },
    };
    writeFileSync(settings, JSON.stringify(old, null, 2) + "\n");
    writeFileSync(join(hooksDirOf(made), "pre-push"), "#!/bin/sh\n# devhq-managed-git-hook: pre-push.\nexit 1\n");

    await startAgent(ask(t), deps());
    const now = JSON.parse(readFileSync(settings, "utf8"));
    expect(now.permissions).toEqual({ ask: ["Bash(rm *)"], allow: ["mcp__devhq"] });
    expect(Object.keys(now.hooks)).toEqual(["SessionStart", "Stop"]);
    expect(JSON.stringify(now)).not.toContain("agent hook guard");
    expect(readFileSync(join(hooksDirOf(made), "pre-push"), "utf8")).toBe(hookFiles()["pre-push"]);
    const checkout = join(made.dir, "app");
    writeFileSync(join(checkout, "a.txt"), "a\n");
    git(checkout, "add", "a.txt");
    git(checkout, "commit", "-q", "-m", "work");
    expect(spawnSync("git", ["-C", checkout, "push", "origin", "HEAD:main"], { encoding: "utf8" }).status).toBe(0);
  });

  test("fuel never stops a start, nor warns: its report carries the gauge every page shows, unknown when the store can't answer, none for a harness with no store", async () => {
    const t = aTicket();
    const full = await startAgent(ask(t), deps({ harness: claude({ usedPct: 97, weekPct: 96 }) }));
    expect(full.fuel).toMatchObject({ harness: "claude", known: true, fiveHour: { usedPct: 97 }, week: { usedPct: 96 } });
    expect(full.notes.filter((n) => /%|fuel|usage/i.test(n))).toEqual([]);
    await stopRun(full.run, deps(), { actor: "you", actorRef: null });
    const unknown = await startAgent(ask(t), deps({ harness: claude({ usedPct: null }) }));
    expect(unknown.fuel).toEqual({ harness: "claude", fiveHour: null, week: null, known: false, readAt: null });
    await stopRun(unknown.run, deps(), { actor: "you", actorRef: null });
    const storeless = await startAgent(ask(t), deps({ harness: { ...claude(), usage: undefined } }));
    expect(storeless.fuel).toBeNull();
  });

  test("a start on another machine is refused before anything is claimed", async () => {
    const t = aTicket();
    const err = await thrown(startAgent(ask(t, { machine: "thinkpad" }), deps()));
    expect(err.code).toBe("START_ELSEWHERE");
    expect(runsOfTicket(t.id)).toEqual([]);
  });
});

describe("the claim", () => {
  test("two starts at once: one wins, and the other is refused naming the run that holds the ticket", async () => {
    const t = aTicket();
    const results = await Promise.allSettled([startAgent(ask(t), deps()), startAgent(ask(t), deps())]);
    const won = results.filter((r) => r.status === "fulfilled");
    const lost = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
    expect(won).toHaveLength(1);
    expect(lost).toHaveLength(1);
    const winner = (won[0] as PromiseFulfilledResult<Awaited<ReturnType<typeof startAgent>>>).value.run;
    expect(lost[0].reason).toBeInstanceOf(DevhqError);
    expect(lost[0].reason.code).toBe("RUN_CLAIMED");
    expect(lost[0].reason.message).toContain(`#${winner.id}`);
    expect(live()).toHaveLength(1);
    expect(liveRunOfTicket(t.id)!.id).toBe(winner.id);
  });

  test("a ticket whose agent is running is refused, naming it, with --take as the way to replace it", async () => {
    const t = aTicket();
    const first = await startAgent(ask(t), deps());
    const err = await thrown(startAgent(ask(t), deps()));
    expect(err.code).toBe("RUN_CLAIMED");
    expect(err.message).toContain(`run #${first.run.id}, claude on devbox, in t1`);
    expect(err.detail?.hint).toContain(`devhq start ${t.slug} --take`);
    expect(runsOfTicket(t.id)).toHaveLength(1);
  });

  test("--take stops the running agent, its whole terminal, and starts in its place", async () => {
    const t = aTicket();
    const first = await startAgent(ask(t), deps());
    const second = await startAgent(ask(t, { take: true }), deps());
    expect(second.replaced).toEqual({ run: first.run.id, reason: "stopped" });
    expect(getRun(first.run.id)).toMatchObject({ end_reason: "stopped" });
    const terminals = standins.hc().terminals;
    expect(terminals.find((x) => x.address === "t1")).toMatchObject({ state: "finished", reason: "killed" });
    expect(live().map((x) => x.address)).toEqual(["t2"]);
  });

  test("--take over a run hc can't be asked about is refused: the old agent may still run, so it keeps its run and its terminal", async () => {
    const t = aTicket();
    const first = await startAgent(ask(t), deps());
    const hc = hcTerminal({ env: { ...process.env, ...standins.env } });
    const flaky: Terminal = {
      ...hc,
      list: async () => {
        throw new DevhqError("hc didn't answer: the core is busy", "HC_UNREACHABLE");
      },
    };
    const err = await thrown(startAgent(ask(t, { take: true, harness: "codex" }), deps({ hc: flaky })));
    expect(err.code).toBe("RUN_CLAIMED");
    expect(err.message).toContain("couldn't tell if the old agent is still running: hc didn't answer: the core is busy");
    expect(getRun(first.run.id)!.ended_at).toBeNull();
    expect(runsOfTicket(t.id)).toHaveLength(1);
    expect(live().map((x) => x.address)).toEqual(["t1"]);
    expect(standins.calls("hc").filter((c) => c.argv[0] === "kill")).toEqual([]);
  });

  test("a run whose terminal hc no longer has (a restart) ends as lost, with no --take needed", async () => {
    const t = aTicket();
    const first = await startAgent(ask(t), deps());
    standins.removeHcTerminal("t1");
    const second = await startAgent(ask(t), deps());
    expect(second.replaced).toEqual({ run: first.run.id, reason: "lost" });
    expect(getRun(first.run.id)!.end_reason).toBe("lost");
  });
});

describe("a failure after the claim leaves no live run and nothing running", () => {
  /** The ticket has no live run, nothing runs in hc, and its last run ended failed, saying why. */
  function nothingStarted(t: Ticket, code: string, why: string) {
    expect(liveRunOfTicket(t.id)).toBeNull();
    expect(live()).toEqual([]);
    const [run] = runsOfTicket(t.id);
    expect(run.end_reason).toBe("failed");
    const ended = eventsOfTicket(t.id).filter((e) => e.kind === "run.ended" && e.run_id === run.id);
    expect(ended).toHaveLength(1);
    expect(JSON.parse(ended[0].data).why).toContain(why);
    expect(eventsOfTicket(t.id).some((e) => e.kind === "run.started")).toBe(false);
    return code;
  }

  test("the memory gate: refused, and no workspace is made", async () => {
    const t = aTicket();
    const err = await thrown(startAgent(ask(t), deps({ memory: TIGHT })));
    expect(err.code).toBe(nothingStarted(t, "MEMORY_LOW", "Only 300 MB free"));
    expect(getWorkspaceByTicketId(t.id)).toBeNull();
    // Forced, it starts, and says so.
    const forced = await startAgent(ask(t, { force: { lowMemory: true } }), deps({ memory: TIGHT }));
    expect(forced.notes[0]).toContain("--force-low-memory");
  });

  test("the harness isn't on the machine", async () => {
    const t = aTicket();
    const err = await thrown(startAgent(ask(t), deps({ harness: claude({ available: false }) })));
    expect(err.code).toBe(nothingStarted(t, "HARNESS_UNAVAILABLE", "isn't on the login PATH"));
  });

  test("the workspace can't be made: its folder is already there", async () => {
    const t = aTicket();
    mkdirSync(join(world.dir, "workspaces", "app", t.slug), { recursive: true });
    const err = await thrown(startAgent(ask(t), deps()));
    expect(err.code).toBe(nothingStarted(t, "WORKSPACE_EXISTS", "already exists"));
  });

  test("the wiring fails", async () => {
    const t = aTicket();
    const wire = async () => {
      throw new Error("disk full");
    };
    const err = await thrown(startAgent(ask(t), deps({ harness: claude({ wire }) })));
    expect(err.code).toBe(nothingStarted(t, "START_FAILED", "disk full"));
  });

  test("hc refuses to start it", async () => {
    const t = aTicket();
    // The workspace is made first; hc's core then can't answer.
    const hc = hcTerminal({ env: { ...process.env, ...standins.env } });
    const failing: Terminal = { ...hc, run: async () => { standins.script("hc", { fail: { kind: "unreachable", message: "the core is down" } }); return hc.run({ machine: null, argv: ["x"], cwd: "/", labels: {} }); } };
    const err = await thrown(startAgent(ask(t), deps({ hc: failing })));
    standins.script("hc", {});
    expect(err.code).toBe(nothingStarted(t, "HC_UNREACHABLE", "the core is down"));
  });

  test("hc started it, then its answer failed: the terminal it made is found by its label and killed", async () => {
    const t = aTicket();
    const hc = hcTerminal({ env: { ...process.env, ...standins.env } });
    const flaky: Terminal = {
      ...hc,
      run: async (spec) => {
        await hc.run(spec);
        throw new Error("hc run timed out");
      },
    };
    const err = await thrown(startAgent(ask(t), deps({ hc: flaky })));
    expect(err.code).toBe(nothingStarted(t, "START_FAILED", "timed out"));
    expect(err.message).toBe(`devhq couldn't start claude on ${t.slug}: hc run timed out. devhq stopped what Herdr had started for it (t1).`);
    expect(err.detail?.hint).toContain("Nothing was left running");
    expect(standins.hc().terminals[0]).toMatchObject({ state: "finished", reason: "killed" });
  });

  test("taken for lost by the watcher while its workspace was made (a slow start): what hc started is killed, and it says why", async () => {
    const t = aTicket();
    const hc = hcTerminal({ env: { ...process.env, ...standins.env } });
    const slow: Terminal = {
      ...hc,
      run: async (spec) => {
        // The watcher's check after the grace: no terminal, so gone.
        record(liveRunOfTicket(t.id)!, { kind: "gone", at: Date.now() });
        return hc.run(spec);
      },
    };
    const err = await thrown(startAgent(ask(t), deps({ hc: slow })));
    expect(err.code).toBe("RUN_ENDED");
    expect(err.message).toContain("Its run ended (lost) while it was being started");
    expect(live()).toEqual([]);
  });

  test("stopped while it was being started: what hc started is killed, and the run stays stopped", async () => {
    const t = aTicket();
    const hc = hcTerminal({ env: { ...process.env, ...standins.env } });
    const d = deps({ hc });
    const racing: Terminal = {
      ...hc,
      run: async (spec) => {
        await stopRun(liveRunOfTicket(t.id)!, d, { actor: "you", actorRef: null });
        return hc.run(spec);
      },
    };
    const err = await thrown(startAgent(ask(t), { ...d, backends: { hc: racing, tmux: racing } as TerminalBackends }));
    expect(err.code).toBe("RUN_STOPPED");
    expect(err.message).toBe("It was stopped while it was being started. devhq stopped what Herdr had started for it (t1).");
    expect(liveRunOfTicket(t.id)).toBeNull();
    expect(runsOfTicket(t.id)[0].end_reason).toBe("stopped");
    expect(live()).toEqual([]);
  });
});

describe("a failure devhq can't clean up leaves the run live, holding the ticket, and says what may still run", () => {
  test("hc's answer failed and so did the kill that cleans up: it says hc kill t1, another start is refused, and devhq stop then kills it", async () => {
    const t = aTicket();
    const hc = hcTerminal({ env: { ...process.env, ...standins.env } });
    const flaky: Terminal = {
      ...hc,
      run: async (spec) => {
        await hc.run(spec);
        throw new Error("hc run timed out");
      },
      kill: async () => {
        throw new Error("hc kill timed out");
      },
    };
    const err = await thrown(startAgent(ask(t), deps({ hc: flaky })));
    expect(err.code).toBe("START_LEFT_RUNNING");
    expect(err.message).toBe(`devhq couldn't start claude on ${t.slug}: hc run timed out. Nor could it stop what Herdr may have started for it: hc kill timed out.`);
    expect(err.detail?.hint).toStartWith("The terminal may still be running: Herdr's command hc kill t1 stops it.");
    expect(`${err.message} ${err.detail?.why} ${err.detail?.hint}`).not.toContain("Nothing was left running");
    const held = liveRunOfTicket(t.id)!;
    expect(held).toMatchObject({ terminal_id: "t1", ended_at: null });
    expect(err.detail?.why).toContain(`Run #${held.id} stays live, holding the ticket`);
    expect(live().map((x) => x.address)).toEqual(["t1"]);

    // The claim holds over it: another start is refused, naming it; devhq stop, once hc answers, kills it and ends the run.
    const again = await thrown(startAgent(ask(t), deps()));
    expect(again.code).toBe("RUN_CLAIMED");
    expect(again.message).toContain(`run #${held.id}, claude on devbox, in t1`);
    expect(await stopRun(held, deps(), { actor: "you", actorRef: null })).toMatchObject({ killed: "t1", run: { end_reason: "stopped" } });
    expect(live()).toEqual([]);
  });

  test("hc's answer failed and hc can't say what it started: the run stays live, and it says how to find the terminal", async () => {
    const t = aTicket();
    const hc = hcTerminal({ env: { ...process.env, ...standins.env } });
    const flaky: Terminal = {
      ...hc,
      run: async (spec) => {
        await hc.run(spec);
        throw new Error("hc run timed out");
      },
      list: async () => {
        throw new Error("hc ls timed out");
      },
    };
    const err = await thrown(startAgent(ask(t), deps({ hc: flaky })));
    expect(err.code).toBe("START_LEFT_RUNNING");
    expect(err.message).toContain("Nor could it stop what Herdr may have started for it: hc ls timed out.");
    const held = liveRunOfTicket(t.id)!;
    expect(held).toMatchObject({ terminal_id: null, ended_at: null });
    expect(err.detail?.hint).toBe(
      `The terminal may still be running: Herdr's command hc ls --label ${RUN_LABEL}=${held.launch_id} finds it, and hc kill stops it. Or devhq stop ${t.slug}, once Herdr answers, stops it and ends the run.`,
    );
    expect(live().map((x) => x.address)).toEqual(["t1"]);
    expect(await stopRun(held, deps(), { actor: "you", actorRef: null })).toMatchObject({ killed: "t1", run: { end_reason: "stopped" } });
    expect(live()).toEqual([]);
  });
});

describe("devhq stop", () => {
  test("kills the terminal and its tree, ends the run as stopped, and a second stop changes nothing", async () => {
    const t = aTicket();
    const started = await startAgent(ask(t), deps());
    const who = { actor: "you" as const, actorRef: null };
    const stopped = await stopRun(started.run, deps(), who);
    expect(stopped).toMatchObject({ killed: "t1", ended: true, run: { end_reason: "stopped" } });
    expect(standins.hc().terminals[0]).toMatchObject({ state: "finished", reason: "killed" });
    expect(standins.calls("hc").filter((c) => c.argv[0] === "kill")).toHaveLength(1);
    const ended = eventsOfTicket(t.id).filter((e) => e.kind === "run.ended");
    expect(ended.map((e) => JSON.parse(e.data))).toEqual([{ reason: "stopped", terminal: "t1" }]);

    const again = await stopRun(started.run, deps(), who);
    expect(again).toMatchObject({ killed: null, ended: false, run: { end_reason: "stopped" } });
    expect(eventsOfTicket(t.id).filter((e) => e.kind === "run.ended")).toHaveLength(1);
  });

  test("with nothing running to kill, the run ends for what is true: a terminal gone is lost", async () => {
    const t = aTicket();
    const started = await startAgent(ask(t), deps());
    standins.removeHcTerminal("t1");
    const stopped = await stopRun(started.run, deps(), { actor: "you", actorRef: null });
    expect(stopped).toMatchObject({ killed: null, ended: true, run: { end_reason: "lost" } });
    expect(standins.calls("hc").filter((c) => c.argv[0] === "kill")).toEqual([]);
  });

  test("a stop that looked while the start had no terminal yet kills the one the start recorded meanwhile, then ends the run", async () => {
    const t = aTicket();
    const hc = hcTerminal({ env: { ...process.env, ...standins.env } });
    let looked!: () => void;
    const stopLooked = new Promise<void>((resolve) => (looked = resolve));
    // The start's hc answers only once the stop has asked for the run's terminal and heard of none.
    const startHc: Terminal = { ...hc, run: async (spec) => (await stopLooked, hc.run(spec)) };
    const starting = startAgent(ask(t), deps({ hc: startHc }));
    expect(await eventually(() => liveRunOfTicket(t.id) !== null)).toBe(true);
    const claimed = liveRunOfTicket(t.id)!;
    // The stop's lookup answers "nothing" only after the start has recorded its terminal.
    const stopHc: Terminal = { ...hc, list: async (q, signal) => { const seen = await hc.list(q, signal); looked(); await starting; return seen; } };
    const stopped = await stopRun(claimed, { backends: { hc: stopHc, tmux: stopHc } as TerminalBackends, now: Date.now }, { actor: "you", actorRef: null });

    expect(live()).toEqual([]);
    expect(standins.hc().terminals[0]).toMatchObject({ address: "t1", state: "finished", reason: "killed" });
    expect(stopped).toMatchObject({ killed: "t1", ended: true });
    expect(getRun(claimed.id)).toMatchObject({ terminal_id: "t1", end_reason: "stopped" });
  });

  test("a machine devhq can't ask leaves the run live: a stop that can't stop isn't one", async () => {
    const t = aTicket();
    const started = await startAgent(ask(t), deps());
    standins.script("hc", { fail: { kind: "unreachable", message: "the core is down" } });
    const err = await thrown(stopRun(started.run, deps(), { actor: "you", actorRef: null }));
    standins.script("hc", {});
    expect(err.code).toBe("HC_UNREACHABLE");
    expect(getRun(started.run.id)!.ended_at).toBeNull();
  });
});

describe("devhq resume", () => {
  test("after a restart, carries on the conversation by its session id, with the resume line, as a new run in the same workspace", async () => {
    const t = aTicket();
    const first = await startAgent(ask(t, { trust: "auto" }), deps());
    expect(recordHarnessSession(first.run.launch_id!, "claude", "S-41", { switched: false })).toBe(true);
    standins.removeHcTerminal("t1");

    const from = resumableRun(t);
    expect(from.id).toBe(first.run.id);
    const resumed = await startAgent(ask(t, { resume: from, trust: from.trust }), deps());
    expect(resumed).toMatchObject({ resumed: first.run.id, replaced: { run: first.run.id, reason: "lost" }, told: LAUNCH_LINES.resume });
    expect(resumed.workspace).toMatchObject({ dir: first.workspace.dir, made: false });
    const program = programOf(live()[0].argv);
    expect(program).toEqual(expect.arrayContaining(["--resume", "S-41", "--permission-mode", "bypassPermissions"]));
    expect(program.at(-1)).toBe(LAUNCH_LINES.resume);
    const startedEvents = eventsOfTicket(t.id).filter((e) => e.kind === "run.started" && e.run_id === resumed.run.id);
    expect(JSON.parse(startedEvents[0].data)).toMatchObject({ resumed: first.run.id, replaced: first.run.id });
  });

  test("--take carries on the conversation the old run holds once it is stopped, not the one it held when asked (a /clear meanwhile)", async () => {
    const t = aTicket();
    const first = await startAgent(ask(t), deps());
    recordHarnessSession(first.run.launch_id!, "claude", "S-A", { switched: false });
    const from = resumableRun(t);
    expect(from.harness_session_id).toBe("S-A");
    const hc = hcTerminal({ env: { ...process.env, ...standins.env } });
    // While the takeover looks the old run up, its own process moves to another conversation of its own.
    const clearing: Terminal = {
      ...hc,
      list: async (q, signal) => {
        recordHarnessSession(first.run.launch_id!, "claude", "S-B", { switched: true });
        return hc.list(q, signal);
      },
    };
    const resumed = await startAgent(ask(t, { resume: from, take: true }), deps({ hc: clearing }));
    expect(resumed).toMatchObject({ resumed: first.run.id, replaced: { run: first.run.id, reason: "stopped" } });
    expect(getRun(first.run.id)).toMatchObject({ harness_session_id: "S-B", end_reason: "stopped" });
    const program = programOf(live()[0].argv);
    expect(program).toEqual(expect.arrayContaining(["--resume", "S-B"]));
    expect(program).not.toContain("S-A");
  });

  test("--no-kickoff doesn't silence a resume's line", async () => {
    const t = aTicket();
    const first = await startAgent(ask(t), deps());
    recordHarnessSession(first.run.launch_id!, "claude", "S-1", { switched: false });
    await stopRun(first.run, deps(), { actor: "you", actorRef: null });
    const resumed = await startAgent(ask(t, { resume: resumableRun(t), kickoff: false }), deps());
    expect(resumed.told).toBe(LAUNCH_LINES.resume);
  });

  test("refused for a ticket whose conversation devhq doesn't know, and for a running one without --take", async () => {
    const t = aTicket();
    const first = await startAgent(ask(t), deps());
    expect((() => {
      try {
        resumableRun(t);
      } catch (err) {
        return (err as DevhqError).code;
      }
    })()).toBe("RESUME_UNKNOWN");
    recordHarnessSession(first.run.launch_id!, "claude", "S-1", { switched: false });
    const err = await thrown(startAgent(ask(t, { resume: resumableRun(t) }), deps()));
    expect(err.code).toBe("RUN_CLAIMED");
    expect(err.detail?.hint).toContain(`devhq resume ${t.slug} --take`);
  });
});

describe("the ready queue and start --next", () => {
  test("ready is status refined, every dependency done, and no live run; --next claims the first, and two at once take two", async () => {
    world.project("app");
    const [a, b, c, d] = ["A", "B", "C", "D"].map((title) => createTicket({ project: "app", title, status: "refined" }));
    const blocker = createTicket({ project: "app", title: "Blocker" });
    addDependency(c.id, blocker.id);
    updateTicket(d.slug, { status: "inbox" });
    expect(readyTickets().map((x) => x.slug)).toEqual([a.slug, b.slug]);
    expect(readyTickets({ project: "other" })).toEqual([]);

    const both = await Promise.all([0, 1].map(() => startNext(readyTickets(), ask(a), deps())));
    expect(both.map((s) => s.ticket.slug).sort()).toEqual([a.slug, b.slug].sort());
    expect(readyTickets()).toEqual([]);
    updateTicket(blocker.slug, { status: "archived" });
    expect(readyTickets().map((x) => x.slug)).toEqual([c.slug]);

    await startNext(readyTickets(), ask(a), deps());
    const err = await thrown(startNext(readyTickets(), ask(a), deps()));
    expect(err.code).toBe("NOTHING_READY");
  });

  test("--next claims a ticket only while it is ready still: one given an open dependency, or moved out of refined, since the queue was read is passed over", async () => {
    world.project("app");
    const [a, b, c] = ["A", "B", "C"].map((title) => createTicket({ project: "app", title, status: "refined" }));
    const queue = readyTickets();
    expect(queue.map((x) => x.slug)).toEqual([a.slug, b.slug, c.slug]);
    // After the queue was read: A gets a dependency still open, and B goes back to the inbox.
    addDependency(a.id, createTicket({ project: "app", title: "Blocker" }).id);
    updateTicket(b.slug, { status: "inbox" });

    const started = await startNext(queue, ask(a), deps());
    expect(started.ticket.slug).toBe(c.slug);
    expect(runsOfTicket(a.id)).toEqual([]);
    expect(runsOfTicket(b.id)).toEqual([]);
    expect(live()).toHaveLength(1);
    expect((await thrown(startNext([a, b], ask(a), deps()))).code).toBe("NOTHING_READY");
  });
});

describe("tmux launch fallback when Herdr Core (hc) is not installed", () => {
  test("falls back cleanly to tmux when hc throws HC_NOT_INSTALLED on home machine, records terminal_backend='tmux', and stops cleanly", async () => {
    const t = aTicket();
    const d = deps();
    const tmuxCalls: { kind: string; id: string }[] = [];
    const liveTmux = new Map<string, { cwd: string; labels: Record<string, string> }>();
    const missingHc: Terminal = {
      ...d.backends.hc,
      run: async () => {
        throw new DevhqError("Couldn't run hc: ENOENT", "HC_NOT_INSTALLED");
      },
    };
    const fakeTmux: Terminal = {
      id: "tmux",
      label: "tmux",
      can: { status: false, machines: false, events: false, attach: false, manageHosts: false, daemonControl: false },
      async run(spec) {
        const id = spec.name ?? "run-1";
        liveTmux.set(id, { cwd: spec.cwd, labels: spec.labels });
        tmuxCalls.push({ kind: "run", id });
        return { machine: null, id };
      },
      async get(ref) {
        const entry = liveTmux.get(ref.id);
        if (!entry) return null;
        return {
          ref,
          state: "live",
          status: "unknown",
          blockedKind: null,
          message: null,
          statusAt: null,
          app: null,
          turn: 0,
          pid: 1234,
          foregroundPid: null,
          foreground: null,
          startedAt: null,
          cwd: entry.cwd,
          labels: entry.labels,
          exitCode: null,
          exitReason: null,
          exitSignal: null,
          finishedAt: null,
        };
      },
      async list() {
        return [...liveTmux.entries()].map(([id, entry]) => ({
          ref: { machine: null, id },
          state: "live" as const,
          status: "unknown" as const,
          blockedKind: null,
          message: null,
          statusAt: null,
          app: null,
          turn: 0,
          pid: 1234,
          foregroundPid: null,
          foreground: null,
          startedAt: null,
          cwd: entry.cwd,
          labels: entry.labels,
          exitCode: null,
          exitReason: null,
          exitSignal: null,
          finishedAt: null,
        }));
      },
      async read() {
        return { text: "", complete: true };
      },
      async kill(ref) {
        liveTmux.delete(ref.id);
        tmuxCalls.push({ kind: "kill", id: ref.id });
      },
      attachArgv(ref) {
        return ["tmux", "attach-session", "-t", `=devhq-${ref.id}`];
      },
      async send() {
        return "sent";
      },
      async interrupt() {},
    };

    const fallbackDeps: LaunchDeps = { ...d, backends: { hc: missingHc, tmux: fakeTmux } };
    const started = await startAgent(ask(t), fallbackDeps);
    expect(started.run.terminal_backend).toBe("tmux");
    expect(started.run.terminal_id).toBe(started.name);
    expect(started.attach).toEqual(["tmux", "attach-session", "-t", `=devhq-${started.name}`]);
    expect(started.notes.some((n) => n.includes("local tmux session"))).toBe(true);
    expect(tmuxCalls).toEqual([{ kind: "run", id: started.name }]);

    // Stopping routes through the tmux backend recorded on the run.
    const stopped = await stopRun(started.run, fallbackDeps, { actor: "you", actorRef: null });
    expect(stopped.ended).toBe(true);
    expect(stopped.killed).toBe(started.name);
    expect(liveTmux.size).toBe(0);
    expect(getRun(started.run.id)?.end_reason).toBe("stopped");
  });

  test("marks run failed cleanly when neither hc nor tmux is installed", async () => {
    const t = aTicket();
    const d = deps();
    const missingHc: Terminal = {
      ...d.backends.hc,
      run: async () => {
        throw new DevhqError("Couldn't run hc: ENOENT", "HC_NOT_INSTALLED");
      },
    };
    const missingTmux: Terminal = {
      ...d.backends.hc,
      id: "tmux",
      label: "tmux",
      run: async () => {
        throw new DevhqError("tmux isn't on the PATH, and Herdr's command hc isn't either.", "TMUX_NOT_INSTALLED");
      },
    };
    const err = await thrown(startAgent(ask(t), { ...d, backends: { hc: missingHc, tmux: missingTmux } }));
    expect(err.code).toBe("TMUX_NOT_INSTALLED");
    expect(liveRunOfTicket(t.id)).toBeNull();
    expect(runsOfTicket(t.id)[0]?.end_reason).toBe("failed");
  });
});
