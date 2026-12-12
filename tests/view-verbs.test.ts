/**
 * The view.* verbs (core/view-verbs.ts; design §7): the list with each
 * view's count, a save from a page's address, rm and move, each undone
 * through undo, and their routes.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join } from "path";
import { resetDbPath, setDbPath } from "../src/core/db";
import { createRun } from "../src/core/ledger/runs";
import { registerProject } from "../src/core/registry";
import { createTicket } from "../src/core/tickets";
import { resetUserConfigPath, setUserConfigPath } from "../src/core/user-config";
import { httpArgs, matchRoute, verbNamed, type VerbContext, type VerbResult } from "../src/core/verbs";
import { callVerb } from "./verb-call";
import { DevhqError } from "../src/ui";
import { cleanupTmpDirs, tmpDir } from "./helpers";

beforeEach(() => {
  const dir = tmpDir();
  setDbPath(join(dir, "test.db"));
  setUserConfigPath(join(dir, "user-config.yaml"));
  registerProject("app", "/repos/app");
});

afterEach(() => {
  resetDbPath();
  resetUserConfigPath();
  cleanupTmpDirs();
});

const idle = {
  id: "hc",
  can: { status: true, machines: true, events: false },
  run: async () => ({ machine: null, id: "t1" }),
  get: async () => null,
  list: async () => [],
  read: async () => ({ text: "", complete: true }),
  kill: async () => {},
  attachArgv: () => [],
  machines: async () => [],
} as never;

const ctx: VerbContext = {
  actor: "you",
  actorRef: null,
  cwd: "/",
  interactive: null,
  backends: { hc: idle, tmux: idle },
  transcripts: () => null,
  tidy: { doctor: () => [] },
  fuel: async () => [],
  now: () => 1_800_000_000_000,
};

const call = async (verb: string, args: Record<string, unknown>): Promise<VerbResult> => callVerb({ verb, args }, ctx);
type Listed = { name: string; query: string; count: number; position: number };
const list = async () => (await call("view.list", {})).views as Listed[];

describe("view.list", () => {
  test("every view in its order, with its address and the count it holds now", async () => {
    createTicket({ project: "app", title: "Ready", status: "refined" });
    const busy = createTicket({ project: "app", title: "Ready, but an agent is on it", status: "refined" });
    createRun({ ticket_id: busy.id, project: "app", folder: "/ws/app/busy", harness: "claude", terminal_backend: "hc", terminal_id: "t9", trust: "ask", started_by: "you" });
    createTicket({ project: "app", title: "In review", status: "in_review" });
    createTicket({ project: "app", title: "Shipped", status: "done" });
    createTicket({ project: "app", title: "Put away", status: "archived" });
    createTicket({ project: "app", title: "Filed", filed_by: "agent:4", filed_reason: "flaky" });
    expect((await list()).map((v) => [v.name, v.count, v.query])).toEqual([
      ["Open work", 4, "kind=board&not-status=done"],
      ["All work", 5, "group=none"],
      // The ticket with a run on it has an agent (lost, since its terminal is gone): not ready to start.
      ["Ready to start", 1, "sort=rank&status=refined&agent=none&waits=no"],
      ["In review", 1, "status=in_review"],
      ["Blocked", 0, "status=blocked"],
      ["Filed by agents", 1, "group=none&sort=created&not-status=done&filed=agent"],
    ]);
  });
});

describe("view.save, view.rm, view.move and their undo", () => {
  test("save takes the address he is on, whole or its query; the undo removes it; a bad address names its key", async () => {
    const saved = await call("view.save", { name: "Board", query: "http://devbox:8558/chart?group=status&kind=board&status=in_progress,in_review" });
    expect(saved).toMatchObject({ made: true, changed: true, view: { name: "Board", query: "kind=board&group=status&status=in_progress,in_review", position: 6 } });
    expect((await list()).map((v) => v.name).at(-1)).toBe("Board");
    await call("undo", { event: saved.event });
    expect((await list()).map((v) => v.name)).not.toContain("Board");
    const bad = (await call("view.save", { name: "Odd", query: "risk=high" }).catch((e) => e)) as DevhqError;
    expect([bad.code, bad.detail?.field]).toEqual(["USAGE", "risk"]);
  });

  test("save over a view keeps its id and place; undo puts back what it was", async () => {
    const over = await call("view.save", { name: "In review", query: "status=in_review&pr=yes", view: "In review" });
    expect(over).toMatchObject({ made: false, changed: true, view: { name: "In review", position: 3, query: "status=in_review&pr=yes" } });
    await call("undo", { event: over.event });
    expect((await list()).find((v) => v.name === "In review")!.query).toBe("status=in_review");
  });

  test("rm removes a shipped view; undo brings it back in its place; move puts one first, and undo puts it back", async () => {
    const gone = await call("view.rm", { view: "Ready to start" });
    expect((await list()).map((v) => v.name)).toEqual(["Open work", "All work", "In review", "Blocked", "Filed by agents"]);
    const back = await call("undo", { event: gone.event });
    expect(back.undone).toEqual({ verb: "view.restore", args: { event: gone.event } });
    expect((await list()).map((v) => [v.name, v.position])).toEqual([
      ["Open work", 0],
      ["All work", 1],
      ["Ready to start", 2],
      ["In review", 3],
      ["Blocked", 4],
      ["Filed by agents", 5],
    ]);
    const moved = await call("view.move", { view: "Blocked", to: 1 });
    expect(moved).toMatchObject({ from: 5, to: 1, changed: true });
    expect((await list()).map((v) => v.name)[0]).toBe("Blocked");
    await call("undo", { event: moved.event });
    expect((await list()).map((v) => v.name)[4]).toBe("Blocked");
  });

  test("the routes: under /api/views, a view named by its id or name", () => {
    const row = (name: string) => {
      const v = verbNamed(name);
      return [v.cli?.join(" ") ?? null, v.http ? `${v.http.method} ${v.http.path}` : null];
    };
    expect(["view.list", "view.save", "view.rm", "view.move", "view.restore"].map(row)).toEqual([
      ["view list", "GET /api/views"],
      ["view save", "POST /api/views"],
      ["view rm", "DELETE /api/views/:view"],
      ["view move", "POST /api/views/:view/position"],
      // Only undo makes it, from view.rm's event.
      [null, null],
    ]);
    const move = matchRoute("POST", "/api/views/%233/position")!;
    expect(httpArgs(move.verb, { params: move.params, query: {}, body: { to: 2 } })).toEqual({ view: "#3", to: 2 });
  });
});

// ── The S4-B review (impl/review-s4b-gemini.txt #7) ─────────────────────────

describe("a view's undo after a later change to it is refused (review #7)", () => {
  const refusedCode = async (p: Promise<unknown>) => ((await p.then(() => null, (e: unknown) => e)) as DevhqError | null)?.code;

  test("a save over it, undone after a second save over it, is refused and the second stays", async () => {
    const first = await call("view.save", { name: "In review", query: "status=inbox", view: "In review" });
    await call("view.save", { name: "In review", query: "status=blocked", view: "In review" });
    expect(await refusedCode(call("undo", { event: first.event }))).toBe("VIEW_CHANGED");
    expect((await list()).find((v) => v.name === "In review")!.query).toBe("status=blocked");
  });

  test("a new view's undo, once he changed it, is refused: it isn't removed with his change", async () => {
    const made = await call("view.save", { name: "Mine", query: "status=inbox" });
    await call("view.save", { name: "Mine", query: "status=refined", view: "Mine" });
    expect(await refusedCode(call("undo", { event: made.event }))).toBe("VIEW_CHANGED");
    expect((await list()).map((v) => v.name)).toContain("Mine");
  });

  test("a move's undo after a later move of it, and a restore's undo after a change, are refused", async () => {
    const moved = await call("view.move", { view: "Blocked", to: 1 });
    await call("view.move", { view: "Blocked", to: 3 });
    expect(await refusedCode(call("undo", { event: moved.event }))).toBe("VIEW_CHANGED");
    const gone = await call("view.rm", { view: "Ready to start" });
    const back = await call("undo", { event: gone.event });
    await call("view.save", { name: "Ready to start", query: "status=refined&agent=none", view: "Ready to start" });
    expect(await refusedCode(call("undo", { event: (back.result as VerbResult).event }))).toBe("VIEW_CHANGED");
    expect((await list()).map((v) => v.name)).toContain("Ready to start");
  });
});
