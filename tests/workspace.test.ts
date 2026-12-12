import { describe, expect, test, afterEach } from "bun:test";
import { mkdirSync, writeFileSync, readFileSync, existsSync } from "fs";
import { join } from "path";
import { tmpDir, cleanupTmpDirs } from "./helpers";
import {
  sanitizeBranch,
  workspaceDir,
  readMeta,
  writeMeta,
  getWorkspaceIndex,
  nextIndex,
  mergeServiceEnv,
  mergeServiceEnvs,
  listWorkspaces,
  ignoreStateDir,
  type WorkspaceMeta,
} from "../src/core/workspace";
import type { DevhqConfig } from "../src/core/config";

// ── Helpers ─────────────────────────────────────────────────────────────────

afterEach(() => {
  cleanupTmpDirs();
});

function makeConfig(overrides: Partial<DevhqConfig["project"]> = {}): DevhqConfig {
  return {
    project: {
      name: "test",
      workspaces_dir: tmpDir(),
      base_branch: "main",
      port_step: 10,
      ...overrides,
    },
    services: {
      api: { path: "./api", port: 3000, start: "node server.js" },
    },
  };
}

// ── sanitizeBranch ──────────────────────────────────────────────────────────

describe("sanitizeBranch", () => {
  test("replaces slashes with dashes", () => {
    expect(sanitizeBranch("feature/auth")).toBe("feature-auth");
  });

  test("handles multiple slashes", () => {
    expect(sanitizeBranch("feat/scope/name")).toBe("feat-scope-name");
  });

  test("leaves simple names unchanged", () => {
    expect(sanitizeBranch("main")).toBe("main");
  });

  test("handles leading slash", () => {
    expect(sanitizeBranch("/hotfix")).toBe("-hotfix");
  });
});

// ── workspaceDir ────────────────────────────────────────────────────────────

describe("workspaceDir", () => {
  test("joins workspaces_dir with sanitized branch", () => {
    const config = makeConfig({ workspaces_dir: "/tmp/workspaces" });
    expect(workspaceDir(config, "feature/foo")).toBe(
      "/tmp/workspaces/feature-foo",
    );
  });

  test("handles simple branch names", () => {
    const config = makeConfig({ workspaces_dir: "/tmp/workspaces" });
    expect(workspaceDir(config, "main")).toBe("/tmp/workspaces/main");
  });
});

// ── readMeta / writeMeta ────────────────────────────────────────────────────

describe("meta read/write", () => {
  test("round-trips metadata", () => {
    const dir = tmpDir();
    const meta: WorkspaceMeta = {
      branch: "feature/test",
      index: 3,
      created_at: "2025-01-01T00:00:00.000Z",
      project: "myapp",
      repo_root: "/home/user/myapp",
    };

    writeMeta(dir, meta);
    const read = readMeta(dir);
    expect(read).toEqual(meta);
  });

  test("returns null for missing metadata", () => {
    const dir = tmpDir();
    expect(readMeta(dir)).toBeNull();
  });

  test("creates .devhq directory if needed", () => {
    const dir = tmpDir();
    writeMeta(dir, {
      branch: "test",
      index: 1,
      created_at: new Date().toISOString(),
      project: "test",
      repo_root: "/tmp/test",
    });
    expect(existsSync(join(dir, ".devhq", "workspace.json"))).toBe(true);
  });
});

// ── getWorkspaceIndex ───────────────────────────────────────────────────────

describe("getWorkspaceIndex", () => {
  test("returns 0 when no metadata exists", () => {
    const dir = tmpDir();
    expect(getWorkspaceIndex(dir)).toBe(0);
  });

  test("returns index from metadata", () => {
    const dir = tmpDir();
    writeMeta(dir, {
      branch: "test",
      index: 5,
      created_at: new Date().toISOString(),
      project: "test",
      repo_root: "/tmp/test",
    });
    expect(getWorkspaceIndex(dir)).toBe(5);
  });
});

// ── nextIndex ───────────────────────────────────────────────────────────────

describe("nextIndex", () => {
  test("returns 1 when no workspaces exist", () => {
    const config = makeConfig();
    expect(nextIndex(config)).toBe(1);
  });

  test("returns 1 when workspaces dir does not exist", () => {
    const config = makeConfig({
      workspaces_dir: `/tmp/nonexistent-${Date.now()}`,
    });
    expect(nextIndex(config)).toBe(1);
  });

  test("returns max index + 1", () => {
    const baseDir = tmpDir();
    const config = makeConfig({ workspaces_dir: baseDir });

    const ws1 = join(baseDir, "ws1");
    const ws2 = join(baseDir, "ws2");
    mkdirSync(ws1);
    mkdirSync(ws2);

    writeMeta(ws1, {
      branch: "a",
      index: 3,
      created_at: new Date().toISOString(),
      project: "test",
      repo_root: "/tmp/test",
    });
    writeMeta(ws2, {
      branch: "b",
      index: 7,
      created_at: new Date().toISOString(),
      project: "test",
      repo_root: "/tmp/test",
    });

    expect(nextIndex(config)).toBe(8);
  });

  test("skips directories without metadata", () => {
    const baseDir = tmpDir();
    const config = makeConfig({ workspaces_dir: baseDir });

    mkdirSync(join(baseDir, "no-meta"));
    const withMeta = join(baseDir, "with-meta");
    mkdirSync(withMeta);
    writeMeta(withMeta, {
      branch: "x",
      index: 2,
      created_at: new Date().toISOString(),
      project: "test",
      repo_root: "/tmp/test",
    });

    expect(nextIndex(config)).toBe(3);
  });
});

// ── mergeServiceEnv ─────────────────────────────────────────────────────────

describe("mergeServiceEnv", () => {
  test("creates .env with overrides when none exists", () => {
    const dir = tmpDir();
    mergeServiceEnv(dir, {
      PORT: "3000",
      DB_URL: "postgres://localhost:5432/mydb",
    });

    const content = readFileSync(join(dir, ".env"), "utf8");
    expect(content).toBe("PORT=3000\nDB_URL=postgres://localhost:5432/mydb\n");
  });

  test("creates the service directory if needed", () => {
    const base = tmpDir();
    const svcDir = join(base, "nested", "deeper");

    mergeServiceEnv(svcDir, { KEY: "val" });

    expect(existsSync(join(svcDir, ".env"))).toBe(true);
    expect(readFileSync(join(svcDir, ".env"), "utf8")).toBe("KEY=val\n");
  });

  test("appends new keys without touching the existing ones", () => {
    const dir = tmpDir();
    writeFileSync(join(dir, ".env"), "EXISTING=keep-me\nALSO_KEPT=yes\n");

    mergeServiceEnv(dir, { NEW_ONE: "appended", NEW_TWO: "also" });

    const content = readFileSync(join(dir, ".env"), "utf8");
    expect(content).toBe(
      "EXISTING=keep-me\nALSO_KEPT=yes\nNEW_ONE=appended\nNEW_TWO=also\n",
    );
  });

  test("rewrites a matching key in place, preserving line order", () => {
    const dir = tmpDir();
    writeFileSync(
      join(dir, ".env"),
      "FIRST=one\nDB_URL=old-url\nLAST=three\n",
    );

    mergeServiceEnv(dir, { DB_URL: "new-url" });

    const content = readFileSync(join(dir, ".env"), "utf8");
    expect(content).toBe("FIRST=one\nDB_URL=new-url\nLAST=three\n");
  });

  test("preserves comments, blank lines, and ordering", () => {
    const dir = tmpDir();
    const original =
      "# database config\n" +
      "DB_HOST=localhost\n" +
      "DB_PORT=5432\n" +
      "\n" +
      "# secrets\n" +
      "API_KEY=secret\n";
    writeFileSync(join(dir, ".env"), original);

    mergeServiceEnv(dir, { DB_PORT: "5433", NEW_VAR: "appended" });

    const content = readFileSync(join(dir, ".env"), "utf8");
    expect(content).toBe(
      "# database config\n" +
        "DB_HOST=localhost\n" +
        "DB_PORT=5433\n" +
        "\n" +
        "# secrets\n" +
        "API_KEY=secret\n" +
        "NEW_VAR=appended\n",
    );
  });

  test("updates the LAST occurrence so dotenv last-wins semantics still apply", () => {
    // If a file has duplicate keys, dotenv reads the last one. To make sure
    // our override actually takes effect, we have to rewrite the LAST line,
    // not the first.
    const dir = tmpDir();
    writeFileSync(join(dir, ".env"), "KEY=first\nMID=stay\nKEY=second\n");

    mergeServiceEnv(dir, { KEY: "OVERRIDE" });

    const content = readFileSync(join(dir, ".env"), "utf8");
    expect(content).toBe("KEY=first\nMID=stay\nKEY=OVERRIDE\n");
  });

  test("does not touch the file when overrides is empty", () => {
    const dir = tmpDir();
    writeFileSync(join(dir, ".env"), "KEEP=me\n");

    mergeServiceEnv(dir, {});

    expect(readFileSync(join(dir, ".env"), "utf8")).toBe("KEEP=me\n");
  });

  test("does not create a .env when overrides is empty and file is missing", () => {
    const dir = tmpDir();
    mergeServiceEnv(dir, {});
    expect(existsSync(join(dir, ".env"))).toBe(false);
  });

  test("does not accumulate trailing blank lines on repeated merges", () => {
    const dir = tmpDir();
    mergeServiceEnv(dir, { A: "1" });
    mergeServiceEnv(dir, { B: "2" });
    mergeServiceEnv(dir, { C: "3" });

    const content = readFileSync(join(dir, ".env"), "utf8");
    expect(content).toBe("A=1\nB=2\nC=3\n");
  });

  test("ignores keys that look like comments or are inside comments", () => {
    const dir = tmpDir();
    writeFileSync(join(dir, ".env"), "# DB_URL=commented-out\nREAL=value\n");

    mergeServiceEnv(dir, { DB_URL: "live" });

    const content = readFileSync(join(dir, ".env"), "utf8");
    // The commented line is left alone; DB_URL is appended as a new key.
    expect(content).toBe("# DB_URL=commented-out\nREAL=value\nDB_URL=live\n");
  });

  test("handles file without trailing newline", () => {
    const dir = tmpDir();
    writeFileSync(join(dir, ".env"), "EXISTING=yes");

    mergeServiceEnv(dir, { ADDED: "ok" });

    const content = readFileSync(join(dir, ".env"), "utf8");
    expect(content).toBe("EXISTING=yes\nADDED=ok\n");
  });

  test("override values may contain '=' without being misparsed", () => {
    const dir = tmpDir();
    writeFileSync(join(dir, ".env"), "DSN=old\n");

    mergeServiceEnv(dir, {
      DSN: "postgres://u:p@host:5432/db?opt=1&other=2",
    });

    const content = readFileSync(join(dir, ".env"), "utf8");
    expect(content).toBe(
      "DSN=postgres://u:p@host:5432/db?opt=1&other=2\n",
    );
  });
});

// ── listWorkspaces ──────────────────────────────────────────────────────────

describe("listWorkspaces", () => {
  test("returns empty array when no workspaces dir", () => {
    const config = makeConfig({
      workspaces_dir: "/tmp/nonexistent-ws-dir-" + Date.now(),
    });
    expect(listWorkspaces(config)).toEqual([]);
  });

  test("returns workspaces sorted by index", () => {
    const baseDir = tmpDir();
    const config = makeConfig({ workspaces_dir: baseDir });

    const ws2 = join(baseDir, "feature-b");
    const ws1 = join(baseDir, "feature-a");
    mkdirSync(ws2, { recursive: true });
    mkdirSync(ws1, { recursive: true });

    writeMeta(ws2, {
      branch: "feature/b",
      index: 2,
      created_at: "2025-01-02T00:00:00Z",
      project: "test",
      repo_root: "/tmp/test",
    });
    writeMeta(ws1, {
      branch: "feature/a",
      index: 1,
      created_at: "2025-01-01T00:00:00Z",
      project: "test",
      repo_root: "/tmp/test",
    });

    const result = listWorkspaces(config);
    expect(result).toHaveLength(2);
    expect(result[0].meta.branch).toBe("feature/a");
    expect(result[1].meta.branch).toBe("feature/b");
  });

  test("skips directories without metadata", () => {
    const baseDir = tmpDir();
    const config = makeConfig({ workspaces_dir: baseDir });

    const wsValid = join(baseDir, "valid");
    const wsInvalid = join(baseDir, "no-meta");
    mkdirSync(wsValid, { recursive: true });
    mkdirSync(wsInvalid, { recursive: true });

    writeMeta(wsValid, {
      branch: "valid",
      index: 1,
      created_at: new Date().toISOString(),
      project: "test",
      repo_root: "/tmp/test",
    });

    const result = listWorkspaces(config);
    expect(result).toHaveLength(1);
    expect(result[0].meta.branch).toBe("valid");
  });
});

// ── ignoreStateDir ──────────────────────────────────────────────────────────

describe("ignoreStateDir", () => {
  test("creates .gitignore with the state folder entry", () => {
    const dir = tmpDir();
    expect(ignoreStateDir(dir)).toBe(true);
    expect(readFileSync(join(dir, ".gitignore"), "utf8")).toBe(".devhq/\n");
  });

  test("appends to an existing .gitignore, adding a missing trailing newline first", () => {
    const dir = tmpDir();
    writeFileSync(join(dir, ".gitignore"), "node_modules/");
    expect(ignoreStateDir(dir)).toBe(true);
    expect(readFileSync(join(dir, ".gitignore"), "utf8")).toBe("node_modules/\n.devhq/\n");
  });

  test("leaves a .gitignore that already lists it untouched", () => {
    const dir = tmpDir();
    writeFileSync(join(dir, ".gitignore"), "dist/\n  .devhq/  \n");
    expect(ignoreStateDir(dir)).toBe(false);
    expect(readFileSync(join(dir, ".gitignore"), "utf8")).toBe("dist/\n  .devhq/  \n");
  });
});

describe("mergeServiceEnvs", () => {
  test("its undo puts each .env back byte for byte, and removes one it made with its folders", () => {
    const dir = tmpDir();
    mkdirSync(join(dir, "web"));
    writeFileSync(join(dir, "web", ".env"), "# his\nCOLOR=custom\n");
    const undo = mergeServiceEnvs([
      { dir: join(dir, "web"), values: { COLOR: "managed" } },
      { dir: join(dir, "apps", "api"), values: { PORT: "30001" } },
    ]);
    expect(readFileSync(join(dir, "web", ".env"), "utf8")).toBe("# his\nCOLOR=managed\n");
    expect(readFileSync(join(dir, "apps", "api", ".env"), "utf8")).toBe("PORT=30001\n");
    undo();
    expect(readFileSync(join(dir, "web", ".env"), "utf8")).toBe("# his\nCOLOR=custom\n");
    expect(existsSync(join(dir, "apps"))).toBe(false);
  });

  test("a write that fails puts back the ones before it", () => {
    const dir = tmpDir();
    mkdirSync(join(dir, "web"));
    writeFileSync(join(dir, "web", ".env"), "COLOR=custom\n");
    // A folder where the .env would go: reading it fails.
    mkdirSync(join(dir, "api", ".env"), { recursive: true });
    expect(() =>
      mergeServiceEnvs([
        { dir: join(dir, "web"), values: { COLOR: "managed" } },
        { dir: join(dir, "api"), values: { PORT: "1" } },
      ]),
    ).toThrow(/EISDIR/);
    expect(readFileSync(join(dir, "web", ".env"), "utf8")).toBe("COLOR=custom\n");
  });
});
