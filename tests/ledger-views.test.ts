/**
 * Migration 0019 (the views table, seeded, and tickets.rank) and the saved
 * views' ledger (core/ledger/views.ts): each change with its event and undo.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { join } from "path";
import { getDb, resetDbPath, runMigrations, setDbPath } from "../src/core/db";
import { eventsSince } from "../src/core/ledger/events";
import { findViewOrThrow, listViews, moveView, removeView, restoreView, saveView } from "../src/core/ledger/views";
import { parseViewQuery, storedFields, viewOf, viewQuery, type ViewRecord } from "../src/core/views";
import { DevhqError } from "../src/ui";
import { buildV1Database } from "./fixtures";
import { cleanupTmpDirs, tmpDir } from "./helpers";

afterEach(() => {
  resetDbPath();
  cleanupTmpDirs();
});

/** Open work first: the Chart link opens the first view in his list (C7, round 9). */
const SEEDS = ["Open work", "All work", "Ready to start", "In review", "Blocked", "Filed by agents"];

describe("migration 0019: views and tickets.rank", () => {
  function migratedV1(): Database {
    const dir = tmpDir();
    const fixture = buildV1Database(join(dir, "devhq.db"));
    const db = new Database(fixture.path);
    db.exec("PRAGMA foreign_keys = ON");
    const quiet = console.error;
    console.error = () => {};
    try {
      runMigrations(db, dir);
    } finally {
      console.error = quiet;
    }
    return db;
  }

  test("seeds the six views of 02-reply §2.3, in round 9's order, each one devhq reads, written in its one form, a voyage grouping read as by project", () => {
    const db = migratedV1();
    const rows = db.query("SELECT * FROM views ORDER BY position").all() as ViewRecord[];
    expect(rows.map((r) => [r.name, r.position])).toEqual(SEEDS.map((n, i) => [n, i]));
    // 0019 seeded these grouped by voyage; voyages folded into projects (acme-225), so each reads as grouped by project.
    expect(rows.map((r) => r.group_by)).toEqual(["voyage", "none", "voyage", "voyage", "voyage", "none"]);
    for (const r of rows) {
      const view = viewOf(r);
      const group_by = r.group_by === "voyage" ? "project" : r.group_by;
      expect(storedFields(view)).toEqual({ kind: r.kind, filters: r.filters, group_by, sort: r.sort, columns: r.columns });
      expect(r.created_at).toBeGreaterThan(1_700_000_000_000);
    }
    expect(rows.map((r) => viewQuery(viewOf(r)))).toEqual([
      "kind=board&not-status=done",
      "group=none",
      "sort=rank&status=refined&agent=none&waits=no",
      "status=in_review",
      "status=blocked",
      "group=none&sort=created&not-status=done&filed=agent",
    ]);
  });

  test("a name is unique ignoring case; every ticket starts never moved, and so does one v1 makes after a rollback", () => {
    const db = migratedV1();
    expect(() => db.run("INSERT INTO views (name, kind, filters, group_by, sort, columns, position, created_at) VALUES ('all WORK', 'table', '{}', 'none', 'activity', '[]', 9, 1)")).toThrow("UNIQUE");
    expect(db.query("SELECT COUNT(*) AS n FROM tickets WHERE rank IS NOT NULL").get()).toEqual({ n: 0 });
    // v1's ticket insert names its columns (c0ad0dd src/core/tickets.ts): rank takes NULL.
    db.run(
      `INSERT INTO tickets (project, title, description, technical_details, requirements, story, assignee, is_epic, status, created_at, updated_at)
       VALUES ('alpha', 'made by v1', '', '', '', '', NULL, 0, 'inbox', 1, 1)`,
    );
    expect(db.query("SELECT rank FROM tickets WHERE title = 'made by v1'").get()).toEqual({ rank: null });
  });

  test("a brand-new ledger has the seeds too", () => {
    setDbPath(join(tmpDir(), "fresh.db"));
    expect(listViews().map((v) => v.name)).toEqual(SEEDS);
  });
});

describe("the saved views' ledger", () => {
  beforeEach(() => setDbPath(join(tmpDir(), "views.db")));
  const you = { actor: "you" as const, actor_ref: "2" };
  const names = () => listViews().map((v) => v.name);

  test("save makes a view at the end of the list, with an event whose undo removes it; a name taken is refused", () => {
    const made = saveView({ name: "  My   board ", spec: parseViewQuery("kind=board&group=status&project=app"), by: you, at: 5 });
    expect(made.view).toMatchObject({ name: "My board", position: 6, kind: "board", group: "status", filters: { project: ["app"] } });
    expect(made.event).toMatchObject({ kind: "view.saved", actor: "you", actor_ref: "2", at: 5 });
    expect(made.undo).toEqual({ verb: "view.rm", args: { view: `#${made.view.id}` } });
    expect(names()).toEqual([...SEEDS, "My board"]);
    const taken = (() => {
      try {
        saveView({ name: "my BOARD", spec: parseViewQuery(""), by: you, at: 6 });
      } catch (e) {
        return e as DevhqError;
      }
    })()!;
    expect([taken.code, taken.message, taken.detail?.field]).toEqual(["VIEW_NAME_TAKEN", 'There is a view called "My board" already.', "name"]);
    expect(() => saveView({ name: " ", spec: parseViewQuery(""), by: you, at: 6 })).toThrow("A view needs a name.");
  });

  test("save over a view changes it in place, keeping its id and place; its undo is the save of what it was; the same again changes nothing", () => {
    const ready = findViewOrThrow("ready to start");
    const changed = saveView({ name: "Ready now", spec: parseViewQuery("status=refined&sort=rank"), over: ready.id, by: you, at: 7 });
    expect(changed.view).toMatchObject({ id: ready.id, name: "Ready now", position: 2, filters: { status: ["refined"] } });
    expect(changed.undo).toEqual({ verb: "view.save", args: { name: "Ready to start", query: "sort=rank&status=refined&agent=none&waits=no", view: `#${ready.id}` } });
    expect(saveView({ name: "Ready now", spec: parseViewQuery("sort=rank&status=refined"), over: ready.id, by: you, at: 8 }).event).toBeNull();
    // Renaming one to another's name is refused.
    expect(() => saveView({ name: "Blocked", spec: parseViewQuery(""), over: ready.id, by: you, at: 9 })).toThrow('There is a view called "Blocked" already.');
  });

  test("rm removes a shipped view too; its undo brings it back with its id, fields and place, once", () => {
    const blocked = findViewOrThrow("Blocked");
    const gone = removeView(blocked.id, you, 10);
    expect(names()).toEqual(["Open work", "All work", "Ready to start", "In review", "Filed by agents"]);
    expect(listViews().map((v) => v.position)).toEqual([0, 1, 2, 3, 4]);
    expect(gone.undo).toEqual({ verb: "view.restore", args: { event: gone.event.id } });
    expect(JSON.parse((getDb().query("SELECT undo FROM events WHERE id = ?").get(gone.event.id) as { undo: string }).undo)).toEqual(gone.undo);
    const back = restoreView(gone.event.id, you, 11);
    expect(back.view).toEqual(blocked);
    expect(names()).toEqual(SEEDS);
    expect(back.undo).toEqual({ verb: "view.rm", args: { view: `#${blocked.id}` } });
    expect(() => restoreView(gone.event.id, you, 12)).toThrow('The view "Blocked" is back already.');
    // A name taken since it went keeps it from coming back as it was.
    const again = removeView(blocked.id, you, 13);
    saveView({ name: "blocked", spec: parseViewQuery("agent=blocked"), by: you, at: 14 });
    expect(() => restoreView(again.event.id, you, 15)).toThrow('There is a view called "blocked" now, so "Blocked" can\'t come back as it was.');
  });

  test("move puts a view at a place in the list; its undo puts it back; past the end is last", () => {
    const mine = findViewOrThrow("Filed by agents");
    const moved = moveView(mine.id, 1, you, 20);
    expect(names()).toEqual(["Filed by agents", "Open work", "All work", "Ready to start", "In review", "Blocked"]);
    expect([moved.from, moved.to, moved.undo]).toEqual([6, 1, { verb: "view.move", args: { view: `#${mine.id}`, to: 6 } }]);
    expect(moveView(mine.id, 99, you, 21).to).toBe(6);
    expect(names()).toEqual(SEEDS);
    expect(moveView(mine.id, 6, you, 22).event).toBeNull();
    expect(() => moveView(mine.id, 0, you, 23)).toThrow("A view's place in the list is 1 or more, not 0.");
  });

  test("a view is named by its name in any case, by its id, or by #id, which is always the id", () => {
    const seventh = saveView({ name: "1", spec: parseViewQuery(""), by: you, at: 30 }).view;
    expect(findViewOrThrow("1").id).toBe(seventh.id);
    expect(findViewOrThrow("#1").name).toBe("Open work");
    expect(findViewOrThrow("2").name).toBe("All work");
    expect(() => findViewOrThrow("nope")).toThrow('There is no view called "nope".');
    expect(eventsSince(0).map((e) => e.kind)).toEqual(["view.saved"]);
  });
});
