import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "fs";
import { join } from "path";
import { syncFiles } from "../src/core/workspace-files";
import { cleanupTmpDirs, tmpDir } from "./helpers";

afterEach(() => cleanupTmpDirs());

function checkouts() {
  const from = tmpDir();
  const to = tmpDir();
  writeFileSync(join(from, ".env.local"), "A=1\n");
  mkdirSync(join(from, "apps", "web"), { recursive: true });
  writeFileSync(join(from, "apps", "web", ".env"), "B=2\n");
  writeFileSync(join(from, "apps", "web", "local.json"), "{}\n");
  return { from, to };
}

describe("syncFiles", () => {
  test("copies the files named, by path or glob, making their folders", () => {
    const { from, to } = checkouts();
    expect(syncFiles(from, to, [".env.local", "apps/*/.env"])).toEqual({
      copied: [".env.local", "apps/web/.env"],
      kept: [],
      missing: [],
      refused: [],
    });
    expect(readFileSync(join(to, "apps", "web", ".env"), "utf8")).toBe("B=2\n");
  });

  test("never copies over a file already there, and says which", () => {
    const { from, to } = checkouts();
    writeFileSync(join(to, ".env.local"), "MINE=1\n");
    expect(syncFiles(from, to, [".env.local", "**/local.json"])).toEqual({
      copied: ["apps/web/local.json"],
      kept: [".env.local"],
      missing: [],
      refused: [],
    });
    expect(readFileSync(join(to, ".env.local"), "utf8")).toBe("MINE=1\n");
  });

  test("a path the main checkout lacks is reported; a glob that matches nothing isn't", () => {
    const { from, to } = checkouts();
    expect(syncFiles(from, to, ["gone.txt", "*.nothing"])).toEqual({ copied: [], kept: [], missing: ["gone.txt"], refused: [] });
  });

  test("only regular files: a folder or a symlink a pattern names is left out", () => {
    const { from, to } = checkouts();
    symlinkSync(join(from, ".env.local"), join(from, "link.env"));
    expect(syncFiles(from, to, ["apps", "link.env"])).toEqual({ copied: [], kept: [], missing: ["apps", "link.env"], refused: [] });
  });

  test("a path through a symlinked folder in the main checkout is refused, so nothing outside it is read", () => {
    const { from, to } = checkouts();
    const outside = tmpDir();
    writeFileSync(join(outside, "secrets.env"), "OUTSIDE=1\n");
    symlinkSync(outside, join(from, "config"));
    expect(syncFiles(from, to, ["config/secrets.env", "config/*.env", ".env.local"])).toEqual({
      copied: [".env.local"],
      kept: [],
      missing: [],
      refused: ["config/secrets.env"],
    });
    expect(existsSync(join(to, "config"))).toBe(false);
  });

  test("a path through a symlinked folder in the worktree is refused, so nothing outside it is written", () => {
    const { from, to } = checkouts();
    const outside = tmpDir();
    mkdirSync(join(to, "apps"));
    symlinkSync(outside, join(to, "apps", "web"));
    expect(syncFiles(from, to, ["apps/web/.env", ".env.local"])).toEqual({
      copied: [".env.local"],
      kept: [],
      missing: [],
      refused: ["apps/web/.env"],
    });
    expect(readdirSync(outside)).toEqual([]);
  });

  test("a path outside the repo is refused", () => {
    const { from, to } = checkouts();
    expect(() => syncFiles(from, to, ["../secrets"])).toThrow(/only name files inside the repo/);
    expect(() => syncFiles(from, to, ["/etc/passwd"])).toThrow(/only name files inside the repo/);
  });
});
