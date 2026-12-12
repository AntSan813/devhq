/**
 * The view model (core/views.ts; ui-spec 2.2, C2, C5): a view's address,
 * its filters, groups, sort and count, applied to rows like the Chart's.
 */
import { describe, expect, test } from "bun:test";
import { chartRows, type ChartLedger } from "../src/core/chart";
import { sessionsOf } from "../src/core/sessions";
import type { TicketStatus } from "../src/core/tickets";
import {
  applyView,
  countView,
  DEFAULT_VIEW,
  FILTER_KEYS,
  inView,
  parseViewQuery,
  statusesOf,
  storedFields,
  viewOf,
  viewQuery,
  type ViewRecord,
  type ViewRow,
  type ViewSpec,
} from "../src/core/views";
import { DevhqError } from "../src/ui";
import { facts, ticket } from "./deck-fixtures";

// ── A fixture set ───────────────────────────────────────────────────────────

function row(id: number, over: Partial<Omit<ViewRow, "ticket">> & { status?: TicketStatus; project?: string } = {}): ViewRow {
  const { status = "inbox", project = "app", ...rest } = over;
  return { ticket: { id, status, project }, rank: null, agent: null, filedBy: null, pr: null, waitsOn: [], activityAt: 1_000 + id, ...rest };
}

const claude = (word: "sailing" | "blocked" | "anchored", machine = "devbox") => ({ word, session: { harness: "claude", machine } });

/** Twelve tickets: every status, two projects, agents, a filer, pull requests, a wait. */
const ROWS: ViewRow[] = [
  row(1, { status: "in_progress", agent: claude("sailing") }),
  row(2, { status: "refined" }),
  row(3, { status: "refined", waitsOn: ["acme-1"] }),
  row(4, { status: "in_review", pr: { number: 7 }, agent: claude("anchored", "thinkpad") }),
  row(5, { status: "blocked", project: "lib", agent: { word: "blocked", session: { harness: "codex", machine: "devbox" } } }),
  row(6, { status: "inbox", filedBy: { run: 3, reason: "flaky" } }),
  row(7, { status: "done", pr: { number: 9 } }),
  row(8, { status: "archived" }),
  row(9, { status: "inbox", project: "lib", activityAt: null }),
  row(10, { status: "refined", agent: claude("sailing") }),
  row(11, { status: "in_progress", project: "lib", filedBy: { run: 4, reason: null } }),
  row(12, { status: "refined" }),
];

const spec = (query: string): ViewSpec => parseViewQuery(query);
const ids = (s: ViewSpec) => applyView(s, ROWS).groups.flatMap((g) => g.rows.map((r) => r.ticket.id));
const held = (query: string) => ROWS.filter((r) => inView(spec(query), r)).map((r) => r.ticket.id);

// ── The address ─────────────────────────────────────────────────────────────

describe("a view's address (C2: an unsaved view is its address, so it works with scripts off)", () => {
  test("round trip: what an address reads as writes the same address, one order, only what differs from the default", () => {
    const addresses = [
      "",
      "kind=board&group=status",
      "sort=rank&status=refined&agent=none&waits=no",
      "group=none&sort=created&cols=slug,title,status&not-status=done,archived&harness=claude,codex",
      "status=inbox,refined,in_progress,in_review,blocked,done,archived&project=app,lib&agent=sailing,blocked&machine=devbox&filed=agent&pr=yes&not-waits=yes",
    ];
    for (const a of addresses) expect(viewQuery(spec(a))).toBe(a);
    expect(spec("")).toEqual(DEFAULT_VIEW);
    // By project is the default grouping, so its address doesn't say it.
    expect(viewQuery(spec("group=project"))).toBe("");
  });

  test("a form's repeated keys, commas, blanks, repeats and any order read as one view, written in its one form", () => {
    const a = spec("status=refined&waits=no&status=inbox,refined&agent=&project=lib,app&sort=rank&cols=title,slug");
    expect(a).toEqual({ kind: "table", group: "project", sort: "rank", columns: ["slug", "title"], filters: { status: ["inbox", "refined"], project: ["app", "lib"], waits: ["no"] } });
    expect(viewQuery(a)).toBe("sort=rank&cols=slug,title&status=inbox,refined&project=app,lib&waits=no");
    // An address he copied whole keeps its query; a leading "?" too.
    expect(spec("http://devbox:8558/chart?group=status&kind=board#rows")).toEqual(spec("kind=board&group=status"));
    expect(spec("?status=done")).toEqual(spec("status=done"));
    // A name with spaces or an ampersand comes back as it went.
    const odd = spec(`project=${encodeURIComponent("a & b")}`);
    expect(odd.filters.project).toEqual(["a & b"]);
    expect(spec(viewQuery(odd))).toEqual(odd);
  });

  test("an unknown filter is refused with a sentence naming it and the filters there are; a page's own keys are left to it", () => {
    const err = (() => {
      try {
        spec("status=refined&colour=red");
      } catch (e) {
        return e as DevhqError;
      }
    })()!;
    expect(err).toBeInstanceOf(DevhqError);
    expect([err.code, err.detail?.field, err.message]).toEqual([
      "USAGE",
      "colour",
      'A view has no filter "colour". Its filters are status, project, agent, harness, machine, filed, pr and waits, each also as not-<filter>.',
    ]);
    expect(parseViewQuery("status=refined&done=saved", { ignore: ["done"] })).toEqual(spec("status=refined"));
  });

  test("a value a key doesn't take is refused, naming the key and what it takes", () => {
    const refused = (q: string) => {
      try {
        spec(q);
        return null;
      } catch (e) {
        return [(e as DevhqError).detail?.field, (e as DevhqError).message];
      }
    };
    expect(refused("status=open")).toEqual(["status", 'status is one of inbox, refined, in_progress, in_review, blocked, done, archived, not "open".']);
    expect(refused("not-agent=asleep")).toEqual(["not-agent", 'not-agent is one of sailing, quiet, anchored, finished, blocked, error, lost, no-report, none, not "asleep".']);
    expect(refused("harness=gpt")?.[0]).toBe("harness");
    expect(refused("pr=maybe")?.[0]).toBe("pr");
    expect(refused("kind=list")).toEqual(["kind", 'A view\'s kind is table or board, not "list".']);
    expect(refused("group=status&group=project")).toEqual(["group", "A view has one group, not status and project."]);
    expect(refused("group=epic")).toEqual(["group", 'A view\'s group is project, status or none, not "epic".']);
    expect(refused("cols=slug,status")).toEqual(["cols", "A view always shows its tickets' titles: cols must include title."]);
    expect(refused("cols=title,risk")).toEqual(["cols", 'A view\'s columns are slug, title, status, agent, where, pr and activity, not "risk".']);
    // The same value twice is one value, not a contradiction.
    expect(refused("group=status&group=status")).toBeNull();
  });

  test("every filter also reads as not-<filter>", () => {
    expect(FILTER_KEYS).toEqual([
      "status", "not-status", "project", "not-project", "agent", "not-agent", "harness", "not-harness",
      "machine", "not-machine", "filed", "not-filed", "pr", "not-pr", "waits", "not-waits",
    ]);
  });

  test("acme-225: an address from before voyages folded into projects groups by project and drops its voyage filters, keeping the rest", () => {
    expect(spec("group=voyage&voyage=2,none&not-voyage=1&status=done")).toEqual(spec("status=done"));
    expect(spec("kind=board&group=voyage")).toEqual(spec("kind=board"));
    // A bookmarked voyage link, the Deck's old project-card target, is the Chart's default view.
    expect(spec("/chart?voyage=3")).toEqual(DEFAULT_VIEW);
  });
});

// ── Filters ─────────────────────────────────────────────────────────────────

describe("filters on the fixture set", () => {
  test("each filter, and its not-", () => {
    expect(held("status=refined")).toEqual([2, 3, 10, 12]);
    expect(held("not-status=done,inbox")).toEqual([1, 2, 3, 4, 5, 10, 11, 12]);
    expect(held("project=lib")).toEqual([5, 9, 11]);
    expect(held("not-project=lib")).toEqual([1, 2, 3, 4, 6, 7, 10, 12]);
    expect(held("agent=none")).toEqual([2, 3, 6, 7, 9, 11, 12]);
    expect(held("agent=sailing,blocked")).toEqual([1, 5, 10]);
    expect(held("harness=codex")).toEqual([5]);
    // A ticket with no agent has no harness: it is not claude.
    expect(held("not-harness=claude")).toEqual([2, 3, 5, 6, 7, 9, 11, 12]);
    expect(held("machine=thinkpad")).toEqual([4]);
    expect(held("filed=agent")).toEqual([6, 11]);
    expect(held("not-filed=agent&status=inbox")).toEqual([9]);
    expect(held("pr=yes")).toEqual([4, 7]);
    expect(held("pr=no&status=in_review")).toEqual([]);
    expect(held("waits=yes")).toEqual([3]);
  });

  test("an archived ticket is in a view only when its status filter names archived", () => {
    expect(held("")).not.toContain(8);
    expect(held("project=app")).not.toContain(8);
    expect(held("not-status=done")).not.toContain(8);
    expect(held("status=archived")).toEqual([8]);
    expect(held("status=done,archived")).toEqual([7, 8]);
  });

  test("the count is the rows it holds, however they are grouped", () => {
    expect(countView(spec("status=refined"), ROWS)).toBe(4);
    expect(countView(spec("status=refined&group=none"), ROWS)).toBe(4);
    expect(applyView(spec("status=refined&group=status"), ROWS).count).toBe(4);
    expect(countView(DEFAULT_VIEW, ROWS)).toBe(11);
  });
});

// ── Groups (C5) and sort ────────────────────────────────────────────────────

describe("groups and sort", () => {
  test("C5: by default by project, by name, whatever the rows' order or activity", () => {
    const groups = (rows: ViewRow[]) => applyView(spec(""), rows).groups.map((g) => [g.key, g.project]);
    const expected = [["project:app", "app"], ["project:lib", "lib"]];
    expect(groups(ROWS)).toEqual(expected);
    // A live update that makes lib's tickets the most active, and lists them first, moves no group.
    const busier = ROWS.map((r) => (r.ticket.project === "lib" ? { ...r, activityAt: 99_999 } : r)).reverse();
    expect(groups(busier)).toEqual(expected);
    // A project with nothing in the view has no group.
    expect(applyView(spec("project=lib"), ROWS).groups.map((g) => g.key)).toEqual(["project:lib"]);
  });

  test("by status: every status the view can hold, in route order, empty ones too, so a board has its columns", () => {
    const board = applyView(spec("kind=board&group=status"), ROWS);
    expect(board.groups.map((g) => [g.status, g.rows.map((r) => r.ticket.id)])).toEqual([
      ["inbox", [6, 9]],
      ["refined", [12, 10, 3, 2]],
      ["in_progress", [11, 1]],
      ["in_review", [4]],
      ["blocked", [5]],
      ["done", [7]],
    ]);
    expect(statusesOf(spec("group=status&not-status=done"))).toEqual(["inbox", "refined", "in_progress", "in_review", "blocked"]);
    expect(statusesOf(spec("group=status&status=in_review,archived"))).toEqual(["in_review", "archived"]);
    expect(applyView(spec("group=status&status=in_review&pr=no"), ROWS).groups).toEqual([{ key: "status:in_review", status: "in_review", project: null, rows: [] }]);
  });

  test("by project, by name; no grouping is one group, or none when nothing matches", () => {
    expect(applyView(spec("group=project"), ROWS).groups.map((g) => [g.project, g.rows.length])).toEqual([["app", 8], ["lib", 3]]);
    expect(applyView(spec("group=none"), ROWS).groups.map((g) => g.key)).toEqual(["all"]);
    expect(applyView(spec("group=none&status=refined&harness=pi"), ROWS)).toEqual({ count: 0, groups: [] });
  });

  test("sort: by rank (one never moved by when it was made), by activity (none known last), by when made (newest first)", () => {
    // 12 was put before 2, and 3 after 10; the rest were never moved.
    const ranked = ROWS.map((r) => (r.ticket.id === 12 ? { ...r, rank: 1.5 } : r.ticket.id === 3 ? { ...r, rank: 10.5 } : r));
    const order = (query: string, rows = ROWS) => applyView(spec(`group=none&${query}`), rows).groups[0].rows.map((r) => r.ticket.id);
    expect(order("sort=rank", ranked)).toEqual([1, 12, 2, 4, 5, 6, 7, 9, 10, 3, 11]);
    expect(order("sort=activity")).toEqual([12, 11, 10, 7, 6, 5, 4, 3, 2, 1, 9]);
    expect(order("sort=created")).toEqual([12, 11, 10, 9, 7, 6, 5, 4, 3, 2, 1]);
    expect(ids(spec("group=none&sort=created&status=refined"))).toEqual([12, 10, 3, 2]);
  });

  test("a view keeps the caller's rows: Chart rows go in and come out whole", () => {
    const f = facts({
      tickets: [ticket({ id: 1, project: "plan", status: "refined", rank: 3.5 }), ticket({ id: 2, status: "refined" }), ticket({ id: 3, status: "done" })],
    });
    const ledger: ChartLedger = { prs: [], deps: [{ ticket_id: 2, depends_on_id: 3 }] };
    const rows = chartRows(f, sessionsOf(f), ledger);
    const ready = applyView(spec("status=refined&agent=none&waits=no&sort=rank"), rows);
    expect(ready.groups.map((g) => [g.key, g.rows.map((r) => [r.ticket.slug, r.rank, r.agent])])).toEqual([["project:app", [["acme-2", null, null]]], ["project:plan", [["acme-1", 3.5, null]]]]);
    // Its prerequisite is done: nothing in its way.
    expect(rows.find((r) => r.ticket.id === 2)!.waitsOn).toEqual([]);
  });
});

// ── As the table keeps it ───────────────────────────────────────────────────

describe("a view as the views table keeps it", () => {
  const record = (over: Partial<ViewRecord>): ViewRecord => ({
    id: 1,
    name: "Mine",
    kind: "table",
    filters: "{}",
    group_by: "project",
    sort: "activity",
    columns: JSON.stringify(DEFAULT_VIEW.columns),
    position: 0,
    created_at: 1,
    ...over,
  });

  test("its fields are its address's, and read back as the same view", () => {
    const s = spec("kind=board&group=status&sort=rank&cols=slug,title&not-status=done&filed=agent");
    const stored = storedFields(s);
    expect(stored).toEqual({ kind: "board", filters: '{"not-status":["done"],"filed":["agent"]}', group_by: "status", sort: "rank", columns: '["slug","title"]' });
    expect(viewOf(record({ ...stored, id: 4, name: "Board", position: 2 }))).toEqual({ id: 4, name: "Board", position: 2, created_at: 1, ...s });
  });

  test("acme-225: a row saved grouped by voyage, or filtering on one, reads as grouped by project with its voyage filters left out", () => {
    // As the live ledger's seeded views 1, 3, 4 and 5 are kept (migration 0019): group_by 'voyage'.
    expect(viewOf(record({ name: "Open work", kind: "board", group_by: "voyage", filters: '{"not-status":["done"]}' }))).toMatchObject({
      kind: "board",
      group: "project",
      filters: { "not-status": ["done"] },
    });
    expect(viewOf(record({ group_by: "voyage", filters: '{"voyage":["3"],"not-voyage":["none"],"status":["refined"],"agent":["none"]}' }))).toMatchObject({
      group: "project",
      filters: { status: ["refined"], agent: ["none"] },
    });
    // Saved again, it is written as it reads: no voyage left in the row.
    const saved = storedFields(viewOf(record({ group_by: "voyage", filters: '{"voyage":["3"],"status":["blocked"]}' })));
    expect(saved).toMatchObject({ group_by: "project", filters: '{"status":["blocked"]}' });
  });

  test("a row it can't read is refused by name, so a later devhq's filter doesn't pass for none", () => {
    expect(() => viewOf(record({ filters: '{"risk":["high"]}' }))).toThrow('The view "Mine" can\'t be read: A view has no filter "risk".');
    expect(() => viewOf(record({ sort: "risk" }))).toThrow('The view "Mine" can\'t be read: A view\'s sort is rank, activity or created, not "risk".');
    expect(() => viewOf(record({ columns: "not json" }))).toThrow('The view "Mine" has columns devhq can\'t read.');
  });
});

// ── The S4-B review (impl/review-s4b-gemini.txt #9) ─────────────────────────

describe("a view's address, as he copies it (review #9)", () => {
  test("the default view's own address has no ? at all, whole or as a path", () => {
    expect(parseViewQuery("http://127.0.0.1:8558/chart")).toEqual(DEFAULT_VIEW);
    expect(parseViewQuery("/chart")).toEqual(DEFAULT_VIEW);
  });

  test("a fragment is never filters, wherever its ? is", () => {
    expect(parseViewQuery("http://127.0.0.1:8558/chart#section?status=done")).toEqual(DEFAULT_VIEW);
    expect(parseViewQuery("/chart?status=refined#top?status=done").filters).toEqual({ status: ["refined"] });
  });

  test("a bare query keeps a literal ? in a value, and every key before it", () => {
    expect(parseViewQuery("status=inbox&project=foo?status=done").filters).toEqual({ status: ["inbox"], project: ["foo?status=done"] });
    expect(parseViewQuery("project=what?").filters).toEqual({ project: ["what?"] });
    expect(parseViewQuery("?status=inbox").filters).toEqual({ status: ["inbox"] });
  });

  test("a comma inside a name round-trips: only a comma the address writes separates values", () => {
    const s: ViewSpec = { ...DEFAULT_VIEW, filters: { project: ["a,b", "c"] } };
    expect(viewQuery(s)).toBe("project=a%2Cb,c");
    expect(parseViewQuery(viewQuery(s)).filters).toEqual({ project: ["a,b", "c"] });
    const stored = { id: 9, name: "Odd", position: 0, created_at: 1, ...storedFields(s) } as ViewRecord;
    expect(viewOf(stored).filters).toEqual({ project: ["a,b", "c"] });
  });
});
