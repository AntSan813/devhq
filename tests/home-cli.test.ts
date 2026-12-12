import { afterEach, describe, expect, test } from "bun:test";
import { join } from "path";
import { resetDbPath, setDbPath } from "../src/core/db";
import { createRun } from "../src/core/ledger/runs";
import { registerProject } from "../src/core/registry";
import { createTicket } from "../src/core/tickets";
import { resetUserConfigPath, setUserConfigPath } from "../src/core/user-config";
import { setupE2E, stripAnsi, type E2E } from "./e2e-helpers";
import { cleanupTmpDirs } from "./helpers";
import { makeStandins } from "./standins";
import { blankTerminal, type HcState } from "./standins/hc";
import { writeState } from "./standins/lib";

afterEach(() => {
  resetDbPath();
  resetUserConfigPath();
  cleanupTmpDirs();
});

function inLedger<T>(e: E2E, fn: () => T): T {
  setDbPath(join(e.home, ".devhq", "devhq.db"));
  setUserConfigPath(join(e.home, ".devhq", "config.yaml"));
  try {
    return fn();
  } finally {
    resetDbPath();
    resetUserConfigPath();
  }
}

function jsonLine(r: { stdout: string }): Record<string, any> {
  const lines = r.stdout.split("\n").filter((l) => l !== "");
  expect(lines).toHaveLength(1);
  return JSON.parse(lines[0]);
}

/** A devhq home with one ticket whose run (launch L1) is t1, blocked on a Bash command, and a session started by hand in t2. */
function deckRig() {
  const e = setupE2E();
  const ticket = inLedger(e, () => {
    registerProject("app", "/repos/app");
    const t = createTicket({ project: "app", title: "Aging report importer" });
    createRun({ ticket_id: t.id, project: "app", folder: "/ws/app/aging", harness: "claude", terminal_backend: "hc", terminal_id: "t1", launch_id: "L1", trust: "ask", started_by: "you" });
    return t;
  });
  const now = Date.now();
  const standins = makeStandins({ hc: {} });
  // The core as it stands, with the screen t1 shows.
  const state: HcState = {
    next: 3,
    seq: 1000,
    terminals: [
      {
        ...blankTerminal("t1", ["claude"], "/ws/app/aging", now, 20001),
        labels: { "devhq.run": "L1", where: "Projects / payroll-api" },
        status: { state: "blocked", app: "claude-code", kind: "permission", msg: "approve Bash: psql $DEV_DATABASE_URL -f m.sql" },
        status_ms: now - 3 * 60_000,
        turn: 12,
      },
      { ...blankTerminal("t2", ["claude"], "/home/me/projects/docs-site", now, 20002), status: { state: "working", app: "claude-code" }, status_ms: now - 9 * 60_000 },
    ],
    screens: { t1: "Do you want to proceed?\n❯ 1. Yes\n" },
    log: [],
  };
  writeState("hc", state, standins.dir);
  return { e, ticket, standins };
}

describe("bare devhq: the home text (design 02 §5.2, adapted)", () => {
  test("waiting cards with the fact quoted and where its chat is, sailing and anchored, and no reply hints", () => {
    const { e, ticket, standins } = deckRig();
    const r = e.run([], { env: standins.env });
    expect(r.status).toBe(0);
    const out = stripAnsi(r.stdout);
    expect(out).toMatch(/^devhq · \w{3} \d{1,2} \w{3} \d\d:\d\d · /);
    expect(out).toContain("WAITING ON YOU  1");
    expect(out).toMatch(new RegExp(`  blocked   ${ticket.slug}\\s+Aging report importer\\s+claude · \\S+\\s+3 min`));
    expect(out).toContain("            Wants to run: psql $DEV_DATABASE_URL -f m.sql");
    expect(out).toContain(`            devhq open ${ticket.slug}   Herdr · `);
    expect(out).toContain("SAILING   1   claude docs-site");
    expect(out).toContain("ANCHORED  0");
    expect(out).toContain("LOGBOOK  since yesterday");
    // Nothing that would reply to an agent (design §7: no verb sends text to a session).
    expect(out).not.toMatch(/devhq (answer|say)\b|--allow|--deny/);
  });

  test("--json is exactly one line with the Deck and the logbook; the text goes to stderr", () => {
    const { e, standins } = deckRig();
    const r = e.run(["--json"], { env: standins.env });
    const home = jsonLine(r);
    expect(home).toMatchObject({ ok: true, counts: { waiting: 1, sailing: 1, anchored: 0 }, shown: [{ kind: "blocked" }], logbook: { range: "since-yesterday" } });
    expect(stripAnsi(r.stderr)).toContain("WAITING ON YOU  1");
    expect(jsonLine(e.run(["--range", "this-week", "--json"], { env: standins.env })).logbook.range).toBe("this-week");
    expect(jsonLine(e.run(["--range", "forever", "--json"], { env: standins.env }))).toMatchObject({ ok: false, error: { code: "USAGE" } });
  });

  test("an hc that can't answer is out of reach, never no agents (ui-spec 1.4)", () => {
    const e = setupE2E();
    const standins = makeStandins({ hc: { fail: { kind: "unavailable", message: "the core isn't answering" } } });
    const out = stripAnsi(e.run([], { env: standins.env }).stdout);
    expect(out).toMatch(/OUT OF REACH  \S+  Herdr's hc events failed: the core isn't answering/);
  });

  test("help is still devhq help", () => {
    const e = setupE2E();
    const out = stripAnsi(e.run(["help"]).stdout);
    expect(out).toContain("Usage: devhq <command> [args]");
    expect(out).toContain("peek <target> [--lines n]");
  });
});

describe("devhq open, peek, adopt, seen", () => {
  test("open prints where the chat is", () => {
    const { e, ticket, standins } = deckRig();
    const out = stripAnsi(e.run(["open", ticket.slug], { env: standins.env }).stdout);
    expect(out).toMatch(/^Herdr · \S+ › Projects › payroll-api\n/);
    expect(out).toContain("devhq found no chat link for this session. At a desk · Herdr's command: hc attach t1");
    expect(jsonLine(e.run(["open", "t2", "--json"], { env: standins.env })).chat).toMatchObject({ kind: "none", attach: ["hc", "attach", "t2"] });
  });

  test("peek reads the screen, names it a reading, and sends nothing", () => {
    const { e, ticket, standins } = deckRig();
    const r = e.run(["peek", ticket.slug, "--lines", "40"], { env: standins.env });
    expect(r.status).toBe(0);
    const out = stripAnsi(r.stdout);
    expect(out).toMatch(/^Blocked on you · claude · \S+ · turn 12 · for 3 min\n/);
    expect(out).toContain("What it's waiting for\n  Wants to run: psql $DEV_DATABASE_URL -f m.sql\n  approve Bash: psql $DEV_DATABASE_URL -f m.sql");
    expect(out).toMatch(/Screen · t1 · read \d\d:\d\d:\d\d\nDo you want to proceed\?\n❯ 1\. Yes\nA reading, not a terminal\. Nothing typed here reaches the agent\./);
    const hc = standins.calls("hc").map((c) => c.argv[0]);
    expect(hc).toContain("read");
    expect(hc.filter((v) => ["send", "interrupt", "kill", "run"].includes(v))).toEqual([]);
  });

  test("adopt makes the hand-started session a run; seen marks it, and seen undo takes it back", () => {
    const { e, standins } = deckRig();
    const other = inLedger(e, () => createTicket({ project: "app", title: "DocsSite alt text" }));
    const adopted = e.run(["adopt", "t2", other.slug], { env: standins.env });
    expect(adopted.status).toBe(0);
    expect(stripAnsi(adopted.stdout)).toMatch(new RegExp(`Adopted t2 on \\S+ as run #2: claude on ${other.slug}\\.`));
    const again = jsonLine(e.run(["adopt", "t2", other.slug, "--json"], { env: standins.env }));
    expect(again).toMatchObject({ ok: false, error: { code: "RUN_CLAIMED" } });

    const seen = jsonLine(e.run(["seen", other.slug, "--json"], { env: standins.env }));
    expect(seen).toMatchObject({ ok: true, ticket: other.slug, run: 2, undo: { verb: "seen.undo" } });
    const undone = stripAnsi(e.run(["seen", "undo", String(seen.event)], { env: standins.env }).stdout);
    expect(undone).toContain("Took back the seen mark.");
  });

  test("usage errors name the verb's usage", () => {
    const e = setupE2E();
    expect(stripAnsi(e.run(["peek"]).stderr)).toContain("Missing <ticket|run|terminal>.\n\nUsage: devhq peek <ticket|run|terminal> [--lines <n>] [--json]");
    expect(stripAnsi(e.run(["adopt", "t2"]).stderr)).toContain("Name the ticket to put it on, or make one with --title and --project, but not both.");
    expect(stripAnsi(e.run(["view"]).stdout)).toContain("Usage: devhq view <subcommand>");
    // Voyages folded into projects (acme-225): their group is no command now.
    const gone = e.run(["voyage"]);
    expect([gone.status, stripAnsi(gone.stderr)]).toEqual([1, expect.stringContaining("Unknown command: voyage")]);
  });
});
