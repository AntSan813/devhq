import { afterEach, describe, expect, test } from "bun:test";
import { writeFileSync } from "fs";
import { join } from "path";
import { HARNESS, type Harness } from "../src/core/agents/harness";
import { claudeUsage } from "../src/core/agents/usage";
import { formatWhen } from "../src/core/when";
import { gauge } from "../src/web/parts";
import { cleanupTmpDirs, tmpDir } from "./helpers";
import { deck } from "../src/core/needs";
import { fuelHarnesses, fuelWordsOf, gaugeOf, gaugesFor, glanceGauges, isHigh, readFuel, type FuelReading } from "../src/core/fuel";
import { peekOf } from "../src/core/peek";
import { sessionsOf } from "../src/core/sessions";
import { claudeTerminal, facts, listed, minutesAgo, NOW, terminal } from "./deck-fixtures";

const MIN = 60_000;
const reading = (five: number | null, week: number | null, at = minutesAgo(2)): FuelReading["reading"] => ({
  fiveHour: five === null ? null : { usedPct: five, resetsAt: NOW + 72 * MIN },
  week: week === null ? null : { usedPct: week, resetsAt: NOW + 3 * 24 * 60 * MIN },
  at,
});

describe("fuel's gauges (ui-spec 2.1, 2.6, F9)", () => {
  test("claude, codex and agy keep a usage store (agy's by `agy usage`, acme-221): pi has no fuel, absent rather than unknown", () => {
    expect(fuelHarnesses()).toEqual(["claude", "codex", "agy"]);
    const readings: FuelReading[] = [{ harness: "claude", reading: reading(62, 31) }, { harness: "codex", reading: null }];
    expect(gaugeOf(readings, "pi", NOW)).toBeNull();
    expect(gaugeOf(readings, "claude", NOW)).toEqual({ harness: "claude", fiveHour: { usedPct: 62, resetsAt: NOW + 72 * MIN }, week: { usedPct: 31, resetsAt: NOW + 3 * 24 * 60 * MIN }, known: true, readAt: minutesAgo(2) });
    expect(gaugeOf(readings, "codex", NOW)).toEqual({ harness: "codex", fiveHour: null, week: null, known: false, readAt: null });
    expect(gaugesFor(readings, ["pi", "codex", "claude", "claude"], NOW).map((g) => g.harness)).toEqual(["claude", "codex"]);
  });

  test("in words: each window's share and the time to its reset; unknown is the word, never zero; a window that reset since is unknown again", () => {
    const g = gaugeOf([{ harness: "claude", reading: reading(62, 31) }], "claude", NOW)!;
    expect(fuelWordsOf(g, NOW)).toBe("62% of 5 h, resets in 1 h 12 · 31% of the week, resets in 3 d");
    expect(fuelWordsOf(gaugeOf([{ harness: "codex", reading: reading(null, 8) }], "codex", NOW)!, NOW)).toBe("8% of the week, resets in 3 d");
    expect(fuelWordsOf(gaugeOf([{ harness: "codex", reading: null }], "codex", NOW)!, NOW)).toBe("unknown");
    const later = NOW + 80 * MIN;
    expect(gaugeOf([{ harness: "claude", reading: reading(62, null) }], "claude", later)).toMatchObject({ known: false });
  });

  test("high at 80% of either window", () => {
    expect(isHigh(gaugeOf([{ harness: "claude", reading: reading(80, 10) }], "claude", NOW)!)).toBe(true);
    expect(isHigh(gaugeOf([{ harness: "claude", reading: reading(40, 91) }], "claude", NOW)!)).toBe(true);
    expect(isHigh(gaugeOf([{ harness: "claude", reading: reading(79, 10) }], "claude", NOW)!)).toBe(false);
  });

  test("the Glance: one figure per harness, the tighter of its two windows, its number alone bold above 80% (2.1, M2)", () => {
    const glance = (five: number | null, week: number | null) =>
      gauge(gaugeOf([{ harness: "claude", reading: reading(five, week) }], "claude", NOW)!, NOW, { glance: true }).text;
    expect(glance(86, 41)).toBe('<span class="gauge high" style="--v:86%"><i aria-hidden="true"></i><span>claude <b>86%</b> 5h</span></span>');
    expect(glance(40, 91)).toBe('<span class="gauge high" style="--v:91%"><i aria-hidden="true"></i><span>claude <b>91%</b> wk</span></span>');
    expect(glance(62, 31)).toBe('<span class="gauge" style="--v:62%"><i aria-hidden="true"></i><span>claude 62% 5h</span></span>');
    expect(glance(null, 8)).toContain("<span>claude 8% wk</span>");
    // A tie is the 5-hour window's; no reset time, no harness name in bold, nothing else bold.
    expect(glance(50, 50)).toContain("<span>claude 50% 5h</span>");
    expect(glance(86, 41)).not.toContain("resets");
    const unknown = gauge(gaugeOf([{ harness: "codex", reading: null }], "codex", NOW)!, NOW, { glance: true }).text;
    expect(unknown).toMatch(/<span>codex <span class="unknown" title="[^"]+">unknown<\/span><\/span>/);
  });

  test("Peek: both windows and when each resets, each number bold only where it is high; the track filled to the tighter", () => {
    const peek = gauge(gaugeOf([{ harness: "claude", reading: reading(40, 91) }], "claude", NOW)!, NOW, { glance: false }).text;
    expect(peek).toBe('<span class="gauge high" style="--v:91%"><i aria-hidden="true"></i><span>40% of 5 h, resets in 1 h 12 · <b>91%</b> of the week, resets in 3 d</span></span>');
  });

  test("readFuel reads each store once, and one that fails is unknown", async () => {
    const asked: string[] = [];
    const fake = (id: string, usage?: () => Promise<FuelReading["reading"]>) => ({ ...HARNESS[id as "claude"], usage: usage && (() => (asked.push(id), usage())) }) as Harness;
    const table = {
      claude: fake("claude", async () => reading(5, 6)),
      codex: fake("codex", () => Promise.reject(new Error("unreadable"))),
      pi: fake("pi"),
      agy: fake("agy", async () => null),
    };
    expect(await readFuel(table)).toEqual([
      { harness: "claude", reading: reading(5, 6) },
      { harness: "codex", reading: null },
      { harness: "agy", reading: null },
    ]);
    expect(asked).toEqual(["claude", "codex", "agy"]);
  });
});

describe("a reading too old to tell (review s2f #7)", () => {
  afterEach(cleanupTmpDirs);
  const HOUR = 60 * MIN;
  const DAY = 24 * HOUR;

  test("a 30-day-old Claude cache with no reset time reads unknown, with when it was last read, never its old share", async () => {
    const home = tmpDir();
    const at = NOW - 30 * DAY;
    const utilization = { five_hour: { utilization: 12, resets_at: null }, seven_day: { utilization: 40, resets_at: null } };
    writeFileSync(join(home, ".claude.json"), JSON.stringify({ cachedUsageUtilization: { fetchedAtMs: at, utilization } }));
    const readings: FuelReading[] = [{ harness: "claude", reading: await claudeUsage({ home, env: {}, now: NOW }) }];
    const g = gaugeOf(readings, "claude", NOW)!;
    expect(g).toEqual({ harness: "claude", fiveHour: null, week: null, known: false, readAt: at });
    expect(fuelWordsOf(g, NOW)).toBe(`unknown (last read ${formatWhen(at, NOW)})`);
    const html = gauge(g, NOW, { glance: false }).text;
    expect(html).toContain(`unknown (last read ${formatWhen(at, NOW)})`);
    expect(html).not.toContain("12%");
  });

  test("each window is told for so long after its store measured it, whether or not its reset is known: 6 h for the 5-hour window, 2 days for the week", () => {
    const measured = (ago: number, resetsAt: number | null) => [
      { harness: "claude" as const, reading: { fiveHour: { usedPct: 62, resetsAt }, week: { usedPct: 31, resetsAt }, at: NOW - ago } },
    ];
    for (const resetsAt of [null, NOW + 3 * DAY]) {
      expect(gaugeOf(measured(6 * HOUR, resetsAt), "claude", NOW)).toMatchObject({ fiveHour: { usedPct: 62 }, week: { usedPct: 31 }, known: true });
      // The 5-hour window's share is old news; the week's still stands.
      const later = gaugeOf(measured(6 * HOUR + MIN, resetsAt), "claude", NOW)!;
      expect(later).toMatchObject({ fiveHour: null, week: { usedPct: 31 }, known: true });
      expect(fuelWordsOf(later, NOW)).toStartWith("31% of the week");
      expect(gaugeOf(measured(2 * DAY + MIN, resetsAt), "claude", NOW)).toMatchObject({ fiveHour: null, week: null, known: false, readAt: NOW - 2 * DAY - MIN });
    }
  });
});

describe("where fuel shows", () => {
  const readings: FuelReading[] = [{ harness: "claude", reading: reading(62, 31) }, { harness: "codex", reading: null }];

  test("the Deck: one gauge per harness freshly read, once each, running or not; none for pi; an unknown one never, even while it runs (acme-221)", () => {
    const f = facts({
      fuel: readings,
      terminals: [
        listed(claudeTerminal({ id: "t1", status: "working", cwd: "/a" })),
        listed(claudeTerminal({ id: "t2", status: "idle", cwd: "/b" })),
        listed(terminal({ id: "t3", cwd: "/c", foreground: { name: "pi", argv: ["pi"] } })),
      ],
    });
    expect(deck(f).fuel.map((g) => [g.harness, g.known])).toEqual([["claude", true]]);
    // Claude's fresh reading shows with nothing running; codex's unread store doesn't, a codex session running or not.
    expect(deck(facts({ fuel: readings })).fuel.map((g) => [g.harness, g.known])).toEqual([["claude", true]]);
    const withCodex = facts({ fuel: readings, terminals: [listed(terminal({ id: "t4", cwd: "/d", foreground: { name: "codex", argv: ["codex"] } }))] });
    expect(deck(withCodex).fuel.map((g) => g.harness)).toEqual(["claude"]);
  });

  test("glanceGauges: the known ones alone, in the table's order, each once; a stale one is off the rail as an unread one is", () => {
    const fresh: FuelReading[] = [
      { harness: "agy", reading: reading(12, 32) },
      { harness: "codex", reading: reading(21, 40) },
      { harness: "claude", reading: reading(90, 50, NOW - 3 * 24 * 60 * MIN) },
    ];
    expect(glanceGauges(fresh, NOW).map((g) => g.harness)).toEqual(["codex", "agy"]);
    expect(glanceGauges([{ harness: "claude", reading: null }], NOW)).toEqual([]);
  });

  test("Peek: its harness's gauge while it runs; none for a harness with no store, nor once it has ended", () => {
    const f = facts({
      fuel: readings,
      terminals: [listed(claudeTerminal({ id: "t1", status: "working", cwd: "/a" })), listed(terminal({ id: "t3", cwd: "/c", foreground: { name: "pi", argv: ["pi"] } }))],
    });
    expect(peekOf(f, sessionsOf(f), "t1").peek.fuel).toMatchObject({ harness: "claude", known: true });
    expect(peekOf(f, sessionsOf(f), "t3").peek.fuel).toBeNull();
  });
});
