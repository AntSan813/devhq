import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, realpathSync, writeFileSync } from "fs";
import { join } from "path";
import { cleanupTmpDirs, tmpDir } from "./helpers";
import { resetDbPath, setDbPath } from "../src/core/db";
import { resolveWorkspaceDir } from "../src/core/resolve";

/** Run `fn` with the cwd at `dir`, then put the cwd back. */
function inDir<T>(dir: string, fn: () => T): T {
  const before = process.cwd();
  process.chdir(dir);
  try {
    return fn();
  } finally {
    process.chdir(before);
  }
}

// resolveWorkspaceDir asks the ledger which workspace holds a checkout, so each
// test gets a fresh one: never the ledger under the HOME the suite runs with.
beforeEach(() => setDbPath(join(tmpDir(), "devhq.db")));
afterEach(() => {
  resetDbPath();
  cleanupTmpDirs();
});

describe("resolveWorkspaceDir walking up from the cwd", () => {
  test("finds the workspace above a nested folder", () => {
    const ws = realpathSync(tmpDir());
    mkdirSync(join(ws, ".devhq"), { recursive: true });
    writeFileSync(join(ws, ".devhq", "workspace.json"), "{}");
    const nested = join(ws, "src", "deep");
    mkdirSync(nested, { recursive: true });

    expect(inDir(nested, () => resolveWorkspaceDir())).toBe(ws);
  });

  test("finds a project's main checkout by its devhq.yaml", () => {
    const repo = realpathSync(tmpDir());
    writeFileSync(join(repo, "devhq.yaml"), "project: {}\n");
    const nested = join(repo, "lib");
    mkdirSync(nested);

    expect(inDir(nested, () => resolveWorkspaceDir())).toBe(repo);
  });

  test("walks all the way to the root, then says there's no workspace", () => {
    const bare = tmpDir();
    expect(() => inDir(bare, () => resolveWorkspaceDir())).toThrow(/Not inside a workspace or project/);
  });

  test("--project without -w is refused rather than ignored", () => {
    const ws = realpathSync(tmpDir());
    writeFileSync(join(ws, "devhq.yaml"), "project: {}\n");
    expect(() => inDir(ws, () => resolveWorkspaceDir({ project: "app" }))).toThrow(/give -w <branch> with it/);
  });
});
