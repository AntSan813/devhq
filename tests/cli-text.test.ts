import { describe, expect, test } from "bun:test";
import { homeText } from "../src/cli/text";
import { deck } from "../src/core/needs";
import type { Facts } from "../src/core/facts";
import { logbook } from "../src/core/logbook";
import { stripAnsi } from "./e2e-helpers";
import { claudeTerminal, facts, listed, NOW, ready, review, run, ticket, workspace } from "./deck-fixtures";
import { RUN_LABEL } from "../src/core/agents/terminal";

/** Bare devhq's text for these facts, without colour. */
const home = (f: Facts): string => stripAnsi(homeText({ at: NOW, home: f.home, ...deck(f), logbook: logbook(f, "since-yesterday") }).join("\n"));

describe("bare devhq: a card's command (W9)", () => {
  test("a Blocked card started by hand in a ticket's workspace opens that session, not the ticket's run", () => {
    const f = facts({
      tickets: [ticket({ id: 1 })],
      workspaces: [workspace({ dir: "/ws/app/1", ticket_id: 1 })],
      runs: [run({ id: 1, ticket_id: 1, folder: "/ws/app/1", terminal_id: "t1", launch_id: "L1" })],
      terminals: [
        listed(claudeTerminal({ id: "t1", cwd: "/ws/app/1", status: "idle", labels: { [RUN_LABEL]: "L1" } })),
        listed(claudeTerminal({ id: "t2", cwd: "/ws/app/1/src", status: "blocked", blockedKind: "permission", message: "approve Bash: ls" })),
      ],
    });
    const out = home(f);
    expect(out).toContain("devhq open t2   ");
    expect(out).not.toContain("devhq open acme-1");
  });

  test("a ticket's run is opened by its ticket", () => {
    const f = facts({
      tickets: [ticket({ id: 1 })],
      runs: [run({ id: 1, ticket_id: 1, terminal_id: "t1", launch_id: "L1" })],
      terminals: [listed(claudeTerminal({ id: "t1", status: "blocked", message: "approve Bash: ls", blockedKind: "permission", labels: { [RUN_LABEL]: "L1" } }))],
    });
    expect(home(f)).toContain("devhq open acme-1   ");
  });
});

describe("bare devhq: a Review card's move (W5)", () => {
  test("through review open, which takes the card off: to the chat with an agent on the ticket, else to the pull request (ruling 4)", () => {
    const withRun = facts({
      tickets: [ticket({ id: 6 })],
      runs: [run({ id: 6, ticket_id: 6, terminal_id: "t6", launch_id: "L6" })],
      terminals: [listed(claudeTerminal({ id: "t6", status: "idle", labels: { [RUN_LABEL]: "L6" } }))],
      reviews: [review({ ticket_id: 6, body: "Nit." })],
    });
    const out = home(withRun);
    expect(out).toContain("devhq review open acme-6 212 --project app   ");
    expect(out).not.toContain("devhq open acme-6");
    const noAgent = home(facts({ tickets: [ticket({ id: 6 })], reviews: [review({ ticket_id: 6 })] }));
    expect(noAgent).toContain("devhq review open acme-6 212 --project app\n");
    expect(noAgent).not.toContain("devhq start");
  });

  test("a lost terminal's card resumes it when devhq knows its conversation, else starts it again", () => {
    const lost = (over: Parameters<typeof run>[0]) => home(facts({ tickets: [ticket({ id: 2 })], runs: [run(over)] }));
    expect(lost({ id: 2, ticket_id: 2, terminal_id: "t2", harness_session_id: "S-2" })).toContain("devhq resume acme-2\n");
    expect(lost({ id: 2, ticket_id: 2, terminal_id: "t2" })).toContain("devhq start acme-2\n");
  });
});

describe("bare devhq: Tidy (W16)", () => {
  test("the sessions home's restart took, in one line with each one's command", () => {
    const f = facts({
      homeBootedAt: NOW - 3_600_000,
      tickets: [ticket({ id: 1, title: "Planner" }), ticket({ id: 2, title: "Importer" })],
      runs: [
        run({ id: 1, ticket_id: 1, started_at: NOW - 7_200_000, terminal_id: "t1", harness_session_id: "S-1" }),
        run({ id: 2, ticket_id: 2, harness: "pi", started_at: NOW - 7_200_000, ended_at: NOW - 3_000_000, end_reason: "lost" }),
      ],
    });
    const out = home(f);
    expect(out).toContain("2 sessions can be resumed since devbox restarted:");
    expect(out).toContain("devhq resume acme-1   claude on Planner");
    expect(out).toContain("devhq start acme-2    pi on Importer (afresh: devhq doesn't know its conversation)");
    expect(out).not.toContain("WAITING ON YOU");
  });

  test("a merged workspace: the fact first, then the command that removes it only while it is so, as Remove it does", () => {
    const line = ready("/ws/app/old", "old");
    const out = home(facts({ workspaces: [workspace({ dir: "/ws/app/old", branch: "old", readiness: line })] }));
    expect(out).toContain(`old in app is merged. Every commit is on a remote. To remove it: devhq workspace cleanup --merged ${line.id}`);
  });
});

describe("bare devhq: a Finished card's seen (W6)", () => {
  const finished = (runs: ReturnType<typeof run>[]) =>
    facts({
      tickets: [ticket({ id: 1 })],
      runs,
      terminals: [listed(claudeTerminal({ id: "t1", status: "done", statusAt: NOW - 600_000, labels: { [RUN_LABEL]: "L1" } }))],
    });
  const live = run({ id: 1, ticket_id: 1, terminal_id: "t1", launch_id: "L1", started_at: NOW - 7_200_000 });

  test("names the ticket while its run is the ticket's latest, and the run too when it isn't", () => {
    expect(home(finished([live]))).toContain("devhq seen acme-1\n");
    const newer = run({ id: 2, ticket_id: 1, started_at: NOW - 3_600_000, ended_at: NOW - 1_800_000, end_reason: "exited" });
    expect(home(finished([live, newer]))).toContain("devhq seen acme-1 --run 1");
  });
});

describe("bare devhq: what it says when a source couldn't answer (ui-spec 1.4)", () => {
  test("first run only when every source answered: with nothing at all, it is the first-run line", () => {
    expect(home(facts())).toContain("Nothing here yet.");
  });

  test("machines hc couldn't list are unknown, never nothing here", () => {
    const out = home(facts({ unanswered: [{ source: "machines", why: "couldn't ask hc which machines are connected: timed out" }] }));
    expect(out).not.toContain("Nothing here yet");
    expect(out).toContain("Nothing waiting that devhq can see.");
    expect(out).toContain("MACHINES  unknown  couldn't ask hc which machines are connected: timed out");
  });

  test("home's hc out of reach is no first run, and no all clear either", () => {
    const out = home(facts({ sources: [{ backend: "hc", machine: null, reach: "out-of-reach", why: "Herdr's hc events failed: the core isn't answering" }] }));
    expect(out).not.toMatch(/Nothing here yet|All clear/);
    expect(out).toContain("Nothing waiting that devhq can see.");
    expect(out).toMatch(/OUT OF REACH  devbox  Herdr's hc events failed: the core isn't answering/);
  });

  test("transcripts that couldn't be read cost chat links and quiet, and the text says so once", () => {
    const out = home(facts({ unanswered: [{ source: "transcripts", why: "couldn't open the transcript cache: EACCES" }] }));
    expect(out).toContain("Nothing here yet.");
    expect(out.match(/Chat links and quiet are missing: couldn't open the transcript cache: EACCES\./g)).toHaveLength(1);
  });
});

describe("Tidy's line for tickets agents filed", () => {
  test("how many, which (four and a count past five), and the command that reads the newest", () => {
    const filed = (n: number) =>
      facts({
        tickets: [ticket({ id: 1 }), ...Array.from({ length: n }, (_, i) => ticket({ id: 10 + i, status: "inbox", filed_by: `agent:${i}` }))],
      });
    expect(home(filed(1))).toContain("1 ticket filed by agents is in your inbox (acme-10): devhq ticket view acme-10");
    expect(home(filed(6))).toContain(
      "6 tickets filed by agents are in your inbox (acme-15, acme-14, acme-13, acme-12 and 2 more): devhq ticket view acme-15",
    );
  });
});
