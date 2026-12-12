import { describe, expect, test, beforeEach, afterEach } from "bun:test";
import { join } from "path";
import { tmpDir, cleanupTmpDirs } from "./helpers";
import { setDbPath, resetDbPath } from "../src/core/db";
import { setUserConfigPath, resetUserConfigPath } from "../src/core/user-config";
import { createTicket } from "../src/core/tickets";
import {
  addDependency,
  dependsOn,
  getDependencies,
  getDependents,
  removeDependency,
} from "../src/core/dependencies";
import { DevhqError } from "../src/ui";

beforeEach(() => {
  const dir = tmpDir();
  setDbPath(join(dir, "test.db"));
  setUserConfigPath(join(dir, "user-config.yaml"));
});

afterEach(() => {
  resetDbPath();
  resetUserConfigPath();
  cleanupTmpDirs();
});

function mk(title: string) {
  return createTicket({ project: "app", title });
}

describe("addDependency", () => {
  test("records a directed edge (A depends on B)", () => {
    const a = mk("A");
    const b = mk("B");
    addDependency(a.id, b.id);
    expect(getDependencies(a.id).map((t) => t.id)).toEqual([b.id]);
    expect(getDependents(b.id).map((t) => t.id)).toEqual([a.id]);
  });

  test("is idempotent", () => {
    const a = mk("A");
    const b = mk("B");
    addDependency(a.id, b.id);
    addDependency(a.id, b.id);
    expect(getDependencies(a.id)).toHaveLength(1);
  });

  test("rejects a self-edge", () => {
    const a = mk("A");
    expect(() => addDependency(a.id, a.id)).toThrow(DevhqError);
  });

  test("rejects an unknown ticket", () => {
    const a = mk("A");
    expect(() => addDependency(a.id, 9999)).toThrow(/No ticket/);
  });

  test("rejects a direct cycle", () => {
    const a = mk("A");
    const b = mk("B");
    addDependency(a.id, b.id);
    expect(() => addDependency(b.id, a.id)).toThrow(/cycle/i);
  });

  test("rejects a transitive cycle", () => {
    const a = mk("A");
    const b = mk("B");
    const c = mk("C");
    addDependency(a.id, b.id); // A → B
    addDependency(b.id, c.id); // B → C
    expect(() => addDependency(c.id, a.id)).toThrow(/cycle/i); // C → A closes the loop
  });
});

describe("removeDependency", () => {
  test("removes an edge; no-op when absent", () => {
    const a = mk("A");
    const b = mk("B");
    addDependency(a.id, b.id);
    removeDependency(a.id, b.id);
    expect(getDependencies(a.id)).toHaveLength(0);
    removeDependency(a.id, b.id); // no throw
  });
});

describe("dependsOn (reachability)", () => {
  test("follows transitive edges", () => {
    const a = mk("A");
    const b = mk("B");
    const c = mk("C");
    addDependency(a.id, b.id);
    addDependency(b.id, c.id);
    expect(dependsOn(a.id, c.id)).toBe(true);
    expect(dependsOn(c.id, a.id)).toBe(false);
  });
});

describe("cascade on ticket delete", () => {
  test("edges vanish when a ticket is deleted (FK cascade)", () => {
    const a = mk("A");
    const b = mk("B");
    addDependency(a.id, b.id);
    // Deleting B should drop the edge via ON DELETE CASCADE.
    const { deleteTicket } = require("../src/core/tickets");
    deleteTicket(b.slug);
    expect(getDependencies(a.id)).toHaveLength(0);
  });
});
