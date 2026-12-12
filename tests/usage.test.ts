/**
 * Fuel (agents/usage.ts). Every fixture here is written by hand in the
 * shapes the stores have (described in usage.ts), never copied from a
 * real machine.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, utimesSync, writeFileSync } from "fs";
import { join } from "path";
import {
  AGY_USAGE_TTL_MS,
  agyUsage,
  asOf,
  claudeUsage,
  FRESH_FOR_MS,
  codexUsage,
  forgetAgyUsage,
  parseAgyUsage,
  parseClaudeUsage,
  parseCodexLine,
  recentRollouts,
} from "../src/core/agents/usage";
import type { BoundedResult } from "../src/core/run-bounded";
import { cleanupTmpDirs, tmpDir } from "./helpers";

afterEach(cleanupTmpDirs);

const NOW = Date.parse("2026-11-25T12:00:00Z");
const MIN = 60_000;

/** A Claude config as Claude Code writes it, with only the parts usage reads. */
const claudeConfig = (utilization: Record<string, unknown>, over: Record<string, unknown> = {}) => ({
  numStartups: 12,
  oauthAccount: { accountUuid: "acct-1", emailAddress: "someone@example.com" },
  cachedUsageUtilization: { fetchedAtMs: NOW - 4 * MIN, accountUuid: "acct-1", utilization },
  ...over,
});

const window = (utilization: number, resets: string | null) => ({
  utilization,
  resets_at: resets,
  limit_dollars: null,
  used_dollars: null,
});

describe("Claude: the usage Claude Code caches in ~/.claude.json", () => {
  test("both windows, as shares with their reset times", () => {
    const got = parseClaudeUsage(
      claudeConfig({
        five_hour: window(41, "2026-11-25T14:00:00.000000+00:00"),
        seven_day: window(33, "2026-11-29T11:00:00.000000+00:00"),
        seven_day_opus: null,
        extra_usage: { is_enabled: false, utilization: 0 },
      }),
    );
    expect(got).toEqual({
      fiveHour: { usedPct: 41, resetsAt: Date.parse("2026-11-25T14:00:00Z") },
      week: { usedPct: 33, resetsAt: Date.parse("2026-11-29T11:00:00Z") },
      at: NOW - 4 * MIN,
    });
  });

  test("a plan with no 5-hour window says so: null there, not 0", () => {
    const got = parseClaudeUsage(claudeConfig({ five_hour: null, seven_day: window(33, "2026-11-29T11:00:00Z") }));
    expect(got?.fiveHour).toBeNull();
    expect(got?.week?.usedPct).toBe(33);
  });

  test("unknown is null, never zero: no cache, another account's cache, no windows, a changed shape", () => {
    const fine = { five_hour: window(10, null), seven_day: window(20, null) };
    expect(parseClaudeUsage({ numStartups: 3 })).toBeNull();
    expect(parseClaudeUsage(claudeConfig(fine, { oauthAccount: { accountUuid: "acct-2" } }))).toBeNull();
    expect(parseClaudeUsage(claudeConfig({ five_hour: null, seven_day: null }))).toBeNull();
    expect(parseClaudeUsage(claudeConfig({ five_hour: { utilization: "41%" }, seven_day: { percent: 20 } }))).toBeNull();
    expect(parseClaudeUsage({ cachedUsageUtilization: { utilization: fine } })).toBeNull();
    expect(parseClaudeUsage(null)).toBeNull();
  });

  test("a share outside 0–100 is clamped, and a reset that isn't a date is unknown", () => {
    const got = parseClaudeUsage(claudeConfig({ five_hour: window(140, "soon"), seven_day: window(-3, null) }));
    expect(got?.fiveHour).toEqual({ usedPct: 100, resetsAt: null });
    expect(got?.week).toEqual({ usedPct: 0, resetsAt: null });
  });

  test("read from the account's home, or CLAUDE_CONFIG_DIR, at a given time", async () => {
    const home = tmpDir();
    const util = { five_hour: window(41, "2026-11-25T14:00:00Z"), seven_day: window(33, "2026-11-29T11:00:00Z") };
    writeFileSync(join(home, ".claude.json"), JSON.stringify(claudeConfig(util)));
    expect((await claudeUsage({ home, env: {}, now: NOW }))?.fiveHour?.usedPct).toBe(41);

    const dir = tmpDir();
    writeFileSync(join(dir, ".claude.json"), JSON.stringify(claudeConfig({ ...util, five_hour: window(7, "2026-11-25T14:00:00Z") })));
    expect((await claudeUsage({ home, env: { CLAUDE_CONFIG_DIR: dir }, now: NOW }))?.fiveHour?.usedPct).toBe(7);

    // The reader gives what the store holds; asOf what of it stands. After the 5-hour reset that window is unknown again; the week still stands.
    const read = await claudeUsage({ home, env: {}, now: NOW });
    const later = asOf(read, Date.parse("2026-11-25T15:00:00Z"));
    expect(later?.fiveHour).toBeNull();
    expect(later?.week?.usedPct).toBe(33);
    // After both, there is nothing to say.
    expect(asOf(read, Date.parse("2026-12-01T00:00:00Z"))).toBeNull();
  });

  test("no config, or one caught half-written, is unknown", async () => {
    const home = tmpDir();
    expect(await claudeUsage({ home, env: {}, now: NOW })).toBeNull();
    writeFileSync(join(home, ".claude.json"), '{"cachedUsageUtilization": {"fetched');
    expect(await claudeUsage({ home, env: {}, now: NOW })).toBeNull();
  });
});

/** One rollout line as Codex writes it with a turn's token count, for one of its limits (`limit_id`). */
const tokenCount = (at: string, primary: unknown, secondary: unknown, limitId: string | null = "codex") =>
  JSON.stringify({
    timestamp: at,
    type: "event_msg",
    payload: {
      type: "token_count",
      info: { total_token_usage: { input_tokens: 1200, output_tokens: 300 } },
      rate_limits: { ...(limitId === null ? {} : { limit_id: limitId }), primary, secondary, plan_type: "plus" },
    },
  });

describe("Codex: the rate limits in its session files", () => {
  test("each window is placed by its length", () => {
    const resets = Date.parse("2026-11-28T00:00:00Z") / 1000;
    const got = parseCodexLine(
      tokenCount(
        "2026-11-25T11:50:00.000Z",
        { used_percent: 12.5, window_minutes: 300, resets_at: resets - 3600 * 60 },
        { used_percent: 67, window_minutes: 10080, resets_at: resets },
      ),
    );
    expect(got).toEqual({
      fiveHour: { usedPct: 12.5, resetsAt: (resets - 3600 * 60) * 1000 },
      week: { usedPct: 67, resetsAt: resets * 1000 },
      at: Date.parse("2026-11-25T11:50:00Z"),
    });
  });

  test("a weekly-only plan puts its one window in the week, wherever Codex slots it", () => {
    const got = parseCodexLine(tokenCount("2026-11-25T11:50:00Z", { used_percent: 67, window_minutes: 10080, resets_at: 1795661879 }, null));
    expect(got?.fiveHour).toBeNull();
    expect(got?.week).toEqual({ usedPct: 67, resetsAt: 1795661879000 });
  });

  test("an older Codex: no window length, a reset in seconds from the turn", () => {
    const got = parseCodexLine(
      tokenCount("2026-11-25T11:00:00Z", { used_percent: 30, resets_in_seconds: 600 }, { used_percent: 5, resets_in_seconds: 86400 }),
    );
    expect(got?.fiveHour).toEqual({ usedPct: 30, resetsAt: Date.parse("2026-11-25T11:10:00Z") });
    expect(got?.week).toEqual({ usedPct: 5, resetsAt: Date.parse("2026-11-26T11:00:00Z") });
  });

  test("only the codex limit is its fuel: another limit's line says nothing, and buckets never mix (review s2a #10)", () => {
    const five = (used: number) => ({ used_percent: used, window_minutes: 300, resets_at: 1795661879 });
    expect(parseCodexLine(tokenCount("2026-11-25T11:00:00Z", five(10), null, "codex_other"))).toBeNull();
    // An older Codex, with one limit and no id for it: that one.
    expect(parseCodexLine(tokenCount("2026-11-25T11:00:00Z", five(30), null, null))?.fiveHour?.usedPct).toBe(30);
  });

  test("a codex reading then another limit's: the codex one stands (review s2a #10)", async () => {
    const home = tmpDir();
    const five = (used: number) => ({ used_percent: used, window_minutes: 300, resets_at: Date.parse("2026-11-25T14:00:00Z") / 1000 });
    writeRollout(home, "2026-11-25", "mixed", [tokenCount("2026-11-25T11:40:00Z", five(90), null), tokenCount("2026-11-25T11:41:00Z", five(10), null, "codex_other")], NOW - MIN);
    const got = await codexUsage({ home, env: {}, now: NOW });
    expect(got?.fiveHour?.usedPct).toBe(90);
    expect(got?.at).toBe(Date.parse("2026-11-25T11:40:00Z"));
  });

  test("the newest measurement wins, not the file written last (review s2a #11)", async () => {
    const home = tmpDir();
    const five = (used: number) => ({ used_percent: used, window_minutes: 300, resets_at: Date.parse("2026-11-25T16:00:00Z") / 1000 });
    const message = JSON.stringify({ timestamp: "2026-11-25T12:04:00Z", type: "response_item", payload: { type: "message" } });
    // A measured 10% at 12:00, then wrote an unrelated line at 12:04; B measured 90% at 12:03.
    writeRollout(home, "2026-11-25", "a", [tokenCount("2026-11-25T12:00:00Z", five(10), null), message], Date.parse("2026-11-25T12:04:00Z"));
    writeRollout(home, "2026-11-25", "b", [tokenCount("2026-11-25T12:03:00Z", five(90), null)], Date.parse("2026-11-25T12:03:00Z"));
    const got = await codexUsage({ home, env: {}, now: Date.parse("2026-11-25T12:05:00Z") });
    expect(got?.fiveHour?.usedPct).toBe(90);
    expect(got?.at).toBe(Date.parse("2026-11-25T12:03:00Z"));
  });

  test("other lines, and token counts without limits, say nothing", () => {
    expect(parseCodexLine(JSON.stringify({ timestamp: "2026-11-25T11:00:00Z", type: "response_item", payload: { type: "message" } }))).toBeNull();
    expect(parseCodexLine(tokenCount("2026-11-25T11:00:00Z", null, null))).toBeNull();
    expect(parseCodexLine(JSON.stringify({ type: "event_msg", payload: { type: "token_count", rate_limits: null } }))).toBeNull();
    expect(parseCodexLine("not json")).toBeNull();
    // A window of a length devhq doesn't know is no window of its.
    expect(parseCodexLine(tokenCount("2026-11-25T11:00:00Z", { used_percent: 9, window_minutes: 60 }, null))).toBeNull();
  });

  function writeRollout(home: string, day: string, name: string, lines: string[], mtime: number): string {
    const [y, m, d] = day.split("-");
    const dir = join(home, ".codex", "sessions", y, m, d);
    mkdirSync(dir, { recursive: true });
    const path = join(dir, `rollout-${day}T10-00-00-${name}.jsonl`);
    writeFileSync(path, lines.join("\n") + "\n");
    utimesSync(path, mtime / 1000, mtime / 1000);
    return path;
  }

  test("the newest reading of the most recently written session, a fresh session without one skipped", async () => {
    const home = tmpDir();
    const week = (pctUsed: number) => ({ used_percent: pctUsed, window_minutes: 10080, resets_at: Date.parse("2026-11-29T00:00:00Z") / 1000 });
    const meta = JSON.stringify({ timestamp: "2026-11-25T11:00:00Z", type: "session_meta", payload: { id: "x" } });
    // Started days ago but written to last: its newest line wins over a newer-named file.
    writeRollout(home, "2026-11-22", "old-but-live", [meta, tokenCount("2026-11-25T11:40:00Z", null, week(70)), tokenCount("2026-11-25T11:45:00Z", null, week(71))], NOW - 1 * MIN);
    writeRollout(home, "2026-11-25", "earlier", [meta, tokenCount("2026-11-25T09:00:00Z", null, week(60))], NOW - 120 * MIN);
    writeRollout(home, "2026-11-25", "fresh", [meta], NOW);
    // Outside the days looked at.
    writeRollout(home, "2026-10-01", "ancient", [tokenCount("2026-10-01T00:00:00Z", null, week(99))], NOW + MIN);

    expect(recentRollouts(join(home, ".codex", "sessions"), NOW).map((f) => f.path.split("-").at(-1))).toEqual([
      "fresh.jsonl",
      "live.jsonl",
      "earlier.jsonl",
    ]);
    const got = await codexUsage({ home, env: {}, now: NOW });
    expect(got?.week?.usedPct).toBe(71);
    expect(got?.at).toBe(Date.parse("2026-11-25T11:45:00Z"));

    const elsewhere = tmpDir();
    writeRollout(elsewhere, "2026-11-25", "x", [tokenCount("2026-11-25T11:00:00Z", null, week(5))], NOW);
    expect((await codexUsage({ home, env: { CODEX_HOME: join(elsewhere, ".codex") }, now: NOW }))?.week?.usedPct).toBe(5);
  });

  test("no sessions is unknown", async () => {
    expect(await codexUsage({ home: tmpDir(), env: {}, now: NOW })).toBeNull();
  });
});

/** `agy usage --json`'s answer as agy prints it: the parts usage reads, and some it doesn't. */
const agyAnswer = (groups: unknown, over: Record<string, unknown> = {}) => ({
  conversation_id: "",
  status: "SUCCESS",
  response: "Family A\tWeekly Limit Remaining\t67%\n",
  num_turns: 0,
  command: { name: "usage", data: { description: "Within each group, models share a weekly limit and a 5-hour limit.", groups } },
  ...over,
});
const bucket = (window: string, remaining: unknown, reset: unknown) => ({ id: `b-${window}`, name: "Limit Remaining", window, remaining_fraction: remaining, reset_time: reset });
// A family used some of each window, and one untouched, which agy says with a reset at the epoch.
const usedFamily = { name: "Family A", buckets: [bucket("weekly", 0.675, "2026-11-30T22:49:14Z"), bucket("5h", 0.878, "2026-11-25T14:21:18Z")] };
const untouchedFamily = { name: "Family B", buckets: [bucket("weekly", 1, "1970-01-01T00:00:00Z"), bucket("5h", 1, "1970-01-01T00:00:00Z")] };

describe("agy: what `agy usage --json` reports", () => {
  afterEach(forgetAgyUsage);

  test("each window is its tightest bucket across every group: the share used, and when it resets", () => {
    const expected = {
      fiveHour: { usedPct: expect.closeTo(12.2, 6), resetsAt: Date.parse("2026-11-25T14:21:18Z") },
      week: { usedPct: expect.closeTo(32.5, 6), resetsAt: Date.parse("2026-11-30T22:49:14Z") },
      at: NOW,
    };
    expect(parseAgyUsage(agyAnswer([usedFamily, untouchedFamily]), NOW)).toEqual(expected);
    // Whichever group comes first.
    expect(parseAgyUsage(agyAnswer([untouchedFamily, usedFamily]), NOW)).toEqual(expected);
    // Windows are each their own: the 5-hour window can be one family's while the week is another's.
    const burst = { name: "Family C", buckets: [bucket("5h", 0.1, "2026-11-25T13:00:00Z"), bucket("weekly", 0.9, "2026-12-01T00:00:00Z")] };
    expect(parseAgyUsage(agyAnswer([usedFamily, burst]), NOW)).toMatchObject({
      fiveHour: { usedPct: expect.closeTo(90, 6), resetsAt: Date.parse("2026-11-25T13:00:00Z") },
      week: { usedPct: expect.closeTo(32.5, 6) },
    });
  });

  test("a reset at the epoch, or one that isn't a date, is none: the share stands, its reset unknown", () => {
    expect(parseAgyUsage(agyAnswer([untouchedFamily]), NOW)).toEqual({ fiveHour: { usedPct: 0, resetsAt: null }, week: { usedPct: 0, resetsAt: null }, at: NOW });
    expect(parseAgyUsage(agyAnswer([{ buckets: [bucket("5h", 0.5, "soon"), bucket("weekly", 0.5, null)] }]), NOW)).toEqual({
      fiveHour: { usedPct: 50, resetsAt: null },
      week: { usedPct: 50, resetsAt: null },
      at: NOW,
    });
  });

  test("a share outside 0–100 is clamped; a window agy may add later is passed over", () => {
    expect(parseAgyUsage(agyAnswer([{ buckets: [bucket("5h", 1.2, null), bucket("weekly", -0.5, null), bucket("monthly", 0, null)] }]), NOW)).toEqual({
      fiveHour: { usedPct: 0, resetsAt: null },
      week: { usedPct: 100, resetsAt: null },
      at: NOW,
    });
  });

  test("unknown is null, never zero: an answer that didn't succeed or isn't usage's, no window it knows, a changed shape", () => {
    for (const raw of [
      agyAnswer([usedFamily], { status: "ERROR" }),
      agyAnswer([usedFamily], { command: { name: "models", data: { groups: [usedFamily] } } }),
      agyAnswer(undefined),
      agyAnswer([]),
      agyAnswer([{ name: "Family A" }, null, "x"]),
      agyAnswer([{ buckets: [bucket("monthly", 0.5, null), bucket("5h", "0.5", null), { window: "weekly" }, null] }]),
      null,
      "SUCCESS",
      [],
    ]) {
      expect(parseAgyUsage(raw, NOW)).toBeNull();
    }
  });

  const ran = (stdout: string, over: Partial<BoundedResult> = {}): BoundedResult => ({ exitCode: 0, stdout, stderr: "", stopped: null, ...over });

  test("agy is asked once, and its answer kept for AGY_USAGE_TTL_MS; those asking at once share the one ask", async () => {
    const asked: string[][] = [];
    const exec = async (argv: readonly string[]) => (asked.push([...argv]), ran(JSON.stringify(agyAnswer([usedFamily, untouchedFamily]))));
    const [a, b] = await Promise.all([agyUsage({ exec, now: NOW }), agyUsage({ exec, now: NOW })]);
    expect(asked).toEqual([["agy", "usage", "--json"]]);
    expect(a).toMatchObject({ week: { usedPct: expect.closeTo(32.5, 6) }, at: NOW });
    expect(b).toBe(a);
    expect(await agyUsage({ exec, now: NOW + AGY_USAGE_TTL_MS - 1 })).toBe(a);
    expect(asked).toHaveLength(1);
    expect(await agyUsage({ exec, now: NOW + AGY_USAGE_TTL_MS })).toMatchObject({ at: NOW + AGY_USAGE_TTL_MS });
    expect(asked).toHaveLength(2);
  });

  test("one that couldn't answer is unknown, and kept so: a failed, stalled or missing agy isn't asked on every read", async () => {
    const good = JSON.stringify(agyAnswer([usedFamily]));
    const answers: Array<() => Promise<BoundedResult>> = [
      async () => ran("", { exitCode: 1, stderr: "not logged in" }),
      // Stopped by its time limit: never read, whatever it printed first.
      async () => ran(good, { exitCode: 124, stopped: "timeout" }),
      async () => ran("not json"),
      async () => ran(JSON.stringify(agyAnswer([usedFamily], { status: "ERROR" }))),
      async () => {
        throw new Error("spawn failed");
      },
    ];
    for (const answer of answers) {
      forgetAgyUsage();
      let asked = 0;
      const exec = () => (asked++, answer());
      expect(await agyUsage({ exec, now: NOW })).toBeNull();
      expect(await agyUsage({ exec, now: NOW + AGY_USAGE_TTL_MS - 1 })).toBeNull();
      expect(asked).toBe(1);
    }
  });

  test("by default it runs the agy on the PATH as it is now; none there is unknown", async () => {
    const bin = tmpDir();
    const script = join(bin, "agy");
    writeFileSync(script, `#!/bin/sh\n[ "$*" = "usage --json" ] || exit 2\ncat <<'EOF'\n${JSON.stringify(agyAnswer([usedFamily, untouchedFamily]))}\nEOF\n`);
    chmodSync(script, 0o755);
    const PATH = process.env.PATH;
    try {
      process.env.PATH = `${bin}:${PATH}`;
      expect(await agyUsage({ now: NOW })).toMatchObject({ fiveHour: { usedPct: expect.closeTo(12.2, 6) }, week: { usedPct: expect.closeTo(32.5, 6) }, at: NOW });
      forgetAgyUsage();
      process.env.PATH = tmpDir();
      expect(await agyUsage({ now: NOW })).toBeNull();
    } finally {
      process.env.PATH = PATH;
    }
  });
});

test("asOf: a reset window is unknown, not empty", () => {
  const reading = { fiveHour: { usedPct: 80, resetsAt: NOW - 1 }, week: { usedPct: 40, resetsAt: null }, at: NOW - 60 * MIN };
  expect(asOf(reading, NOW)).toEqual({ ...reading, fiveHour: null });
  expect(asOf({ ...reading, week: null }, NOW)).toBeNull();
  expect(asOf(null, NOW)).toBeNull();
});

test("asOf: a window measured longer ago than it is told for is unknown, its reset known or not (review s2f #7)", () => {
  const HOUR = 60 * MIN;
  expect(FRESH_FOR_MS).toEqual({ fiveHour: 6 * HOUR, week: 48 * HOUR });
  for (const resetsAt of [null, NOW + 72 * HOUR]) {
    const at = (ago: number) => ({ fiveHour: { usedPct: 80, resetsAt }, week: { usedPct: 40, resetsAt }, at: NOW - ago });
    expect(asOf(at(6 * HOUR), NOW)).toEqual(at(6 * HOUR));
    expect(asOf(at(6 * HOUR + 1), NOW)).toEqual({ ...at(6 * HOUR + 1), fiveHour: null });
    expect(asOf(at(48 * HOUR), NOW)).toEqual({ ...at(48 * HOUR), fiveHour: null });
    expect(asOf(at(48 * HOUR + 1), NOW)).toBeNull();
  }
});
