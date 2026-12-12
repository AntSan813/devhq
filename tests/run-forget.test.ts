import { afterEach, describe, expect, test } from "bun:test";
import { join } from "path";
import { resetDbPath, setDbPath } from "../src/core/db";
import { eventsOfTicket } from "../src/core/ledger/events";
import { createRun, FORGOTTEN, getRun } from "../src/core/ledger/runs";
import { createTicket } from "../src/core/tickets";
import { verbNamed } from "../src/core/verbs";
import { setupE2E, stripAnsi, type E2E } from "./e2e-helpers";
import { cleanupTmpDirs } from "./helpers";
import { makeStandins } from "./standins";

afterEach(() => {
  resetDbPath();
  cleanupTmpDirs();
});

function inLedger<T>(e: E2E, fn: () => T): T {
  setDbPath(join(e.home, ".devhq", "devhq.db"));
  try {
    return fn();
  } finally {
    resetDbPath();
  }
}

const lastLine = (out: string) => JSON.parse(out.trim().split("\n").at(-1)!);

describe("devhq run forget", () => {
  test("ends a live run as lost only with --yes, stops nothing, and says where its terminal may still run", () => {
    const e = setupE2E();
    const standins = makeStandins({ hc: {} });
    const { ticket, run } = inLedger(e, () => {
      const ticket = createTicket({ project: "app", title: "Aging report" });
      const run = createRun({
        ticket_id: ticket.id,
        project: "app",
        folder: "/w/aging",
        harness: "claude",
        machine: "win-desk",
        terminal_backend: "hc",
        terminal_id: "t5",
        trust: "ask",
        started_by: "you",
      });
      return { ticket, run };
    });
    const forget = (...extra: string[]) => e.run(["run", "forget", String(run.id), ...extra], { env: standins.env });

    const asked = forget("--json");
    expect(asked.status).not.toBe(0);
    expect(lastLine(asked.stdout)).toMatchObject({ ok: false, error: { code: "CONFIRM_NEEDED" } });
    expect(inLedger(e, () => getRun(run.id)!.ended_at)).toBeNull();

    const done = forget("--yes", "--json");
    expect(done.status).toBe(0);
    expect(lastLine(done.stdout)).toMatchObject({
      ok: true,
      forgotten: true,
      ticket: ticket.slug,
      machine: "win-desk",
      terminal: "win-desk/t5",
      kill: ["hc", "kill", "win-desk/t5"],
      run: { id: run.id, end_reason: "lost" },
    });
    expect(stripAnsi(done.stderr)).toContain("Its terminal may still be running on win-desk: devhq stopped nothing. To stop it there, Herdr's command: hc kill win-desk/t5");
    const ended = inLedger(e, () => eventsOfTicket(ticket.id).filter((ev) => ev.kind === "run.ended"));
    expect(ended.map((ev) => [ev.run_id, JSON.parse(ev.data!)])).toEqual([[run.id, { reason: "lost", why: FORGOTTEN }]]);
    // It asked hc nothing, and so killed nothing.
    expect(standins.calls("hc")).toEqual([]);

    const again = forget("--yes");
    expect(again.status).toBe(0);
    expect(stripAnsi(again.stdout)).toContain(`Nothing to forget: run #${run.id}, claude on ${ticket.slug} already ended (lost)`);
    expect(inLedger(e, () => eventsOfTicket(ticket.id).filter((ev) => ev.kind === "run.ended")).length).toBe(1);
  });

  test("a run devhq never learned the terminal of has no kill line; a run there isn't is refused", () => {
    const e = setupE2E();
    const run = inLedger(e, () => {
      const ticket = createTicket({ project: "app", title: "Half started" });
      return createRun({ ticket_id: ticket.id, project: "app", folder: "/w/half", harness: "codex", terminal_backend: "hc", trust: "ask", started_by: "you" });
    });
    const done = e.run(["run", "forget", String(run.id), "--yes"]);
    expect(done.status).toBe(0);
    expect(stripAnsi(done.stdout)).toContain("devhq stopped nothing, and never learned where it is.");
    const missing = e.run(["run", "forget", "999", "--yes", "--json"]);
    expect(lastLine(missing.stdout)).toMatchObject({ ok: false, error: { code: "RUN_NOT_FOUND" } });
  });

  test("is the command line's alone: no page or API route offers it", () => {
    expect(verbNamed("run.forget").http).toBeNull();
  });
});
