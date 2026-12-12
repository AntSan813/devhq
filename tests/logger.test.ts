import { describe, expect, test, beforeEach, afterEach } from "bun:test";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpDir, cleanupTmpDirs } from "./helpers";
import {
  logEvent,
  logError,
  logFilePath,
  logInfo,
  readLogs,
  resetLogPath,
  setLogPath,
  toErrorPayload,
  type LogEntry,
} from "../src/core/logger";

let dir: string;
let originalLogLevel: string | undefined;

beforeEach(() => {
  dir = tmpDir();
  setLogPath(dir);
  originalLogLevel = process.env.DEVHQ_LOG_LEVEL;
  // Default level is "info"; tests that need debug set it explicitly.
  delete process.env.DEVHQ_LOG_LEVEL;
});

afterEach(() => {
  resetLogPath();
  if (originalLogLevel === undefined) {
    delete process.env.DEVHQ_LOG_LEVEL;
  } else {
    process.env.DEVHQ_LOG_LEVEL = originalLogLevel;
  }
  cleanupTmpDirs();
});

// ── Write ────────────────────────────────────────────────────────────────────

describe("logEvent", () => {
  test("appends a JSONL line with all required fields", () => {
    logInfo("cli", "command_start", { command: "workspace", args: ["create", "x"] });

    const path = logFilePath();
    expect(existsSync(path)).toBe(true);
    const lines = readFileSync(path, "utf8").trim().split("\n");
    expect(lines).toHaveLength(1);
    const entry = JSON.parse(lines[0]) as LogEntry;
    expect(entry.level).toBe("info");
    expect(entry.source).toBe("cli");
    expect(entry.event).toBe("command_start");
    expect(entry.command).toBe("workspace");
    expect(typeof entry.ts).toBe("string");
    expect(entry.ts).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/);
  });

  test("respects DEVHQ_LOG_LEVEL env (debug suppressed at info)", () => {
    logEvent("debug", "cli", "verbose_thing", {});
    expect(existsSync(logFilePath())).toBe(false);
  });

  test("debug-level entries written when DEVHQ_LOG_LEVEL=debug", () => {
    process.env.DEVHQ_LOG_LEVEL = "debug";
    logEvent("debug", "cli", "verbose_thing", {});
    expect(existsSync(logFilePath())).toBe(true);
  });

  test("error-only when DEVHQ_LOG_LEVEL=error", () => {
    process.env.DEVHQ_LOG_LEVEL = "error";
    logInfo("cli", "ok_event");
    logError("cli", "boom");
    const lines = readFileSync(logFilePath(), "utf8").trim().split("\n");
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]).event).toBe("boom");
  });

  test("multiple writes appended in order", () => {
    logInfo("cli", "first");
    logInfo("cli", "second");
    logInfo("cli", "third");
    const lines = readFileSync(logFilePath(), "utf8").trim().split("\n");
    expect(lines.map((l) => JSON.parse(l).event)).toEqual(["first", "second", "third"]);
  });

  test("creates the log dir lazily if missing", () => {
    const sub = join(tmpDir(), "subdir-that-doesnt-exist");
    setLogPath(sub);
    logInfo("cli", "first");
    expect(existsSync(sub)).toBe(true);
  });

  test("never throws on disk errors", () => {
    // Point at /proc which most filesystems refuse mkdir under
    setLogPath("/proc/cant-write-here");
    expect(() => logInfo("cli", "first")).not.toThrow();
  });
});

// ── toErrorPayload ───────────────────────────────────────────────────────────

describe("toErrorPayload", () => {
  test("normalizes Error: message + stack + name", () => {
    const e = new Error("boom");
    const p = toErrorPayload(e);
    expect(p.error).toBe("boom");
    expect(p.name).toBe("Error");
    expect(typeof p.stack).toBe("string");
  });

  test("surfaces DevhqError code if present", () => {
    const e = new Error("nope") as Error & { code: string };
    e.code = "WIP_CAP_REACHED";
    expect(toErrorPayload(e).code).toBe("WIP_CAP_REACHED");
  });

  test("falls back to String() for non-Error throws", () => {
    expect(toErrorPayload("just a string").error).toBe("just a string");
    expect(toErrorPayload(42).error).toBe("42");
  });
});

// ── Read ─────────────────────────────────────────────────────────────────────

describe("readLogs", () => {
  test("returns [] when the log dir doesn't exist", () => {
    setLogPath(join(tmpDir(), "no-such-dir"));
    expect(readLogs()).toEqual([]);
  });

  test("returns entries newest-first", () => {
    logInfo("cli", "first");
    logInfo("cli", "second");
    logInfo("cli", "third");
    const out = readLogs();
    expect(out.map((e) => e.event)).toEqual(["third", "second", "first"]);
  });

  test("filters by level", () => {
    process.env.DEVHQ_LOG_LEVEL = "debug";
    logEvent("debug", "cli", "d");
    logInfo("cli", "i");
    logEvent("warn", "cli", "w");
    logError("cli", "e");
    const warns = readLogs({ level: "warn" });
    expect(warns.map((e) => e.event).sort()).toEqual(["e", "w"]);
  });

  test("filters by source", () => {
    logInfo("cli", "x");
    logInfo("ui", "y");
    logInfo("agent", "z");
    expect(readLogs({ source: "ui" }).map((e) => e.event)).toEqual(["y"]);
  });

  test("free-text search matches event name", () => {
    logInfo("cli", "command_start", { command: "workspace" });
    logInfo("cli", "command_end", { command: "workspace" });
    expect(readLogs({ search: "_end" }).map((e) => e.event)).toEqual(["command_end"]);
  });

  test("free-text search matches structured fields", () => {
    logInfo("cli", "command_start", { command: "workspace" });
    logInfo("cli", "command_start", { command: "service" });
    expect(
      readLogs({ search: "service" }).map((e) => (e as { command: string }).command),
    ).toEqual(["service"]);
  });

  test("respects limit", () => {
    for (let i = 0; i < 20; i++) logInfo("cli", "evt-" + i);
    expect(readLogs({ limit: 5 }).length).toBe(5);
  });

  test("filters by since (ISO timestamp)", () => {
    // Hand-craft yesterday's file with a stale entry; today's should still be returned.
    const yest = new Date();
    yest.setUTCDate(yest.getUTCDate() - 2);
    const yestPath = logFilePath(yest);
    const yestEntry = {
      ts: yest.toISOString(),
      level: "info",
      source: "cli",
      event: "old_event",
    };
    const { mkdirSync } = require("fs") as typeof import("fs");
    mkdirSync(dir, { recursive: true });
    writeFileSync(yestPath, JSON.stringify(yestEntry) + "\n");

    logInfo("cli", "fresh_event");

    const all = readLogs({ since: new Date(0).toISOString() });
    expect(all.map((e) => e.event)).toContain("fresh_event");
    expect(all.map((e) => e.event)).toContain("old_event");

    const recent = readLogs({ since: new Date(Date.now() - 86_400 * 1000).toISOString() });
    expect(recent.map((e) => e.event)).toContain("fresh_event");
    expect(recent.map((e) => e.event)).not.toContain("old_event");
  });

  test("malformed lines are skipped, not fatal", () => {
    logInfo("cli", "good_event");
    // Append junk
    const path = logFilePath();
    writeFileSync(
      path,
      readFileSync(path, "utf8") + "this is not json\n{invalid: yes\n",
    );
    expect(readLogs().map((e) => e.event)).toEqual(["good_event"]);
  });

  test("scans multiple per-day files", () => {
    // Today's file
    logInfo("cli", "today_event");
    // Plus a hand-crafted file for yesterday
    const yest = new Date();
    yest.setUTCDate(yest.getUTCDate() - 1);
    const yestEntry = {
      ts: yest.toISOString(),
      level: "info",
      source: "cli",
      event: "yesterday_event",
    };
    writeFileSync(logFilePath(yest), JSON.stringify(yestEntry) + "\n");

    const events = readLogs().map((e) => e.event);
    expect(events).toContain("today_event");
    expect(events).toContain("yesterday_event");
    // Today's entries before yesterday's
    expect(events.indexOf("today_event")).toBeLessThan(events.indexOf("yesterday_event"));
  });
});
