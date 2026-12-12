/**
 * acme-210: a Chart row's Chrome threads, as a pill to its Threads
 * section on Board and Table; and its agent, found by the workspace its
 * branch names when no run or workspace link says, else that workspace
 * itself, before "no agent". Facts in, rows and HTML out; no server.
 */
import { describe, expect, test } from "bun:test";
import { RUN_LABEL } from "../src/core/agents/terminal";
import { chart, chartRows, type ChartLedger } from "../src/core/chart";
import type { Facts } from "../src/core/facts";
import { branchNames, sessionsOf, workspaceTicket } from "../src/core/sessions";
import { chartAddress, chartSpecOf, rowsRegion } from "../src/web/chart";
import type { Frame } from "../src/web/view";
import { claudeTerminal, event, facts, listed, run, ticket, workspace } from "./deck-fixtures";

const FRAME: Frame = { service: { running: true }, canChange: true, machine: "devbox", waiting: 0 };

const region = (f: Facts, ledger: ChartLedger, query: string): string => {
  const spec = chartSpecOf(new URLSearchParams(query)).spec;
  return rowsRegion({
    chart: chart(f, sessionsOf(f), ledger, { spec, views: [], projects: ["app"] }),
    frame: FRAME,
    now: f.now,
    gen: 1,
    savedId: null,
    from: null,
    here: chartAddress(spec),
    bad: null,
    gone: false,
    flash: null,
    refused: null,
  }).text;
};

const rowOf = (html: string, slug: string): string => {
  const at = html.indexOf(`data-key="t-${slug}"`);
  return at === -1 ? "" : html.slice(at, html.indexOf("</li>", at));
};

const KINDS = ["kind=board", "kind=table"] as const;

describe("a workspace's ticket", () => {
  test("a slug is named only as a whole token of the branch", () => {
    expect(branchNames("feat-acme-210-chart-threads", "acme-210")).toBe(true);
    expect(branchNames("acme-210", "acme-210")).toBe(true);
    expect(branchNames("fix/acme-210", "acme-210")).toBe(true);
    expect(branchNames("feat_acme-210_x", "acme-210")).toBe(true);
    expect(branchNames("feat-Acme-210-x", "acme-210")).toBe(true);
    expect(branchNames("feat-acme-210-chart", "acme-21")).toBe(false);
    expect(branchNames("feat-acme-2100", "acme-210")).toBe(false);
    expect(branchNames("feat-xacme-210", "acme-210")).toBe(false);
    expect(branchNames("feat-x", "")).toBe(false);
  });

  test("the ticket it was made for wins; else the one its branch names, the longer slug of two", () => {
    const tickets = [ticket({ id: 21 }), ticket({ id: 210 }), ticket({ id: 7 })];
    expect(workspaceTicket({ ticket_id: 7, branch: "feat-acme-210-x" }, tickets)?.id).toBe(7);
    expect(workspaceTicket({ ticket_id: null, branch: "feat-acme-210-x" }, tickets)?.id).toBe(210);
    expect(workspaceTicket({ ticket_id: null, branch: "feat-acme-21-x" }, tickets)?.id).toBe(21);
    expect(workspaceTicket({ ticket_id: null, branch: "acme-21-then-acme-210" }, tickets)?.id).toBe(210);
    expect(workspaceTicket({ ticket_id: null, branch: "main" }, tickets)).toBeNull();
  });
});

describe("a row's agent: a live run, a session in its workspace, its workspace, else none", () => {
  const T = { run: 1, session: 2, linked: 3, named: 4, none: 5, merged: 6, gone: 7, near: 21 } as const;
  const f = facts({
    tickets: Object.values(T).map((id) => ticket({ id })),
    runs: [run({ ticket_id: T.run, launch_id: "L1", folder: "/ws/app/run" })],
    terminals: [
      listed(claudeTerminal({ id: "t1", labels: { [RUN_LABEL]: "L1" }, cwd: "/ws/app/run" })),
      // A session he started by hand in a workspace made with no ticket, whose branch names one.
      listed(claudeTerminal({ id: "t2", cwd: "/ws/app/session/app" })),
    ],
    workspaces: [
      // The run's own workspace is linked too: the run outranks it.
      workspace({ dir: "/ws/app/run", ticket_id: T.run }),
      workspace({ dir: "/ws/app/session", branch: "feat-acme-2-hand" }),
      workspace({ dir: "/ws/app/linked", ticket_id: T.linked, branch: "anything" }),
      workspace({ dir: "/ws/app/named", branch: "feat-acme-4-sub" }),
      workspace({ dir: "/ws/app/merged", branch: "feat-acme-6-done", made: 5, readiness: event({ id: 9, kind: "workspace.ready", workspace_uid: "uid-/ws/app/merged" }) }),
      workspace({ dir: "/ws/app/gone", branch: "feat-acme-7-x", present: false }),
      // acme-210 has no ticket here: its branch must not name acme-21.
      workspace({ dir: "/ws/app/near", branch: "feat-acme-210-x" }),
    ],
  });
  const rows = chartRows(f, sessionsOf(f), { prs: [], deps: [] });
  const of = (id: number) => rows.find((r) => r.ticket.slug === `acme-${id}`)!;

  test("a live run is its agent", () => {
    expect(of(T.run).agent?.session.key).toMatch(/^run:/);
  });

  test("a session in a workspace its branch names is its agent", () => {
    expect(of(T.session).agent?.session.key).toBe("hc:t2");
  });

  test("with no agent, its workspace: linked by ticket, or named by its branch", () => {
    expect([of(T.linked).agent, of(T.linked).workspace]).toEqual([null, { branch: "anything", dir: "/ws/app/linked", machine: null }]);
    expect([of(T.named).agent, of(T.named).workspace?.branch]).toEqual([null, "feat-acme-4-sub"]);
  });

  test("a merged workspace, one whose folder is gone, and a near-miss slug say nothing", () => {
    for (const id of [T.merged, T.gone, T.near, T.none]) expect([of(id).agent, of(id).workspace]).toEqual([null, null]);
  });

  test("Board and Table: its workspace's branch where no agent is, with Start; no agent where neither is", () => {
    for (const kind of KINDS) {
      const html = region(f, { prs: [], deps: [] }, kind);
      const named = rowOf(html, "acme-4");
      expect(named).toContain('<span class="ws-tag" title="Workspace on feat-acme-4-sub: /ws/app/named"><span class="ws-k">ws</span><span class="ws-b typed">feat-acme-4-sub</span></span>');
      expect(named).toContain('action="/start/acme-4"');
      expect(named).not.toContain("no agent");
      expect(named).not.toMatch(/class="(?:c-agent|kc-a) nil"/);
      const none = rowOf(html, "acme-5");
      expect(none).toContain("no agent");
      expect(none).toContain('action="/start/acme-5"');
      expect(none).not.toContain("ws-tag");
      expect(rowOf(html, "acme-1")).not.toContain("ws-tag");
    }
  });
});

describe("a row's Chrome threads", () => {
  const f = facts({ tickets: [1, 2, 3, 4].map((id) => ticket({ id })) });
  const ledger: ChartLedger = {
    prs: [],
    deps: [],
    threads: [
      { ticketSlug: "acme-2", status: "open" },
      { ticketSlug: "acme-3", status: "open" },
      { ticketSlug: "acme-3", status: "done" },
      { ticketSlug: "acme-3", status: "resolved" },
      { ticketSlug: "acme-4", status: "acknowledged" },
      { ticketSlug: "acme-4", status: "open" },
      { ticketSlug: null, status: "open" },
    ],
  };

  test("tallied by ticket, resolved ones left out", () => {
    const rows = chartRows(f, [], ledger);
    expect(rows.map((r) => r.threads)).toEqual([
      null,
      { open: 1, acknowledged: 0, done: 0, total: 1 },
      { open: 1, acknowledged: 0, done: 1, total: 2 },
      { open: 1, acknowledged: 1, done: 0, total: 2 },
    ]);
  });

  test("Board and Table: none, nothing; one, a pill to its Threads section; a ready one, teal; one in hand, cobalt", () => {
    for (const kind of KINDS) {
      const html = region(f, ledger, kind);
      expect(rowOf(html, "acme-1")).not.toContain("badge-threads");
      expect(rowOf(html, "acme-2")).toContain('<a class="badge-threads is-open" title="Chrome threads: 1 open" href="/t/acme-2#t-tasks">1 thread</a>');
      expect(rowOf(html, "acme-3")).toContain('<a class="badge-threads has-ready" title="Chrome threads: 1 ready, 1 open" href="/t/acme-3#t-tasks">2 threads · 1 ready</a>');
      expect(rowOf(html, "acme-4")).toContain('<a class="badge-threads has-ack" title="Chrome threads: 1 in progress, 1 open" href="/t/acme-4#t-tasks">2 threads</a>');
    }
  });

  test("the pill sits by the title, inside the title's cell on the Table", () => {
    const html = region(f, ledger, "kind=table");
    expect(rowOf(html, "acme-3")).toMatch(/<div class="c-title"><a class="open" href="\/t\/acme-3">Ticket 3<\/a> <a class="badge-threads/);
  });

  test("a ledger with no threads read draws none", () => {
    expect(chartRows(f, [], { prs: [], deps: [] }).every((r) => r.threads === null)).toBe(true);
  });
});
