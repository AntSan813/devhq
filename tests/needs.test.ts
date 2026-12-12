import { describe, expect, test } from "bun:test";
import { RUN_LABEL } from "../src/core/agents/terminal";
import type { Facts } from "../src/core/facts";
import { FORGOTTEN } from "../src/core/ledger/runs";
import { sessionsOf } from "../src/core/sessions";
import { deck, finishesLeft, LOOSE_ROUTE, parseFinishedKey, ROCK_AT, type Card } from "../src/core/needs";
import {
  chat,
  claudeTerminal,
  event,
  facts,
  hoursAgo,
  listed,
  minutesAgo,
  NOW,
  ready,
  review,
  run,
  runFinished,
  serviceDied,
  serviceRestarted,
  terminal,
  ticket,
  workspace,
} from "./deck-fixtures";

const cardsOf = (f: Facts): Card[] => {
  const d = deck(f);
  return [...d.shown, ...d.more];
};

/** A live claude run on ticket `id`, in terminal t<id>, reporting `status`. */
function agent(id: number, status: Parameters<typeof claudeTerminal>[0] = { id: `t${id}` }) {
  return {
    run: run({ id, ticket_id: id, terminal_id: `t${id}`, folder: `/ws/app/${id}`, launch_id: `launch-${id}` }),
    terminal: listed(claudeTerminal({ cwd: `/ws/app/${id}`, labels: { [RUN_LABEL]: `launch-${id}` }, ...status, id: `t${id}` })),
    ticket: ticket({ id }),
  };
}

function withAgents(agents: ReturnType<typeof agent>[], over: Partial<Facts> = {}): Facts {
  return facts({
    runs: agents.map((a) => a.run),
    terminals: agents.map((a) => a.terminal),
    tickets: agents.map((a) => a.ticket),
    ...over,
  });
}

describe("W1: the list holds four kinds only", () => {
  test("Blocked, Died, Review and Finished, and nothing a ticket's age or a missing brief would invent (W17)", () => {
    const f = withAgents(
      [
        agent(1, { id: "t1", status: "blocked", blockedKind: "permission", message: "approve Bash: ls", statusAt: minutesAgo(3) }),
        agent(2, { id: "t2", status: "error", message: "crashed", statusAt: minutesAgo(5) }),
        agent(3, { id: "t3", status: "done", statusAt: minutesAgo(10) }),
      ],
      {
        reviews: [review({ ticket_id: 4 })],
        tickets: [ticket({ id: 1 }), ticket({ id: 2 }), ticket({ id: 3 }), ticket({ id: 4 }), ticket({ id: 5, status: "inbox", updated_at: hoursAgo(24 * 90) })],
      },
    );
    expect(cardsOf(f).map((c) => c.kind)).toEqual(["blocked", "died", "review", "finished"]);
  });
});

describe("W2: Blocked", () => {
  test("exists while hc reports a tracked terminal blocked, and shows the command exactly (W23, W24)", () => {
    const f = withAgents([agent(1, { id: "t1", status: "blocked", blockedKind: "permission", message: "approve Bash: psql $DEV_DATABASE_URL -f m.sql", statusAt: minutesAgo(3) })]);
    const [card] = cardsOf(f);
    expect(card).toMatchObject({
      kind: "blocked",
      at: minutesAgo(3),
      ticket: { slug: "acme-1" },
      session: { key: "run:1", harness: "claude", machine: "devbox", terminal: "t1" },
      move: { kind: "open-chat" },
      view: { says: "wants-to-run", tool: "Bash", text: "psql $DEV_DATABASE_URL -f m.sql" },
      message: "approve Bash: psql $DEV_DATABASE_URL -f m.sql",
    });
  });

  test("leaves as soon as hc reports anything else, with no action from him", () => {
    const f = withAgents([agent(1, { id: "t1", status: "working", statusAt: minutesAgo(1) })]);
    expect(cardsOf(f)).toEqual([]);
  });

  test("a session started by hand, on no ticket, that hc reports blocked has a card (the S1 exit check)", () => {
    const f = facts({
      terminals: [listed(claudeTerminal({ id: "t5", cwd: "/home/me/projects/payroll-api", status: "blocked", blockedKind: "question", message: "answer: Swap or replace? (Swap · Replace)" }))],
    });
    expect(cardsOf(f)).toMatchObject([
      { kind: "blocked", ticket: null, session: { key: "hc:t5", folder: "/home/me/projects/payroll-api" }, view: { says: "asks", text: "Swap or replace?", options: ["Swap", "Replace"] } },
    ]);
  });

  test("a terminal hc names no harness for is no agent of his, blocked or not", () => {
    const f = facts({ terminals: [listed(terminal({ id: "t6", app: null, status: "blocked", message: "?" }))] });
    expect(cardsOf(f)).toEqual([]);
  });

  test("W25: an unexpected shape, or a harness with none, is quoted verbatim with no reading", () => {
    const odd = withAgents([agent(1, { id: "t1", status: "blocked", blockedKind: "permission", message: "Claude needs your permission" })]);
    expect(cardsOf(odd)[0]).toMatchObject({ view: null, message: "Claude needs your permission" });
    const codex = facts({
      tickets: [ticket({ id: 1 })],
      runs: [run({ id: 1, ticket_id: 1, harness: "codex", terminal_id: "t1" })],
      terminals: [listed(terminal({ id: "t1", status: "blocked", blockedKind: "permission", message: "approve Bash: ls" }))],
    });
    expect(cardsOf(codex)[0]).toMatchObject({ kind: "blocked", view: null, message: "approve Bash: ls" });
  });
});

describe("W4: Died", () => {
  const ws = workspace({ dir: "/ws/app/1", uid: "w1", ticket_id: 1, branch: "aging" });

  test("a service that exited under a live run: what, when, and its session's chat as the move, the desk command beside it (round 9; the supervisor records no exit code)", () => {
    const f = withAgents([agent(1, { id: "t1", status: "working" })], {
      workspaces: [ws],
      events: [serviceDied({ at: minutesAgo(6), run_id: 1, ticket_id: 1 }, { service: "worker", dir: "/ws/app/1", pid: 4242, port: 30412 })],
    });
    expect(cardsOf(f)).toMatchObject([
      {
        kind: "died",
        at: minutesAgo(6),
        what: { cause: "service", service: "worker", restart: "devhq svc restart worker -w aging --project app" },
        move: { kind: "open-chat" },
        session: { key: "run:1" },
        ticket: { slug: "acme-1" },
      },
    ]);
  });

  test("a service whose workspace devhq doesn't know has no desk command to print", () => {
    const f = withAgents([agent(1, { id: "t1", status: "working" })], {
      events: [serviceDied({ at: minutesAgo(6), run_id: 1, ticket_id: 1 }, { service: "worker", dir: "/elsewhere", pid: 4242, port: 30412 })],
    });
    expect(cardsOf(f)).toMatchObject([{ what: { cause: "service", service: "worker", restart: null }, move: { kind: "open-chat" } }]);
  });

  test("leaves when its run ends: an agent no longer there can't restart it (W4)", () => {
    const died = serviceDied({ at: minutesAgo(6), run_id: 1, ticket_id: 1 }, { service: "worker", dir: "/ws/app/1", pid: 4242, port: 30412 });
    const ended = run({ id: 1, ticket_id: 1, started_at: hoursAgo(1), ended_at: minutesAgo(2), end_reason: "exited" });
    expect(cardsOf(facts({ tickets: [ticket({ id: 1 })], runs: [ended], workspaces: [ws], events: [died] }))).toEqual([]);
  });

  test("leaves when the service is back, or after a day", () => {
    const died = serviceDied({ at: minutesAgo(6), run_id: 1 }, { service: "worker", dir: "/ws/app/1", pid: 4242, port: 30412 });
    const back = serviceRestarted({ at: minutesAgo(2), run_id: 1 }, { service: "worker", dir: "/ws/app/1", pid: 4300, port: 30412 });
    const otherBack = serviceRestarted({ at: minutesAgo(2), run_id: 1 }, { service: "web", dir: "/ws/app/1", pid: 4301, port: 30413 });
    const elsewhere = serviceRestarted({ at: minutesAgo(2), run_id: 1 }, { service: "worker", dir: "/ws/app/2", pid: 4302, port: 30414 });
    const a = agent(1, { id: "t1", status: "working" });
    expect(cardsOf(withAgents([a], { events: [died, back] }))).toEqual([]);
    expect(cardsOf(withAgents([a], { events: [died, otherBack] }))).toHaveLength(1);
    expect(cardsOf(withAgents([a], { events: [died, elsewhere] }))).toHaveLength(1);
    expect(cardsOf(withAgents([a], { events: [{ ...died, at: hoursAgo(25) }] }))).toEqual([]);
  });

  test("the r9b review's 5: a service under a run whose terminal is lost, or whose session has gone, is no card: the lost run's card, or Tidy after a restart, is its move", () => {
    const died = serviceDied({ at: minutesAgo(6), run_id: 1, ticket_id: 1 }, { service: "worker", dir: "/ws/app/1", pid: 4242, port: 30412 });
    // Its terminal lost: the lost run's Resume is the one card.
    const lost = run({ id: 1, ticket_id: 1, started_at: hoursAgo(2), terminal_id: "t1", harness_session_id: "S-1" });
    expect(cardsOf(facts({ tickets: [ticket({ id: 1 })], runs: [lost], workspaces: [ws], events: [died] }))).toMatchObject([{ what: { cause: "lost" }, move: { kind: "resume" } }]);
    // Lost to a restart of home: Tidy's, and no card stands on the ticket.
    expect(cardsOf(facts({ homeBootedAt: hoursAgo(1), tickets: [ticket({ id: 1 })], runs: [lost], workspaces: [ws], events: [died] }))).toEqual([]);
    // Its terminal finished, the run not ended yet (the supervisor ends it): no session, and no card with no move.
    const a = agent(1, { id: "t1", status: "working" });
    const finished = { ...a.terminal, facts: { ...a.terminal.facts, state: "finished" as const } };
    expect(cardsOf(facts({ tickets: [a.ticket], runs: [a.run], terminals: [finished], events: [died] }))).toEqual([]);
  });

  test("the r9b review's 8: died, back and died again in one millisecond: the second death stands", () => {
    const at = minutesAgo(6);
    const data = { service: "worker", dir: "/ws/app/1", pid: 4242, port: 30412 };
    const first = { ...serviceDied({ at, run_id: 1, ticket_id: 1 }, data), id: 101 };
    const back = { ...serviceRestarted({ at, run_id: 1 }, data), id: 102 };
    const again = { ...serviceDied({ at, run_id: 1, ticket_id: 1 }, data), id: 103 };
    const a = agent(1, { id: "t1", status: "working" });
    expect(cardsOf(withAgents([a], { events: [first, back, again] })).map((c) => c.key)).toEqual(["died:service:103"]);
    expect(cardsOf(withAgents([a], { events: [first, back] }))).toEqual([]);
  });

  test("a live run whose terminal was lost: Resume when devhq knows its conversation, else Start, with no time to claim", () => {
    const f = facts({ tickets: [ticket({ id: 1 })], runs: [run({ id: 1, ticket_id: 1, terminal_id: "t1", harness_session_id: "S-1" })] });
    expect(cardsOf(f)).toMatchObject([{ kind: "died", at: null, what: { cause: "lost" }, move: { kind: "resume" }, session: { key: "run:1" } }]);
    const unknown = facts({ tickets: [ticket({ id: 1 })], runs: [run({ id: 1, ticket_id: 1, terminal_id: "t1" })] });
    expect(cardsOf(unknown)).toMatchObject([{ kind: "died", move: { kind: "start" } }]);
  });

  test("a run the supervisor ended as lost, until another run starts on its ticket, or for a day", () => {
    const lost = run({ id: 1, ticket_id: 1, started_at: hoursAgo(3), ended_at: hoursAgo(2), end_reason: "lost", harness_session_id: "S-1" });
    expect(cardsOf(facts({ tickets: [ticket({ id: 1 })], runs: [lost] }))).toMatchObject([
      { kind: "died", at: hoursAgo(2), what: { cause: "lost" }, move: { kind: "resume" }, session: { run: 1, chat: { kind: "none" } } },
    ]);
    const resumed = run({ id: 2, ticket_id: 1, started_at: hoursAgo(1), terminal_id: "t2" });
    expect(
      cardsOf(facts({ tickets: [ticket({ id: 1 })], runs: [lost, resumed], terminals: [listed(claudeTerminal({ id: "t2", status: "working" }))] })),
    ).toEqual([]);
    expect(cardsOf(facts({ tickets: [ticket({ id: 1 })], runs: [{ ...lost, ended_at: hoursAgo(25) }] }))).toEqual([]);
    // A start refused before it had a terminal never ran: the card stays.
    const refused = run({ id: 3, ticket_id: 1, started_at: hoursAgo(1), ended_at: hoursAgo(1), end_reason: "failed" });
    expect(cardsOf(facts({ tickets: [ticket({ id: 1 })], runs: [lost, refused] }))).toMatchObject([{ kind: "died", session: { run: 1 } }]);
  });

  test("a run he forgot by hand raises no card, though it ended lost; its terminal still live is one he started by hand (S3-fix3 #3)", () => {
    const tickets = [ticket({ id: 1 })];
    const forgot = run({ id: 1, ticket_id: 1, started_at: hoursAgo(3), ended_at: hoursAgo(2), end_reason: "lost", terminal_id: "t1", harness_session_id: "S-1" });
    const ended = (data: Record<string, unknown>) => event({ kind: "run.ended", actor: "you", ticket_id: 1, run_id: 1, at: hoursAgo(2), data });
    const forgotten = ended({ reason: "lost", why: FORGOTTEN });
    expect(cardsOf(facts({ tickets, runs: [forgot], events: [forgotten] }))).toEqual([]);
    // He forgot it, but its terminal runs on: the session shows as one he started, and nothing is a card.
    const live = facts({ tickets, runs: [forgot], events: [forgotten], terminals: [listed(claudeTerminal({ id: "t1", cwd: "/ws/app/a", status: "working" }))] });
    expect(cardsOf(live)).toEqual([]);
    expect(sessionsOf(live).map((s) => [s.key, s.run])).toEqual([["hc:t1", null]]);
    // The supervisor's own lost end still raises one.
    expect(cardsOf(facts({ tickets, runs: [forgot], events: [ended({ reason: "lost" })] }))).toMatchObject([{ kind: "died", what: { cause: "lost" }, session: { run: 1 } }]);
  });

  test("a run he forgot by hand after home restarted isn't offered in Tidy's Resume line either: he forgot it on purpose (S3-fix4 #11)", () => {
    const bootedAt = hoursAgo(1);
    const tickets = [ticket({ id: 1 })];
    // Lost to the restart, and forgotten since.
    const forgot = run({ id: 1, ticket_id: 1, started_at: hoursAgo(5), ended_at: minutesAgo(30), end_reason: "lost", terminal_id: "t1", harness_session_id: "S-1" });
    const ended = (data: Record<string, unknown>) => event({ kind: "run.ended", actor: "you", ticket_id: 1, run_id: 1, at: minutesAgo(30), data });
    const resumable = (f: Facts) => deck(f).tidy.filter((line) => line.kind === "resumable");
    expect(resumable(facts({ homeBootedAt: bootedAt, tickets, runs: [forgot], events: [ended({ reason: "lost", why: FORGOTTEN })] }))).toEqual([]);
    // Ended lost by the watcher instead: Tidy offers it, as before.
    expect(resumable(facts({ homeBootedAt: bootedAt, tickets, runs: [forgot], events: [ended({ reason: "lost" })] }))).toMatchObject([{ sessions: [{ run: 1, move: "resume" }] }]);
  });

  test("a run lost to a restart of home is no Died card: Tidy offers it (W16)", () => {
    const bootedAt = hoursAgo(1);
    const before = run({ id: 1, ticket_id: 1, started_at: hoursAgo(5), terminal_id: "t1", harness_session_id: "S-1" });
    const ended = run({ id: 2, ticket_id: 2, started_at: hoursAgo(5), ended_at: minutesAgo(50), end_reason: "lost" });
    const tickets = [ticket({ id: 1 }), ticket({ id: 2 })];
    expect(cardsOf(facts({ homeBootedAt: bootedAt, tickets, runs: [before, ended] }))).toEqual([]);
    // Since the restart, a lost terminal is a surprise again; and on another machine a restart of home took nothing.
    const after = run({ id: 3, ticket_id: 1, started_at: minutesAgo(30), terminal_id: "t3" });
    const elsewhere = run({ id: 4, ticket_id: 2, machine: "thinkpad", started_at: hoursAgo(5), terminal_id: "t4" });
    const sources = [{ backend: "hc" as const, machine: null, reach: "reachable" as const, why: null }, { backend: "hc" as const, machine: "thinkpad", reach: "reachable" as const, why: null }];
    expect(cardsOf(facts({ homeBootedAt: bootedAt, tickets, runs: [after, elsewhere], sources })).map((c) => c.session?.run)).toEqual([3, 4]);
  });

  test("a run already lost before home restarted is no loss of the restart's: a Died card, not Tidy's, leaving after a day as Died cards do", () => {
    const bootedAt = hoursAgo(1);
    const tickets = [ticket({ id: 1 })];
    const lost = run({ id: 1, ticket_id: 1, started_at: hoursAgo(8), ended_at: hoursAgo(7), end_reason: "lost", harness_session_id: "S-1" });
    const f = facts({ homeBootedAt: bootedAt, tickets, runs: [lost] });
    expect(cardsOf(f)).toMatchObject([{ kind: "died", at: hoursAgo(7), what: { cause: "lost" }, move: { kind: "resume" }, session: { run: 1 } }]);
    expect(deck(f).tidy.filter((line) => line.kind === "resumable")).toEqual([]);
    const older = { ...lost, started_at: hoursAgo(30), ended_at: hoursAgo(25) };
    expect(cardsOf(facts({ homeBootedAt: bootedAt, tickets, runs: [older] }))).toEqual([]);
  });

  test("hc reports the agent in error: its move is Open the chat", () => {
    const f = withAgents([agent(1, { id: "t1", status: "error", message: "API error", statusAt: minutesAgo(4) })]);
    expect(cardsOf(f)).toMatchObject([{ kind: "died", what: { cause: "error", message: "API error" }, move: { kind: "open-chat" }, at: minutesAgo(4) }]);
  });

  test("an agent's error leaves after a day, like every Died card; one with no time to go by stays", () => {
    const error = (statusAt: number | null) => cardsOf(withAgents([agent(1, { id: "t1", status: "error", message: "API error", statusAt })]));
    expect(error(hoursAgo(23))).toHaveLength(1);
    expect(error(hoursAgo(25))).toEqual([]);
    expect(error(null)).toHaveLength(1);
  });

  test("a run ended as migrated is v1's: neither Died nor Finished (S1 plan, notes from wave 1)", () => {
    const migrated = run({ id: 1, ticket_id: 1, ended_at: hoursAgo(1), end_reason: "migrated", terminal_backend: "tmux" });
    const f = facts({ tickets: [ticket({ id: 1 })], runs: [migrated], events: [runFinished({ run_id: 1, at: hoursAgo(2) })] });
    expect(cardsOf(f)).toEqual([]);
  });
});

describe("W5: Review", () => {
  test("the first line of the first review that says something, quoted, and the count; its move the chat or the review even with no agent on the ticket (ruling 4)", () => {
    const f = facts({
      tickets: [ticket({ id: 6 })],
      reviews: [
        review({ ticket_id: 6, author: "acme", state: "APPROVED", body: "", submitted_at: hoursAgo(4) }),
        review({ ticket_id: 6, author: "codex", body: "\n  The fit leaks next-day fills.\nMore detail.", submitted_at: hoursAgo(3) }),
        review({ ticket_id: 6, author: "acme", body: "Agree.", submitted_at: hoursAgo(2) }),
        review({ ticket_id: 6, author: "codex", body: "", submitted_at: hoursAgo(1) }),
      ],
    });
    expect(cardsOf(f)).toMatchObject([
      { kind: "review", at: hoursAgo(1), reviewer: "codex", firstLine: "The fit leaks next-day fills.", count: 4, move: { kind: "open-chat" }, session: null, pr: { number: 212 } },
    ]);
  });

  test("Open the chat when a run is live on the ticket", () => {
    const f = withAgents([agent(6, { id: "t6", status: "idle" })], { reviews: [review({ ticket_id: 6, body: "Nit." })] });
    expect(cardsOf(f)).toMatchObject([{ kind: "review", move: { kind: "open-chat" }, session: { key: "run:6" } }]);
  });
});

describe("W6: Finished", () => {
  const done = (over = {}) => agent(7, { id: "t7", status: "done", statusAt: minutesAgo(40), message: "Badge is on the cards.", ...over });

  test("a run hc reports done, which he hasn't looked at: Mark seen, naming its run", () => {
    expect(cardsOf(withAgents([done()]))).toMatchObject([
      { kind: "finished", at: minutesAgo(40), move: { kind: "seen", run: 7, latest: true }, lastLine: null, ticket: { slug: "acme-7" } },
    ]);
  });

  test("W6: Mark seen names the card's run, not the ticket's newer one, and its key names it to seen", () => {
    const newer = run({ id: 70, ticket_id: 7, started_at: minutesAgo(20), ended_at: minutesAgo(15), end_reason: "exited" });
    const f = withAgents([done()]);
    const [c] = cardsOf({ ...f, runs: [...f.runs, newer] });
    expect(c?.move).toEqual({ kind: "seen", run: 7, latest: false });
    expect(parseFinishedKey(c!.key)).toEqual({ run: 7, at: minutesAgo(40) });
  });

  test("quotes its last line only when it ends in a question mark", () => {
    expect(cardsOf(withAgents([done({ message: "Shall I open the PR? " })]))[0]).toMatchObject({ lastLine: "Shall I open the PR? " });
  });

  test("leaves when marked seen; a later finish brings a new card", () => {
    const seen = event({ kind: "run.seen", run_id: 7, at: minutesAgo(30), actor: "you" });
    expect(cardsOf(withAgents([done()], { events: [seen] }))).toEqual([]);
    expect(cardsOf(withAgents([done({ statusAt: minutesAgo(20) })], { events: [seen] }))).toMatchObject([{ kind: "finished", at: minutesAgo(20) }]);
  });

  test("leaves with a new turn, or when he looks in Herdr (hc then reports idle)", () => {
    const finished = runFinished({ run_id: 7, at: minutesAgo(40), seq: 1201 }, { turn: 3, message: "Done." });
    for (const status of ["working", "idle", "blocked"] as const) {
      const f = withAgents([agent(7, { id: "t7", status, statusAt: minutesAgo(1) })], { events: [finished] });
      expect([status, cardsOf(f).filter((c) => c.kind === "finished")]).toEqual([status, []]);
    }
  });

  test("a run whose terminal was lost is Died, not Finished", () => {
    const f = facts({ tickets: [ticket({ id: 7 })], runs: [run({ id: 7, ticket_id: 7, terminal_id: "t7" })], events: [runFinished({ run_id: 7, at: minutesAgo(10) })] });
    expect(cardsOf(f).map((c) => c.kind)).toEqual(["died"]);
  });

  test("leaves after a day regardless", () => {
    expect(cardsOf(withAgents([done({ statusAt: hoursAgo(25) })]))).toEqual([]);
  });

  // Run 7 on thinkpad, which is out of reach: no terminal to ask, so only what the ledger recorded says.
  const away = (over: Parameters<typeof run>[0] = { ticket_id: 7 }, events: ReturnType<typeof event>[] = []) =>
    facts({
      sources: [
        { backend: "hc", machine: null, reach: "reachable", why: null },
        { backend: "hc", machine: "thinkpad", reach: "out-of-reach", why: "Herdr reports it unreachable" },
      ],
      tickets: [ticket({ id: 7 })],
      runs: [run({ id: 7, machine: "thinkpad", terminal_id: "t7", ...over })],
      events,
    });
  const finished = runFinished({ run_id: 7, ticket_id: 7, at: minutesAgo(40) }, { turn: 4, message: "Open the PR now?" });

  test("the supervisor's run.finished counts while its machine is out of reach, with the last line it recorded", () => {
    expect(cardsOf(away({ ticket_id: 7 }, [finished]))).toMatchObject([
      { kind: "finished", at: minutesAgo(40), lastLine: "Open the PR now?", session: { run: 7, reach: "out-of-reach" } },
    ]);
  });

  test("W13: once seen to leave done, no exit and no machine out of reach brings the card back", () => {
    const left = event({ kind: "run.left_done", run_id: 7, ticket_id: 7, at: minutesAgo(30), data: { status: "idle" } });
    expect(cardsOf(away({ ticket_id: 7 }, [finished, left]))).toEqual([]);
    // An end leaves done too: exited or stopped, there is nothing left to look at in Herdr.
    for (const end_reason of ["exited", "stopped"] as const) {
      expect(cardsOf(away({ ticket_id: 7, ended_at: minutesAgo(5), end_reason }, [finished]))).toEqual([]);
    }
    // The fact happening again does bring a new one.
    const again = runFinished({ run_id: 7, ticket_id: 7, at: minutesAgo(10) }, { turn: 5, message: null });
    expect(cardsOf(away({ ticket_id: 7 }, [finished, left, again]))).toMatchObject([{ kind: "finished", at: minutesAgo(10) }]);
  });

  test("which runs a read sees leave done: a standing finish whose terminal now reports idle, working or blocked", () => {
    const finish = runFinished({ run_id: 7, ticket_id: 7, at: minutesAgo(40) }, { turn: 3, message: "Done." });
    const left = (status: Parameters<typeof claudeTerminal>[0]["status"], events = [finish]) =>
      finishesLeft(withAgents([agent(7, { id: "t7", status, statusAt: minutesAgo(1) })], { events })).map((l) => [l.run.id, l.status]);
    expect(left("idle")).toEqual([[7, "idle"]]);
    expect(left("working")).toEqual([[7, "working"]]);
    expect(left("blocked")).toEqual([[7, "blocked"]]);
    expect([left("done"), left("unknown")]).toEqual([[], []]);
    expect(left("idle", [finish, event({ kind: "run.left_done", run_id: 7, at: minutesAgo(20), data: { status: "idle" } })])).toEqual([]);
    expect(left("idle", [finish, event({ kind: "run.seen", run_id: 7, at: minutesAgo(20), actor: "you" })])).toEqual([]);
    expect(left("idle", [])).toEqual([]);
  });

  test("a session started by hand is no run, so done is never Finished: it is anchored", () => {
    const f = facts({ terminals: [listed(claudeTerminal({ id: "t5", status: "done", statusAt: minutesAgo(5) }))] });
    const d = deck(f);
    expect(d.counts).toEqual({ waiting: 0, sailing: 0, anchored: 1 });
  });
});

describe("W7, W8: order and the four shown", () => {
  test("Blocked and Died longest-waiting first, Review and Finished newest first, and at most four shown", () => {
    const f = withAgents(
      [
        agent(1, { id: "t1", status: "blocked", statusAt: minutesAgo(3) }),
        agent(2, { id: "t2", status: "blocked", statusAt: minutesAgo(20) }),
        agent(3, { id: "t3", status: "error", statusAt: minutesAgo(1) }),
        agent(4, { id: "t4", status: "error", statusAt: minutesAgo(9) }),
        agent(5, { id: "t5", status: "done", statusAt: minutesAgo(50) }),
        agent(6, { id: "t6", status: "done", statusAt: minutesAgo(5) }),
      ],
      {
        reviews: [review({ ticket_id: 8, submitted_at: hoursAgo(5) }), review({ ticket_id: 9, submitted_at: hoursAgo(1), pr: { project: "app", number: 9, url: "u9", title: "" } })],
      },
    );
    const d = deck(f);
    const keys = (cs: Card[]) => cs.map((c) => `${c.kind} ${c.ticket?.slug ?? c.key}`);
    expect(keys(d.shown)).toEqual(["blocked acme-2", "blocked acme-1", "died acme-4", "died acme-3"]);
    expect(d.more.map((c) => c.kind)).toEqual(["review", "review", "finished", "finished"]);
    expect(d.more.map((c) => c.at)).toEqual([hoursAgo(1), hoursAgo(5), minutesAgo(5), minutesAgo(50)]);
    // ui-spec 2.1, W14: Waiting counts the cards behind "more" too.
    expect(d.counts.waiting).toBe(8);
  });

  test("W15: all clear exactly when there are no cards; Tidy never counts (W16)", () => {
    const d = deck(facts({ workspaces: [workspace({ dir: "/ws/app/old", branch: "old", readiness: ready("/ws/app/old", "old") })] }));
    expect([d.shown, d.more, d.counts.waiting]).toEqual([[], [], 0]);
    expect(d.tidy.map((t) => t.kind)).toEqual(["merged"]);
  });
});

describe("ui-spec 2.1: the Glance counts", () => {
  test("Sailing is hc working (quiet included), Anchored is hc idle, and no report is in neither", () => {
    const f = facts({
      terminals: [
        listed(claudeTerminal({ id: "t1", status: "working", cwd: "/a" })),
        listed(claudeTerminal({ id: "t2", status: "working", cwd: "/b" })),
        listed(claudeTerminal({ id: "t3", status: "idle" })),
        listed(claudeTerminal({ id: "t4", status: "unknown" })),
        listed(claudeTerminal({ id: "t5", status: "blocked" })),
      ],
      chats: [chat({ sessionId: "quiet", folder: "/b", lastActivityAt: minutesAgo(12) })],
    });
    const d = deck(f);
    expect(d.counts).toEqual({ waiting: 1, sailing: 2, anchored: 1 });
    expect(d.sea.at(-1)!.boats.map((b) => [b.session.terminal, b.word])).toEqual([
      ["t1", "sailing"],
      ["t2", "quiet"],
      ["t3", "anchored"],
      ["t4", "no-report"],
      ["t5", "blocked"],
    ]);
  });
});

describe("9.3: a session that reports nothing", () => {
  test("a hand-started codex hc names no status for sails the loose route with no report: never blocked, counted in neither", () => {
    const f = facts({ terminals: [listed(terminal({ id: "t5", cwd: "/home/me/p", foreground: { name: "codex", argv: ["codex"] } }))] });
    const d = deck(f);
    expect([d.shown, d.counts]).toEqual([[], { waiting: 0, sailing: 0, anchored: 0 }]);
    expect(d.sea.at(-1)!.boats.map((b) => [b.letter, b.word])).toEqual([["X", "no-report"]]);
  });
});

describe("W16: Tidy", () => {
  test("a merged workspace has one source, the poller's workspace.ready, which names it (ruling 8)", () => {
    const done = ready("/ws/app/done-one", "done-one");
    const f = facts({
      workspaces: [workspace({ dir: "/ws/app/done-one", branch: "done-one", readiness: done }), workspace({ dir: "/ws/app/elsewhere", branch: "elsewhere" })],
    });
    expect(deck(f).tidy).toEqual([{ kind: "merged", event: done.id, at: done.at, workspace: "uid-/ws/app/done-one", project: "app", branch: "done-one" }]);
    // A workspace devhq still has, with no workspace.ready standing, is no line: nothing reads git for the Deck.
    expect(deck({ ...f, workspaces: f.workspaces.map((w) => ({ ...w, readiness: null })) }).tidy).toEqual([]);
  });

  test("acme-220: every line Tidy has, in W16's order: merged, folder gone, agents' tickets, sessions a restart took; doctor's setup checks are Settings › Doctor's, never Tidy's", () => {
    const merged = ready("/ws/app/merged", "merged");
    const f = facts({
      homeBootedAt: hoursAgo(1),
      tickets: [ticket({ id: 1, title: "Planner" }), ticket({ id: 2, status: "inbox", filed_by: "agent:9", filed_reason: "It failed twice." })],
      runs: [run({ id: 1, ticket_id: 1, started_at: hoursAgo(6), ended_at: minutesAgo(55), end_reason: "lost", harness_session_id: "S-1" })],
      workspaces: [
        workspace({ dir: "/ws/app/merged", branch: "merged", readiness: merged }),
        workspace({ dir: "/ws/app/gone", branch: "gone", present: false }),
      ],
    });
    expect(deck(f).tidy).toEqual([
      { kind: "merged", event: merged.id, at: merged.at, workspace: "uid-/ws/app/merged", project: "app", branch: "merged" },
      expect.objectContaining({ kind: "missing-folder", branch: "gone" }),
      { kind: "filed", tickets: [{ slug: "acme-2", title: expect.any(String), run: 9, reason: "It failed twice." }] },
      { kind: "resumable", machine: "devbox", sessions: [expect.objectContaining({ run: 1, move: "resume" })] },
    ]);
    expect(deck(f).counts.waiting).toBe(0);
  });

  test("a merged line shows while its newest event, by id, is its workspace.ready: until the workspace is removed, an agent is in it, a pull request opens on it, it has commits since, it is made again, its folder goes, or a week passes", () => {
    const at = { dir: "/ws/app/done", branch: "done" };
    const first = ready(at.dir, at.branch, { at: hoursAgo(30) });
    const ws = workspace({ ...at, readiness: first });
    const lines = (over: Partial<Parameters<typeof facts>[0]>) => deck(facts({ workspaces: [ws], ...over })).tidy.filter((t) => t.kind === "merged");
    const newest = (readiness: ReturnType<typeof ready>, over: Partial<typeof ws> = {}) => lines({ workspaces: [{ ...ws, readiness, ...over }] });
    expect(lines({})).toEqual([{ kind: "merged", event: first.id, at: first.at, workspace: ws.uid, project: "app", branch: "done" }]);
    // Removed: facts hold live workspaces only.
    expect(lines({ workspaces: [] })).toEqual([]);
    // An agent in it: hidden, as a press would be refused; back once the run ends.
    expect(lines({ runs: [run({ id: 1, ticket_id: 1, workspace_uid: ws.uid, terminal_id: "t1" })] })).toEqual([]);
    expect(lines({ runs: [run({ id: 1, ticket_id: 1, workspace_uid: ws.uid, ended_at: hoursAgo(1), end_reason: "exited" })] })).toHaveLength(1);
    // A pull request opened on it since: not merged any more, until the poller says so again.
    expect(newest(event({ kind: "pr.opened", workspace_uid: ws.uid, at: hoursAgo(20) }))).toEqual([]);
    const again = ready(at.dir, at.branch, { at: hoursAgo(10) });
    expect(newest(again)).toEqual([expect.objectContaining({ event: again.id, at: again.at })]);
    // One first seen after the line though opened long before the week (Gemini item 1): the newest by id, whatever its time.
    expect(newest(event({ kind: "pr.opened", workspace_uid: ws.uid, at: hoursAgo(24 * 30) }))).toEqual([]);
    // Commits in it since, or a pull request reopened on it: the poller's workspace.unready, until it says ready again.
    expect(newest(event({ kind: "workspace.unready", workspace_uid: ws.uid, at: hoursAgo(20) }))).toEqual([]);
    // Made again in its folder since (it keeps its uid): another workspace, not merged. What was written after decides, never
    // the clocks: a workspace_created after it ends the line whatever its time, and one before it doesn't.
    expect(newest(first, { made: first.id + 1, created_at: new Date(hoursAgo(100)).toISOString() })).toEqual([]);
    expect(newest(first, { made: first.id - 1, created_at: new Date(hoursAgo(-1)).toISOString() })).toHaveLength(1);
    // Its folder gone: Tidy's missing-folder line is its line (Gemini item 4); on another machine, unknown, so none.
    expect(newest(first, { present: false })).toEqual([]);
    expect(newest(first, { present: null })).toEqual([]);
    // Older than the week the facts read back: gone with it.
    expect(newest(ready(at.dir, at.branch, { at: hoursAgo(24 * 8) }))).toEqual([]);
  });

  test("sessions home's restart took: one line, the latest lost run on each open ticket that nothing took over, Resume or Start", () => {
    const bootedAt = hoursAgo(1);
    const tickets = [ticket({ id: 1, title: "Planner" }), ticket({ id: 2, title: "Importer" }), ticket({ id: 3, status: "done" }), ticket({ id: 4 }), ticket({ id: 5 })];
    const runs = [
      // Live in the ledger, its terminal gone (no watcher ended it), its conversation known: Resume.
      run({ id: 1, ticket_id: 1, started_at: hoursAgo(6), terminal_id: "t1", harness_session_id: "S-1" }),
      // Ended lost by the watcher, an older run of the same ticket before it: only the latest, and with no session id it starts afresh.
      run({ id: 2, ticket_id: 2, harness: "pi", started_at: hoursAgo(8), ended_at: hoursAgo(7), end_reason: "lost" }),
      run({ id: 3, ticket_id: 2, harness: "pi", started_at: hoursAgo(5), ended_at: minutesAgo(55), end_reason: "lost" }),
      // On a done ticket: nothing to bring back.
      run({ id: 4, ticket_id: 3, started_at: hoursAgo(5), ended_at: minutesAgo(55), end_reason: "lost" }),
      // Already taken over by a run since; a refused start (failed, no terminal) doesn't count.
      run({ id: 5, ticket_id: 4, started_at: hoursAgo(5), ended_at: minutesAgo(55), end_reason: "lost" }),
      run({ id: 6, ticket_id: 4, started_at: minutesAgo(20), terminal_id: "t6" }),
      run({ id: 7, ticket_id: 5, started_at: hoursAgo(5), ended_at: minutesAgo(55), end_reason: "lost", harness_session_id: "S-7", trust: "auto" }),
      run({ id: 8, ticket_id: 5, started_at: minutesAgo(20), ended_at: minutesAgo(20), end_reason: "failed" }),
    ];
    const f = facts({ homeBootedAt: bootedAt, tickets, runs, terminals: [listed(claudeTerminal({ id: "t6", labels: {} }))] });
    expect(deck(f).tidy).toEqual([
      {
        kind: "resumable",
        machine: "devbox",
        sessions: [
          // W27: what each move will start: Resume, the run as it was; Start it again, a page's start (claude on home, asking).
          { run: 1, harness: "claude", move: "resume", launch: { harness: "claude", machine: "devbox", trust: "ask" }, ticket: expect.objectContaining({ slug: "acme-1", title: "Planner" }) },
          { run: 3, harness: "pi", move: "start", launch: { harness: "claude", machine: "devbox", trust: "ask" }, ticket: expect.objectContaining({ slug: "acme-2" }) },
          { run: 7, harness: "claude", move: "resume", launch: { harness: "claude", machine: "devbox", trust: "auto" }, ticket: expect.objectContaining({ slug: "acme-5" }) },
        ],
      },
    ]);
    // Tidy never counts as waiting (W16).
    expect(deck(f).counts.waiting).toBe(0);
    // Not knowing when home started, a lost terminal is Died, as before.
    expect(deck({ ...f, homeBootedAt: null }).tidy).toEqual([]);
  });

  test("a workspace whose folder is gone: one line, its move recording it removed, none for its merge; one elsewhere is unknown, not gone", () => {
    const f = facts({
      workspaces: [
        // Merged before its folder went: the missing-folder line alone.
        workspace({ dir: "/ws/app/gone", branch: "gone", present: false, readiness: ready("/ws/app/gone", "gone") }),
        workspace({ dir: "/ws/app/far", branch: "far", machine: "thinkpad", present: null }),
        workspace({ dir: "/ws/app/here", branch: "here" }),
      ],
    });
    expect(deck(f).tidy).toEqual([
      { kind: "missing-folder", uid: "uid-/ws/app/gone", project: "app", branch: "gone", dir: "/ws/app/gone", command: "devhq workspace cleanup gone --project app" },
    ]);
    expect(deck(f).counts.waiting).toBe(0);
  });
});

describe("the sea", () => {
  const tickets = [
    ticket({ id: 1, project: "hearth", status: "inbox", updated_at: hoursAgo(5) }),
    ticket({ id: 2, project: "hearth", status: "refined" }),
    ticket({ id: 3, project: "hearth", status: "in_progress" }),
    ticket({ id: 4, project: "hearth", status: "blocked", blocked_reason: "sandbox credentials" }),
    ticket({ id: 5, project: "hearth", status: "done" }),
    ticket({ id: 6, project: "hearth", status: "done" }),
    ticket({ id: 7, project: "hearth", status: "archived" }),
    ticket({ id: 8, project: "shipped", status: "done", updated_at: hoursAgo(1) }),
    ticket({ id: 9, project: "payroll-api", status: "in_review", updated_at: hoursAgo(30) }),
  ];

  test("V4: a route per project with an open ticket or a live session, keyed by its name", () => {
    const d = deck(facts({ tickets }));
    expect(d.sea.map((r) => [r.kind, r.key, r.name])).toEqual([
      ["project", "project:hearth", "hearth"],
      ["project", "project:payroll-api", "payroll-api"],
    ]);
  });

  test("V4: routes are ordered by most recent activity, sessions and events included", () => {
    const f = facts({
      tickets,
      events: [event({ kind: "run.started", ticket_id: 9, at: minutesAgo(1) })],
    });
    expect(deck(f).sea.map((r) => r.name)).toEqual(["payroll-api", "hearth"]);
  });

  test("V5, V6: five stops at their places; a blocked ticket is a rock; a stop with no boat shows its tickets", () => {
    const [route] = deck(facts({ tickets })).sea;
    expect(route.stops.map((s) => [s.stop, s.label, s.at, s.tickets])).toEqual([
      ["todo", "To do", 4, ["acme-1"]],
      ["ready", "Ready", 27, ["acme-2"]],
      ["in_progress", "In progress", 50, ["acme-3"]],
      ["in_review", "In review", 73, []],
      ["done", "Done", 96, ["acme-5", "acme-6"]],
    ]);
    expect(route.rock).toEqual({ at: ROCK_AT, tickets: ["acme-4"], boats: [], buoys: [] });
  });

  test("V6: a boat sits at its ticket's status, and boats at one stop sit side by side", () => {
    const f = facts({
      tickets: [ticket({ id: 3 }), ticket({ id: 10 })],
      runs: [run({ id: 3, ticket_id: 3, terminal_id: "t3" }), run({ id: 10, ticket_id: 10, terminal_id: "ta" })],
      terminals: [listed(claudeTerminal({ id: "t3", status: "working" })), listed(terminal({ id: "ta", status: "idle" }))],
    });
    const [route] = deck(f).sea;
    const inProgress = route.stops.find((s) => s.stop === "in_progress")!;
    expect(inProgress.tickets).toEqual([]);
    expect(inProgress.boats.map((b) => [b.ticket, b.letter, b.word])).toEqual([
      ["acme-10", "C", "anchored"],
      ["acme-3", "C", "sailing"],
    ]);
  });

  test("W26: a boat carries its ticket's title for its card; a boat on no ticket has none", () => {
    const f = facts({
      tickets: [ticket({ id: 3, title: "Aging report importer" })],
      runs: [run({ id: 3, ticket_id: 3, terminal_id: "t3" })],
      terminals: [listed(claudeTerminal({ id: "t3", status: "working" })), listed(claudeTerminal({ id: "t9", status: "idle", cwd: "/home/me/notes" }))],
    });
    const d = deck(f);
    expect(d.sea[0].stops.find((s) => s.stop === "in_progress")!.boats.map((b) => [b.ticket, b.title])).toEqual([["acme-3", "Aging report importer"]]);
    expect(d.sea.at(-1)!.boats.map((b) => [b.ticket, b.title])).toEqual([[null, null]]);
  });

  test("W26: a boat on no ticket carries its session's own name; on a ticket, the ticket's title outranks it", () => {
    const f = facts({
      tickets: [ticket({ id: 3, title: "Aging report importer" })],
      runs: [run({ id: 3, ticket_id: 3, terminal_id: "t3" })],
      terminals: [
        listed(claudeTerminal({ id: "t3", status: "working", name: "devbox-claude-acme-3", title: "✳ Something else" })),
        listed(claudeTerminal({ id: "t4", status: "idle", cwd: "/home/me/a", name: "UX triage bottleneck" })),
        listed(claudeTerminal({ id: "t5", status: "idle", cwd: "/home/me/b", labels: { where: "agents / planner" } })),
        listed(claudeTerminal({ id: "t6", status: "idle", cwd: "/home/me/c", title: "● Fix boat captions" })),
        listed(claudeTerminal({ id: "t7", status: "idle", cwd: "/home/me/d", title: "claude", labels: { where: "work / tab 1" } })),
      ],
    });
    const d = deck(f);
    expect(d.sea[0].stops.find((s) => s.stop === "in_progress")!.boats.map((b) => b.title)).toEqual(["Aging report importer"]);
    expect(d.sea.at(-1)!.boats.map((b) => [b.session.key, b.title])).toEqual([
      ["hc:t4", "UX triage bottleneck"],
      ["hc:t5", "planner"],
      ["hc:t6", "Fix boat captions"],
      ["hc:t7", null],
    ]);
  });

  test("4.2: a ticket with no agent and something waiting is a buoy with the count", () => {
    const f = facts({
      tickets: [ticket({ id: 9, status: "in_review" })],
      reviews: [review({ ticket_id: 9 }), review({ ticket_id: 9 }), review({ ticket_id: 9 })],
    });
    const stop = deck(f).sea[0].stops.find((s) => s.stop === "in_review")!;
    expect(stop).toMatchObject({ tickets: [], boats: [], buoys: [{ ticket: "acme-9", count: 3 }] });
  });

  test("V2: sessions on no ticket sail the last route, dotted, with no stops", () => {
    const f = facts({
      tickets: [ticket({ id: 3 })],
      terminals: [listed(claudeTerminal({ id: "t5", cwd: "/home/me/work-trees/ACME1297", status: "working" })), listed(terminal({ id: "t6", app: "antigravity", cwd: "/home/me/projects/docs-site", status: "idle" }))],
    });
    const sea = deck(f).sea;
    expect(sea.at(-1)).toMatchObject({ kind: "loose", name: LOOSE_ROUTE, stops: [], rock: null });
    expect(sea.at(-1)!.boats.map((b) => [b.letter, b.session.folder, b.word])).toEqual([
      ["C", "/home/me/work-trees/ACME1297", "sailing"],
      ["A", "/home/me/projects/docs-site", "anchored"],
    ]);
  });

  test("sessions on no ticket in a project's checkout sail on that project's route instead of Not on a ticket", () => {
    const f = facts({
      tickets: [ticket({ id: 3, project: "plan", status: "in_progress", updated_at: hoursAgo(4) })],
      projects: [
        { name: "plan", repo: "/home/me/projects/plan" },
        { name: "quant", repo: "/home/me/projects/quant" },
      ],
      terminals: [
        listed(claudeTerminal({ id: "t1", cwd: "/home/me/projects/plan/sub", status: "working", statusAt: minutesAgo(5) })),
        listed(terminal({ id: "t2", app: "antigravity", cwd: "/home/me/projects/quant", status: "working", statusAt: minutesAgo(1) })),
        listed(claudeTerminal({ id: "t3", cwd: "/home/me/projects/old", status: "idle", statusAt: minutesAgo(2) })),
        listed(claudeTerminal({ id: "t4", cwd: "/home/me/elsewhere", status: "idle", statusAt: minutesAgo(3) })),
      ],
    });
    const sea = deck(f).sea;
    // quant (most recent chat, no tickets) sits first with no ticket stops; plan has both stops and its boat on no ticket; folders in no project stay on loose.
    expect(sea.map((r) => [r.kind, r.name, r.stops.length, r.boats.map((b) => b.session.key)])).toEqual([
      ["project", "quant", 0, ["hc:t2"]],
      ["project", "plan", 5, ["hc:t1"]],
      ["loose", LOOSE_ROUTE, 0, ["hc:t3", "hc:t4"]],
    ]);
  });

  test("ui-spec 1.4: a boat on a machine out of reach keeps its place, greyed, counted nowhere, and not lost", () => {
    const f = facts({
      sources: [
        { backend: "hc", machine: null, reach: "reachable", why: null },
        { backend: "hc", machine: "thinkpad", reach: "out-of-reach", why: "Herdr reports it unreachable" },
      ],
      tickets: [ticket({ id: 3 })],
      runs: [run({ id: 3, ticket_id: 3, machine: "thinkpad", terminal_id: "t3" })],
    });
    const d = deck(f);
    expect([d.shown, d.counts]).toEqual([[], { waiting: 0, sailing: 0, anchored: 0 }]);
    const boat = d.sea[0].stops.find((s) => s.stop === "in_progress")!.boats[0];
    expect(boat).toMatchObject({ word: "no-report", session: { machine: "thinkpad", reach: "out-of-reach", chat: { kind: "none" } } });
    expect(d.machines).toEqual([
      { name: "devbox", reach: "reachable", why: null },
      { name: "thinkpad", reach: "out-of-reach", why: "Herdr reports it unreachable" },
    ]);
  });

  test("route counts, doneToday (since local midnight), ordered activeTickets, and boat turn count", () => {
    const f = facts({
      tickets: [
        ticket({ id: 1, status: "inbox", updated_at: hoursAgo(2) }),
        ticket({ id: 2, status: "refined", updated_at: hoursAgo(2) }),
        ticket({ id: 3, status: "in_progress", title: "Ship Option A", updated_at: minutesAgo(10) }),
        ticket({ id: 4, status: "in_review", title: "PR review item", updated_at: minutesAgo(5) }),
        ticket({ id: 5, status: "blocked", title: "Blocked item", updated_at: minutesAgo(40) }),
        ticket({ id: 6, status: "done", title: "Done today", updated_at: minutesAgo(20) }),
        ticket({ id: 7, status: "done", title: "Done two days ago", updated_at: hoursAgo(48) }),
      ],
      runs: [run({ id: 1, ticket_id: 3, terminal_id: "t3" })],
      terminals: [listed(claudeTerminal({ id: "t3", status: "working", turn: 5 }))],
      reviews: [review({ ticket_id: 4, body: "Looks good" })],
    });
    const [route] = deck(f).sea;
    expect(route.counts).toEqual({
      todo: 1,
      ready: 1,
      in_progress: 1,
      in_review: 1,
      blocked: 1,
      done: 2,
      doneToday: 1,
    });
    expect(route.shippedToday).toEqual([{ slug: "acme-6", title: "Done today", updatedAt: minutesAgo(20) }]);
    // Ordered blocked -> in_progress -> in_review, with buoy waiting count on acme-4.
    expect(route.activeTickets.map((t) => [t.slug, t.status, t.waiting])).toEqual([
      ["acme-5", "blocked", 0],
      ["acme-3", "in_progress", 0],
      ["acme-4", "in_review", 1],
    ]);
    expect(route.stops.find((s) => s.stop === "in_progress")!.boats[0].turn).toBe(5);
  });
});

describe("ui-spec 1.4: what couldn't answer", () => {
  test("the Deck says which sources couldn't answer, so no page shows their absence as nothing", () => {
    const unanswered = [{ source: "machines" as const, why: "couldn't ask hc which machines are connected: timed out" }];
    expect(deck(facts({ unanswered })).unanswered).toEqual(unanswered);
    expect(deck(facts()).unanswered).toEqual([]);
  });
});

describe("W9: a card names exactly the session it is about", () => {
  test("a ticket's run by its ticket; a session started by hand by its terminal, though it is in the ticket's workspace", () => {
    const a = agent(1, { id: "t1", status: "idle" });
    const hand = listed(claudeTerminal({ id: "t2", machine: "thinkpad", cwd: "/ws/app/1/src", status: "blocked", message: "approve Bash: ls", blockedKind: "permission" }));
    const f = withAgents([a], {
      terminals: [a.terminal, hand],
      workspaces: [workspace({ dir: "/ws/app/1", ticket_id: 1, machine: "thinkpad" })],
      sources: [
        { backend: "hc", machine: null, reach: "reachable", why: null },
        { backend: "hc", machine: "thinkpad", reach: "reachable", why: null },
      ],
    });
    const [card] = cardsOf(f);
    expect(card).toMatchObject({ kind: "blocked", ticket: { slug: "acme-1" }, session: { key: "hc:thinkpad/t2", target: "thinkpad/t2" } });
    const boats = deck(f).sea.flatMap((r) => r.stops.flatMap((s) => s.boats));
    expect(boats.map((b) => [b.session.key, b.session.target])).toEqual([
      ["hc:thinkpad/t2", "thinkpad/t2"],
      ["run:1", "acme-1"],
    ]);
  });
});

describe("cards and boats carry the chat's destination (W9, W21, W26)", () => {
  test("a Blocked card names where its chat is", () => {
    const f = withAgents([agent(1, { id: "t1", status: "blocked", message: "approve Bash: ls", blockedKind: "permission", labels: { [RUN_LABEL]: "launch-1", where: "Projects / payroll-api" } })], {
      chats: [chat({ sessionId: "s1", folder: "/ws/app/1", chatUrl: "https://claude.ai/code/session_1", title: "devbox-claude-acme-1" })],
    });
    expect(cardsOf(f)[0].session?.chat).toEqual({ kind: "remote", url: "https://claude.ai/code/session_1", line: "Remote Control · devbox-claude-acme-1" });
    const noLink = withAgents([agent(1, { id: "t1", status: "blocked", message: "x", labels: { [RUN_LABEL]: "launch-1", where: "Projects / payroll-api" } })]);
    expect(cardsOf(noLink)[0].session?.chat).toMatchObject({ kind: "herdr", line: "Herdr · devbox › Projects › payroll-api", attach: ["hc", "attach", "t1"] });
  });
});

describe("the Glance's fuel (2.1, F9)", () => {
  const DAY = 86_400_000;
  const read = (fivePct: number, weekPct: number, at = minutesAgo(1)) => ({
    fiveHour: { usedPct: fivePct, resetsAt: NOW + 60 * 60_000 },
    week: { usedPct: weekPct, resetsAt: NOW + 3 * DAY },
    at,
  });
  const glanceOf = (f: Facts) => deck(f).fuel.map((g) => [g.harness, g.known, g.fiveHour?.usedPct ?? null]);

  test("Codex's fresh 21% shows beside Claude's 95% with no Codex session open, in the table's order", () => {
    const f = withAgents([agent(1)], { fuel: [{ harness: "codex", reading: read(21, 40) }, { harness: "claude", reading: read(95, 60) }] });
    expect(sessionsOf(f).map((s) => s.harness)).toEqual(["claude"]);
    expect(glanceOf(f)).toEqual([
      ["claude", true, 95],
      ["codex", true, 21],
    ]);
    // With nothing running at all, a fresh reading still shows: it says which harness has room for the next start.
    expect(glanceOf(facts({ fuel: [{ harness: "codex", reading: read(21, 40) }] }))).toEqual([["codex", true, 21]]);
  });

  test("an unused harness whose store couldn't answer, or answered too long ago, doesn't clutter the Glance", () => {
    const unread = withAgents([agent(1)], { fuel: [{ harness: "claude", reading: read(95, 60) }, { harness: "codex", reading: null }] });
    expect(glanceOf(unread)).toEqual([["claude", true, 95]]);
    const stale = withAgents([agent(1)], { fuel: [{ harness: "claude", reading: read(95, 60) }, { harness: "codex", reading: read(21, 40, NOW - 3 * DAY) }] });
    expect(glanceOf(stale)).toEqual([["claude", true, 95]]);
    expect(deck(facts({ fuel: [{ harness: "codex", reading: null }] })).fuel).toEqual([]);
  });

  test("acme-221: a live session's harness whose store couldn't answer, or answered too long ago, is off the rail too: Fleet's Fuel shows it unknown", () => {
    const claude = agent(1);
    const f = withAgents([claude], {
      fuel: [{ harness: "claude", reading: null }, { harness: "codex", reading: null }],
      terminals: [claude.terminal, listed(terminal({ id: "t8", cwd: "/p", foreground: { name: "pi", argv: ["pi"] } }))],
    });
    expect(sessionsOf(f).map((s) => s.harness).sort()).toEqual(["claude", "pi"]);
    expect(glanceOf(f)).toEqual([]);
    expect(glanceOf({ ...f, fuel: [{ harness: "claude", reading: read(95, 60, NOW - 3 * DAY) }] })).toEqual([]);
  });
});

test("NOW is the fixtures' clock", () => {
  expect(new Date(NOW).getHours()).toBe(14);
});
