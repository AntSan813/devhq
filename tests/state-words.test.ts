import { describe, expect, test } from "bun:test";
import { QUIET_AFTER_MS, stateWord, WORDS, type WordFacts } from "../src/core/state-words";
import { formatDuration, formatWhen } from "../src/core/when";
import { NOW } from "./deck-fixtures";

const facts = (over: Partial<WordFacts>): WordFacts => ({
  status: "working",
  lost: false,
  finishedUnseen: false,
  transcriptAt: null,
  now: NOW,
  ...over,
});

describe("state words (ui-spec 9.3)", () => {
  test("each of hc's reports has its word, and the count it is counted in", () => {
    const rows: [Partial<WordFacts>, string, string, string | null][] = [
      [{ status: "working" }, "sailing", "sailing", "sailing"],
      [{ status: "working", transcriptAt: NOW - QUIET_AFTER_MS }, "quiet", "quiet", "sailing"],
      [{ status: "idle" }, "anchored", "anchored", "anchored"],
      [{ status: "done", finishedUnseen: true }, "finished", "finished", "waiting"],
      [{ status: "blocked" }, "blocked", "blocked on you", "waiting"],
      [{ status: "error" }, "error", "hit an error", "waiting"],
      [{ status: null, lost: true }, "lost", "lost", "waiting"],
      [{ status: "unknown" }, "no-report", "no report", null],
    ];
    for (const [over, word, text, counted] of rows) {
      const w = stateWord(facts(over));
      expect([over, w, WORDS[w].text, WORDS[w].counted]).toEqual([over, word, text, counted]);
    }
  });

  test("quiet needs a transcript silent for 10 minutes while hc says working, and nothing else", () => {
    expect(stateWord(facts({ transcriptAt: NOW - QUIET_AFTER_MS + 1 }))).toBe("sailing");
    expect(stateWord(facts({ transcriptAt: NOW - QUIET_AFTER_MS }))).toBe("quiet");
    // A harness with no reader is never quiet.
    expect(stateWord(facts({ transcriptAt: null }))).toBe("sailing");
    // Silence on any other report says nothing.
    expect(stateWord(facts({ status: "idle", transcriptAt: NOW - 60 * QUIET_AFTER_MS }))).toBe("anchored");
  });

  test("a done session he has looked at needs nothing: anchored, as an idle one is", () => {
    expect(stateWord(facts({ status: "done", finishedUnseen: false }))).toBe("anchored");
  });

  test("with no terminal to ask (its machine out of reach) there is no report; lost wins over any status", () => {
    expect(stateWord(facts({ status: null }))).toBe("no-report");
    expect(stateWord(facts({ status: "working", lost: true }))).toBe("lost");
  });
});

describe("times and durations (ui-spec 9.4)", () => {
  test("today as a clock, the week before with its weekday, earlier as a date", () => {
    expect(formatWhen(new Date(2026, 10, 24, 9, 5).getTime(), NOW)).toBe("09:05");
    expect(formatWhen(new Date(2026, 10, 23, 22, 40).getTime(), NOW)).toBe("Mon 22:40");
    expect(formatWhen(new Date(2026, 10, 18, 8, 0).getTime(), NOW)).toBe("Wed 08:00");
    expect(formatWhen(new Date(2026, 10, 17, 23, 59).getTime(), NOW)).toBe("17 Nov");
    expect(formatWhen(new Date(2026, 10, 3, 12, 0).getTime(), NOW)).toBe("3 Nov");
    // A time to come (a reset): today its clock, in the six days ahead its day, further its date (#40: a week's reset is days off).
    expect(formatWhen(new Date(2026, 10, 24, 23, 59).getTime(), NOW)).toBe("23:59");
    expect(formatWhen(new Date(2026, 10, 25, 1, 0).getTime(), NOW)).toBe("Wed 01:00");
    expect(formatWhen(new Date(2026, 10, 30, 23, 0).getTime(), NOW)).toBe("Mon 23:00");
    expect(formatWhen(new Date(2026, 11, 1, 9, 0).getTime(), NOW)).toBe("1 Dec");
  });

  test("durations in minutes, hours and minutes, or days; never seconds", () => {
    const min = 60_000;
    expect(formatDuration(20_000)).toBe("under 1 min");
    expect(formatDuration(3 * min + 59_000)).toBe("3 min");
    expect(formatDuration(72 * min)).toBe("1 h 12");
    expect(formatDuration(65 * min)).toBe("1 h 05");
    expect(formatDuration(120 * min)).toBe("2 h");
    expect(formatDuration(2 * 24 * 60 * min + 5 * min)).toBe("2 d");
    expect(formatDuration(-5)).toBe("under 1 min");
  });
});
