import { describe, expect, test, beforeEach, afterEach } from "bun:test";
import { join } from "path";
import { tmpDir, cleanupTmpDirs } from "./helpers";
import { setDbPath, resetDbPath } from "../src/core/db";
import { archiveProject, registerWorkspace } from "../src/core/registry";
import { allocatePorts, DEFAULT_PORT_RANGE } from "../src/core/ports";

beforeEach(() => {
  setDbPath(join(tmpDir(), "test.db"));
});

afterEach(() => {
  resetDbPath();
  cleanupTmpDirs();
});

describe("allocatePorts", () => {
  test("returns ports from the start of the range when registry is empty", () => {
    const ports = allocatePorts(3);
    expect(ports).toEqual([
      DEFAULT_PORT_RANGE.from,
      DEFAULT_PORT_RANGE.from + 1,
      DEFAULT_PORT_RANGE.from + 2,
    ]);
  });

  test("skips ports already assigned to other workspaces", () => {
    registerWorkspace("p", "/repo", {
      dir: "/ws/a",
      branch: "a",
      index: 1,
      created_at: "2025-01-01",
      ports: { api: 30000, db: 30001 },
    });
    const ports = allocatePorts(2);
    expect(ports).toEqual([30002, 30003]);
  });

  test("keeps an archived project's ports reserved, so unarchiving can't collide", () => {
    registerWorkspace("old", "/repo-old", {
      dir: "/ws/old",
      branch: "a",
      index: 1,
      created_at: "2025-01-01",
      ports: { web: 30000 },
    });
    archiveProject("old");
    expect(allocatePorts(1)).toEqual([30001]);
  });

  test("returns empty array when count is zero", () => {
    expect(allocatePorts(0)).toEqual([]);
  });

  test("throws when the range can't fit the request", () => {
    expect(() => allocatePorts(5, { from: 40000, to: 40002 })).toThrow(/exhausted/);
  });

  test("respects a custom range", () => {
    const ports = allocatePorts(2, { from: 50000, to: 50100 });
    expect(ports).toEqual([50000, 50001]);
  });
});
