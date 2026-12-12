import { describe, expect, test } from "bun:test";
import { eventSentence, LINES_PER_GROUP, logbook, partsText, rangeStart } from "../src/core/logbook";
import {
  event,
  facts,
  hoursAgo,
  minutesAgo,
  NOW,
  run,
  runBlocked,
  runEnded,
  runFinished,
  runUnblocked,
  serviceDied,
  ticket,
  workspace,
} from "./deck-fixtures";

const at = (day: number, h: number, m = 0) => new Date(2026, 10, day, h, m).getTime();

describe("the logbook's ranges (ui-spec 2.1)", () => {
  test("Today from midnight, Since yesterday from yesterday's midnight, This week from midnight six days ago", () => {
    expect(rangeStart("today", NOW)).toBe(at(24, 0));
    expect(rangeStart("since-yesterday", NOW)).toBe(at(23, 0));
    expect(rangeStart("this-week", NOW)).toBe(at(18, 0));
  });

  test("an entry is in a range only from its start", () => {
    const f = facts({
      tickets: [ticket({ id: 1, title: "Weekly planner" })],
      runs: [run({ id: 1, ticket_id: 1 })],
      events: [
        runFinished({ run_id: 1, ticket_id: 1, at: at(24, 9) }),
        runFinished({ run_id: 1, ticket_id: 1, at: at(23, 22, 40) }),
        runFinished({ run_id: 1, ticket_id: 1, at: at(20, 10) }),
      ],
    });
    const count = (r: Parameters<typeof logbook>[1]) => logbook(f, r).groups.flatMap((g) => [...g.shown, ...g.folded]).length;
    expect([count("today"), count("since-yesterday"), count("this-week")]).toEqual([1, 2, 3]);
  });
});

describe("entries: one sentence about a ticket", () => {
  const planner = ticket({ id: 1, title: "Weekly planner" });
  const base = {
    tickets: [planner],
    runs: [run({ id: 1, ticket_id: 1, machine: "thinkpad" }), run({ id: 2, ticket_id: 1, harness: "codex", end_reason: "lost", ended_at: hoursAgo(1) })],
    workspaces: [workspace({ dir: "/ws/app/sub", uid: "w1", branch: "subscription-checkout", ticket_id: 1 })],
  };
  const textOf = (e: ReturnType<typeof event>) => {
    const [g] = logbook(facts({ ...base, events: [e] })).groups;
    return g ? partsText(g.shown[0].parts) : null;
  };

  test("started, stopped for him, finished, lost, a service died, and pull requests and reviews", () => {
    expect(textOf(event({ kind: "run.started", actor: "you", run_id: 1, ticket_id: 1 }))).toBe("You started claude on Weekly planner, on thinkpad.");
    // P9: a session he started by hand, put on a ticket (Track it).
    expect(textOf(event({ kind: "run.started", actor: "you", run_id: 1, ticket_id: 1, data: { adopted: true } }))).toBe("You put claude on Weekly planner, on thinkpad.");
    // T9: each time he took the keyboard, never what he typed; a session on no run names its harness from the event.
    expect(textOf(event({ kind: "run.typed", actor: "you", run_id: 1, ticket_id: 1, data: { terminal: "t1", harness: "claude" } }))).toBe("You typed into claude on Weekly planner.");
    expect(textOf(event({ kind: "run.typed", actor: "you", run_id: null, ticket_id: 1, data: { terminal: "t9", harness: "codex" } }))).toBe("You typed into codex on Weekly planner.");
    expect(textOf(event({ kind: "run.started", actor: "you", run_id: 1, ticket_id: 1, data: { resumed: 7 } }))).toBe("You resumed claude on Weekly planner, on thinkpad.");
    expect(textOf(runBlocked({ run_id: 1, ticket_id: 1, seq: 1201 }, { blockedKind: "permission", message: "approve Bash: ls" }))).toBe(
      "claude stopped for you on Weekly planner.",
    );
    expect(textOf(runFinished({ run_id: 1, ticket_id: 1 }, { turn: 3, message: "Done." }))).toBe("claude finished Weekly planner.");
    expect(textOf(runEnded({ run_id: 2, ticket_id: 1 }, { reason: "lost", exitCode: null, exitReason: null, exitSignal: null }))).toBe(
      "codex's terminal on Weekly planner was lost.",
    );
    expect(textOf(serviceDied({ run_id: 1, ticket_id: 1 }, { service: "worker", dir: "/ws/app/sub", pid: 4242, port: 30412 }))).toBe(
      "The worker service died in subscription-checkout.",
    );
    expect(textOf(serviceDied({ run_id: 1, ticket_id: 1 }, { service: "worker", dir: "/gone", pid: null, port: null }))).toBe(
      "The worker service died on Weekly planner.",
    );
    expect(textOf(event({ kind: "pr.opened", ticket_id: 1, data: { number: 88, url: "https://github.com/a/b/pull/88" } }))).toBe("PR 88 opened for Weekly planner.");
    expect(textOf(event({ kind: "pr.merged", ticket_id: 1, data: { number: 55 } }))).toBe("PR 55 merged: Weekly planner.");
    expect(textOf(event({ kind: "review.arrived", ticket_id: 1, data: { number: 212, reviewer: "codex" } }))).toBe("codex reviewed PR 212 for Weekly planner.");
  });

  test("9.3: a blocked agent 'stopped for you', marked as the attention phrase; no state words", () => {
    const [g] = logbook(facts({ ...base, events: [runBlocked({ run_id: 1, ticket_id: 1 }, { blockedKind: "question", message: "answer: A? (A · B)" })] })).groups;
    expect(g.shown[0].parts).toEqual([{ text: "claude " }, { attention: "stopped for you" }, { text: " on " }, { ticket: { slug: "acme-1", title: "Weekly planner" } }, { text: "." }]);
  });

  test("an event with a NULL actor (as v1 wrote them) is told without a who", () => {
    expect(textOf(event({ kind: "run.started", actor: null, run_id: 1, ticket_id: 1 }))).toBe("claude was started on Weekly planner, on thinkpad.");
  });

  test("events about no ticket, and kinds it doesn't tell, are left out", () => {
    for (const e of [
      event({ kind: "workspace_created", actor: null, project: "app", data: "{}" }),
      event({ kind: "project_added", actor: null }),
      event({ kind: "run.seen", actor: "you", run_id: 1, ticket_id: 1 }),
      runUnblocked({ run_id: 1, ticket_id: 1 }, { status: "working" }),
      event({ kind: "ticket.voyage", actor: "you", ticket_id: 1, data: { from: null, to: 1 } }),
      runEnded({ run_id: 1, ticket_id: 1 }, { reason: "exited", exitCode: 0, exitReason: "exited", exitSignal: null }),
      runEnded({ run_id: 1, ticket_id: 1 }, { reason: "stopped", exitCode: 129, exitReason: "killed", exitSignal: null }),
      runFinished({ run_id: 404, ticket_id: 404 }),
    ]) {
      expect([e.kind, textOf(e)]).toEqual([e.kind, null]);
    }
  });

  test("acme-216: a ticket moved to done, in review or blocked is told, so the logbook shows what the Deck counts as shipped", () => {
    const moved = (to: string, o: { actor?: string | null; data?: Record<string, unknown> } = {}) =>
      textOf(event({ kind: "ticket.status", actor: o.actor === undefined ? "you" : o.actor, ticket_id: 1, data: { from: "in_progress", to, ...o.data } }));
    expect(moved("done")).toBe("You shipped Weekly planner.");
    expect(moved("in_review")).toBe("You put Weekly planner in review.");
    expect(moved("blocked", { data: { reason: "waiting on keys" } })).toBe("You marked Weekly planner blocked.");
    expect(moved("done", { actor: "agent" })).toBe("An agent shipped Weekly planner.");
    expect(moved("done", { actor: "daemon" })).toBe("devhq shipped Weekly planner.");
    expect(moved("done", { actor: null })).toBe("Weekly planner was shipped.");
    expect(moved("in_review", { actor: null })).toBe("Weekly planner was put in review.");
    // The ticket's name is a part a page links, never text.
    const [g] = logbook(facts({ ...base, events: [event({ kind: "ticket.status", actor: "you", ticket_id: 1, data: { from: "in_review", to: "done" } })] })).groups;
    expect(g.shown[0].parts).toEqual([{ text: "You shipped " }, { ticket: { slug: "acme-1", title: "Weekly planner" } }, { text: "." }]);
  });

  test("acme-216: other status moves, a move taken back, and the undo that took it back are not told", () => {
    const moved = (data: Record<string, unknown>) => textOf(event({ kind: "ticket.status", actor: "you", ticket_id: 1, data }));
    for (const to of ["inbox", "refined", "in_progress", "archived"]) expect([to, moved({ from: "done", to })]).toEqual([to, null]);
    expect(moved({ from: "in_progress", to: "done", undone: { at: NOW, actor: "you" } })).toBeNull();
    expect(moved({ from: "in_review", to: "done", undoes: 41 })).toBeNull();
  });

  test("a ticket is found through the event's run when the event names none", () => {
    expect(textOf(runFinished({ run_id: 1, ticket_id: null }))).toBe("claude finished Weekly planner.");
  });
});

describe("grouped by project", () => {
  test("three lines per project, newest first, the rest folded; groups by their latest entry", () => {
    const f = facts({
      tickets: [ticket({ id: 1, project: "hearth" }), ticket({ id: 2, project: "touch" }), ticket({ id: 3, project: "payroll-api" }), ticket({ id: 4, project: "hearth" })],
      runs: [run({ id: 1, ticket_id: 1 }), run({ id: 2, ticket_id: 2 }), run({ id: 3, ticket_id: 3 }), run({ id: 4, ticket_id: 4 })],
      events: [
        ...[5, 4, 3, 2].map((h) => runFinished({ run_id: 1, ticket_id: 1, at: hoursAgo(h) })),
        // Two tickets of one project are one group.
        runFinished({ run_id: 4, ticket_id: 4, at: hoursAgo(1) }),
        runBlocked({ run_id: 2, ticket_id: 2, at: hoursAgo(0.5) }, { blockedKind: "permission", message: "approve Bash: ls" }),
        runFinished({ run_id: 3, ticket_id: 3, at: hoursAgo(10) }),
      ],
    });
    const book = logbook(f);
    expect(book.groups.map((g) => [g.project, g.shown.length, g.folded.length])).toEqual([
      ["touch", 1, 0],
      ["hearth", LINES_PER_GROUP, 2],
      ["payroll-api", 1, 0],
    ]);
    expect(book.groups[1].shown.map((e) => [e.ticket, e.at])).toEqual([
      ["acme-4", hoursAgo(1)],
      ["acme-1", hoursAgo(2)],
      ["acme-1", hoursAgo(3)],
    ]);
  });

  test("nothing in range is no groups", () => {
    expect(logbook(facts({ tickets: [ticket({ id: 1 })] }))).toEqual({ range: "since-yesterday", since: rangeStart("since-yesterday", NOW), groups: [] });
  });
});

describe("retired records", () => {
  test("acme-223: a brief.given, walkthrough.done or check.done row left in the ledger is told nowhere", () => {
    const planner = ticket({ id: 1, title: "Weekly planner" });
    const f = facts({
      tickets: [planner],
      events: [
        event({ kind: "brief.given", actor: "you", ticket_id: 1, at: minutesAgo(30), data: { brief: 1, voyage_id: 1 } }),
        event({ kind: "walkthrough.done", actor: "you", ticket_id: 1, at: minutesAgo(20), data: { walkthrough: 1, voyage_id: 1 } }),
        event({ kind: "check.done", actor: "you", at: minutesAgo(10), data: { check: 1, voyage_id: 2, voyage: "Notes", verdict: "partly" } }),
        // acme-225: a move between voyages, kept from before they folded into projects.
        event({ kind: "ticket.voyage", actor: "you", ticket_id: 1, at: minutesAgo(5), data: { from: null, to: 1 } }),
      ],
    });
    expect(logbook(f).groups).toEqual([]);
    const sentenceFacts = { runs: [], workspaces: [], home: "devbox" };
    for (const e of f.events) expect(eventSentence(sentenceFacts, e, planner)).toBeNull();
  });
});
