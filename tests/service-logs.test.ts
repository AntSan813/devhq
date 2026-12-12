import { afterEach, describe, expect, test } from "bun:test";
import { appendFileSync, closeSync, openSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { runFiles } from "../src/core/process";
import { firstLineSince, followLog, lastLines, plainLine, readLog } from "../src/core/service-logs";
import { parseSince } from "../src/core/when";
import { cleanupTmpDirs, tmpDir } from "./helpers";

afterEach(() => cleanupTmpDirs());

describe("plainLine: a log line as text for a pipe", () => {
  test("drops colours, cursor moves, titles and links, and keeps what a redrawn line left showing", () => {
    expect(plainLine("\x1b[31merror\x1b[0m: \x1b[1mboom\x1b[22m")).toBe("error: boom");
    expect(plainLine("\x1b[2K\x1b[1Gready")).toBe("ready");
    expect(plainLine("\x1b]0;title\x07\x1b]8;;https://x\x1b\\link\x1b]8;;\x1b\\")).toBe("link");
    expect(plainLine("building 10%\rbuilding 50%\rbuilt\r")).toBe("built");
    expect(plainLine("windows line\r")).toBe("windows line");
    expect(plainLine("")).toBe("");
  });
});

describe("lastLines", () => {
  test("the last n, whole, from a log too big to read in one chunk, characters across a chunk boundary intact", () => {
    const path = join(tmpDir(), "big.log");
    // 64 KiB chunks: lines of 1000 two-byte characters put boundaries mid-character.
    const lines = Array.from({ length: 300 }, (_, i) => `${i} ${"é".repeat(1000)}`);
    writeFileSync(path, lines.join("\n") + "\n");
    expect(lastLines(path, 3)).toEqual(lines.slice(-3));
    expect(lastLines(path, 100)).toEqual(lines.slice(-100));
    expect(lastLines(path, 1000)).toEqual(lines);
  });

  test("a last line without a newline counts; a missing or empty log has none", () => {
    const dir = tmpDir();
    writeFileSync(join(dir, "a.log"), "one\ntwo");
    writeFileSync(join(dir, "empty.log"), "");
    expect(lastLines(join(dir, "a.log"), 5)).toEqual(["one", "two"]);
    expect(lastLines(join(dir, "empty.log"), 5)).toEqual([]);
    expect(lastLines(join(dir, "missing.log"), 5)).toEqual([]);
  });
});

/** A log of `lines`, and its times file of `marks` ([epoch s, first line that second]). */
function timedLog(lines: string[], marks: [number, number][] | null): string {
  const log = join(tmpDir(), "web.log");
  writeFileSync(log, lines.map((l) => `${l}\n`).join(""));
  if (marks) writeFileSync(runFiles(log).times, marks.map(([s, l]) => `${s} ${l}\n`).join(""));
  return log;
}

describe("since a moment, from the times file", () => {
  const log = () => timedLog(["a", "b", "c", "d", "e"], [[100, 0], [105, 2], [110, 4]]);

  test("firstLineSince: the first line of the first second at or after it, past the end when none", () => {
    const path = log();
    expect(firstLineSince(path, 90_000)).toBe(0);
    // To the second: within second 100, its lines are kept.
    expect(firstLineSince(path, 100_999)).toBe(0);
    expect(firstLineSince(path, 101_000)).toBe(2);
    expect(firstLineSince(path, 105_500)).toBe(2);
    expect(firstLineSince(path, 106_000)).toBe(4);
    expect(firstLineSince(path, 111_000)).toBe(Infinity);
    expect(firstLineSince(timedLog(["a"], null), 0)).toBeNull();
  });

  test("readLog: the window's last lines, how many it left out, and a log with no times said so", () => {
    expect(readLog(log(), { sinceMs: 105_000, lines: 10 })).toMatchObject({ lines: ["c", "d", "e"], truncated: false, omitted: 0, sinceUnknown: false });
    expect(readLog(log(), { sinceMs: 100_000, lines: 2 })).toMatchObject({ lines: ["d", "e"], truncated: true, omitted: 3 });
    expect(readLog(log(), { sinceMs: 200_000, lines: 2 })).toMatchObject({ lines: [], omitted: 0 });
    expect(readLog(timedLog(["a", "b"], null), { sinceMs: 0, lines: 10 })).toMatchObject({ lines: ["a", "b"], sinceUnknown: true });
    expect(readLog(join(tmpDir(), "none.log"), { lines: 10 })).toBeNull();
  });

  test("readLog without a since: a tail, saying whether there is more before it", () => {
    expect(readLog(log(), { lines: 2 })).toMatchObject({ lines: ["d", "e"], truncated: true, omitted: null, size: 10 });
    expect(readLog(log(), { lines: 5 })).toMatchObject({ lines: ["a", "b", "c", "d", "e"], truncated: false });
  });

  test("parseSince: a duration ago, a time today, a date and time, all local", () => {
    const now = new Date(2026, 10, 25, 15, 0, 0).getTime();
    expect(parseSince("10m", now)).toBe(now - 600_000);
    expect(parseSince("90s", now)).toBe(now - 90_000);
    expect(parseSince("14:05", now)).toBe(new Date(2026, 10, 25, 14, 5).getTime());
    expect(parseSince("14:05:30", now)).toBe(new Date(2026, 10, 25, 14, 5, 30).getTime());
    expect(parseSince("2026-11-24 09:30", now)).toBe(new Date(2026, 10, 24, 9, 30).getTime());
    expect(parseSince("2026-11-24", now)).toBe(new Date(2026, 10, 24).getTime());
    expect([parseSince("yesterday", now), parseSince("25:00", now), parseSince("", now)]).toEqual([null, null, null]);
  });
});

describe("followLog", () => {
  /** Follow `path` from where readLog leaves it, until `act` is done; what it wrote, and how many restarts it was told of. */
  async function follow(path: string, act: () => Promise<void>): Promise<{ got: string; restarts: number }> {
    const got: string[] = [];
    let restarts = 0;
    const stop = new AbortController();
    const following = followLog(path, readLog(path, { lines: 10 })!, { write: (b) => got.push(b.toString()), onRestart: () => restarts++, signal: stop.signal, everyMs: 20 });
    await act();
    stop.abort();
    await following;
    return { got: got.join(""), restarts };
  }

  test("writes what the log gains, starts over when it was cut short, and stops when asked", async () => {
    const path = join(tmpDir(), "web.log");
    writeFileSync(path, "old\n");
    const followed = await follow(path, async () => {
      appendFileSync(path, "new\n");
      await Bun.sleep(80);
      writeFileSync(path, "x\n");
      await Bun.sleep(80);
    });
    expect(followed).toEqual({ got: "new\nx\n", restarts: 1 });
  });

  test("a log replaced by a restart is followed from its start, though it is already as long as the old one; the old one's last lines first", async () => {
    const path = join(tmpDir(), "web.log");
    writeFileSync(path, "old\n");
    const followed = await follow(path, async () => {
      await Bun.sleep(60);
      // Between two looks: the old run's last line, then the new run's log, already past the old one's length.
      appendFileSync(path, "old-last\n");
      rmSync(path);
      writeFileSync(path, "new-first\nnew-second\n");
      await Bun.sleep(80);
    });
    expect(followed).toEqual({ got: "old-last\nnew-first\nnew-second\n", restarts: 1 });
  });

  test("a log replaced between reading it and following it is followed from its start", async () => {
    const path = join(tmpDir(), "web.log");
    writeFileSync(path, "old\n");
    const read = readLog(path, { lines: 10 })!;
    // Held open, as a follow holds what it reads, so the new log can't be given the old one's inode.
    const held = openSync(path, "r");
    try {
      rmSync(path);
      writeFileSync(path, "new-first\nnew-second\n");
      const got: string[] = [];
      let restarts = 0;
      const stop = new AbortController();
      const following = followLog(path, read, { write: (b) => got.push(b.toString()), onRestart: () => restarts++, signal: stop.signal, everyMs: 20 });
      await Bun.sleep(60);
      stop.abort();
      await following;
      expect({ got: got.join(""), restarts }).toEqual({ got: "new-first\nnew-second\n", restarts: 1 });
    } finally {
      closeSync(held);
    }
  });
});
