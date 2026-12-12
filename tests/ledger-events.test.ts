import { describe, expect, test, beforeEach, afterEach } from "bun:test";
import { join } from "path";
import { tmpDir, cleanupTmpDirs } from "./helpers";
import { getDb, resetDbPath, setDbPath } from "../src/core/db";
import { resetUserConfigPath, setUserConfigPath } from "../src/core/user-config";
import { createTicket } from "../src/core/tickets";
import { appendEvent, eventsOfTicket, eventsSince, latestEvent, type NewEvent } from "../src/core/ledger/events";
import { DevhqError } from "../src/ui";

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

describe("appendEvent", () => {
  test("stores every field, with data and undo as JSON", () => {
    const t = createTicket({ project: "app", title: "A" });
    const e = appendEvent({
      kind: "ticket.status",
      actor: "you",
      actor_ref: "device-3",
      project: "app",
      ticket_id: t.id,
      workspace_uid: "abc",
      run_id: 7,
      data: { from: "inbox", to: "refined" },
      undo: { verb: "ticket.status", args: { ticket: t.slug, status: "inbox" } },
      at: 1234,
    });
    expect(e).toEqual({
      id: e.id,
      at: 1234,
      kind: "ticket.status",
      actor: "you",
      actor_ref: "device-3",
      project: "app",
      ticket_id: t.id,
      workspace_uid: "abc",
      run_id: 7,
      data: '{"from":"inbox","to":"refined"}',
      undo: `{"verb":"ticket.status","args":{"ticket":"${t.slug}","status":"inbox"}}`,
    });
  });

  test("defaults: now, empty data, no undo and no references", () => {
    const before = Date.now();
    const e = appendEvent({ kind: "device.paired", actor: "you" });
    expect(e.at).toBeGreaterThanOrEqual(before);
    expect(e).toMatchObject({ data: "{}", undo: null, actor_ref: null, project: null, ticket_id: null, run_id: null });
  });

  test("refuses an actor or a kind it doesn't know", () => {
    const refused = (event: NewEvent) => {
      try {
        appendEvent(event);
      } catch (err) {
        return (err as DevhqError).code;
      }
      return null;
    };
    expect(refused({ kind: "ticket.created", actor: "someone" as never })).toBe("INVALID_EVENT");
    expect(refused({ kind: "ticket.exploded" as never, actor: "you" })).toBe("INVALID_EVENT");
    // Retired with voyages (acme-225): an old database keeps its rows, and nothing writes one now.
    expect(refused({ kind: "ticket.voyage" as never, actor: "you" })).toBe("INVALID_EVENT");
    expect(eventsSince(0)).toEqual([]);
  });
});

describe("reading events", () => {
  test("a ticket's events, in the order they happened", () => {
    const a = createTicket({ project: "app", title: "A" });
    const b = createTicket({ project: "app", title: "B" });
    appendEvent({ kind: "ticket.status", actor: "you", ticket_id: a.id, at: 30 });
    appendEvent({ kind: "run.started", actor: "you", ticket_id: a.id, at: 10 });
    appendEvent({ kind: "run.started", actor: "agent", ticket_id: b.id, at: 20 });
    expect(eventsOfTicket(a.id).map((e) => [e.kind, e.at])).toEqual([
      ["run.started", 10],
      ["ticket.status", 30],
    ]);
  });

  test("every event since a time, v1's included", () => {
    // v1 writes events this way, before and after a rollback.
    getDb().run("INSERT INTO events (kind, at, project, ref) VALUES ('workspace_created', 50, 'app', '/ws/app/a')");
    appendEvent({ kind: "workspace.created", actor: "you", at: 40 });
    appendEvent({ kind: "workspace.ready", actor: "daemon", at: 60 });
    expect(eventsSince(50).map((e) => [e.kind, e.actor, e.data])).toEqual([
      ["workspace_created", null, "{}"],
      ["workspace.ready", "daemon", "{}"],
    ]);
  });
});

describe("latestEvent", () => {
  test("the last written of a ticket's events of some kinds, optionally one run's, matching data fields", () => {
    const a = createTicket({ project: "app", title: "A" });
    const b = createTicket({ project: "app", title: "B" });
    const run = (kind: NewEvent["kind"], run_id: number, data: Record<string, unknown>, at: number, ticket_id = a.id) =>
      appendEvent({ kind, actor: "daemon", ticket_id, run_id, data, at });
    const blocked = run("run.blocked", 1, { seq: 10, message: "approve Bash: ls" }, 100);
    // hc's time for a change can be earlier than an event written before it: the newest is the last written.
    const unblocked = run("run.unblocked", 1, { seq: 11 }, 90);
    run("run.blocked", 2, { seq: 12 }, 200);
    run("run.blocked", 1, { seq: 13 }, 300, b.id);

    const of = (q: Partial<Parameters<typeof latestEvent>[0]>) =>
      latestEvent({ ticket_id: a.id, kinds: ["run.blocked", "run.unblocked"], ...q })?.id ?? null;
    expect(of({ run_id: 1 })).toBe(unblocked.id);
    expect(of({ run_id: 1, kinds: ["run.blocked"] })).toBe(blocked.id);
    expect(of({ run_id: 1, data: { seq: 10 } })).toBe(blocked.id);
    expect(of({ run_id: 1, data: { message: "approve Bash: ls", seq: 10 } })).toBe(blocked.id);
    expect(of({ run_id: 1, data: { seq: 12 } })).toBeNull();
    expect(of({ run_id: 3 })).toBeNull();
    expect(of({ kinds: ["run.finished"] })).toBeNull();
    // Across runs, the ticket's newest.
    expect(latestEvent({ ticket_id: a.id, kinds: ["run.blocked"] })?.run_id).toBe(2);
  });

  test("refuses a data field that isn't a plain name, since it goes into a JSON path", () => {
    const t = createTicket({ project: "app", title: "A" });
    expect(() => latestEvent({ ticket_id: t.id, kinds: ["run.blocked"], data: { "x') OR 1=1 --": 1 } })).toThrow(DevhqError);
  });
});
