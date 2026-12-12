import { describe, expect, test, beforeEach, afterEach } from "bun:test";
import { spawnSync } from "child_process";
import { join } from "path";
import { tmpDir, cleanupTmpDirs } from "./helpers";
import { setDbPath, resetDbPath } from "../src/core/db";
import { setUserConfigPath, resetUserConfigPath } from "../src/core/user-config";
import { registerProject, registerWorkspace } from "../src/core/registry";
import { createTicket } from "../src/core/tickets";
import { run } from "../src/commands/completion";

let testDir: string;

beforeEach(() => {
  testDir = tmpDir();
  setDbPath(join(testDir, "test.db"));
  setUserConfigPath(join(testDir, "user-config.yaml"));
});

afterEach(() => {
  resetDbPath();
  resetUserConfigPath();
  cleanupTmpDirs();
});

async function captureStdout(fn: () => Promise<void>): Promise<string> {
  const chunks: string[] = [];
  const orig = process.stdout.write.bind(process.stdout);
  const origLog = console.log;
  console.log = (...a: unknown[]) => chunks.push(a.map(String).join(" ") + "\n");
  process.stdout.write = ((data: string | Uint8Array) => {
    chunks.push(String(data));
    return true;
  }) as typeof process.stdout.write;
  try {
    await fn();
  } finally {
    process.stdout.write = orig;
    console.log = origLog;
  }
  return chunks.join("");
}

describe("completion <shell>", () => {
  test("zsh emits the cd wrapper + a compdef block", async () => {
    const out = await captureStdout(() => run(["zsh"]));
    expect(out).toContain("devhq() {");
    expect(out).toContain('builtin cd "$target"');
    // Wrapper intercepts the gated form, not the old top-level `devhq cd`.
    // The legacy `ws` alias was retired in favor of `workspace`.
    expect(out).toContain('"$1" = "workspace"');
    expect(out).not.toContain('"$1" = "ws"');
    expect(out).toContain("compdef _devhq devhq");
  });

  test("bash emits the cd wrapper + a complete -F block", async () => {
    const out = await captureStdout(() => run(["bash"]));
    expect(out).toContain("devhq() {");
    expect(out).toContain("complete -F _devhq devhq");
    expect(out).toContain("--list commands");
  });

  test("both shells complete watch's unit subcommands, and svc keeps only workspace services", async () => {
    for (const shell of ["zsh", "bash"]) {
      const out = await captureStdout(() => run([shell]));
      expect(out).toContain("install uninstall status");
      expect(out).toContain("start stop restart ps ls logs env urls open up down");
      expect(out).not.toMatch(/open up down install/);
    }
  });

  test("rejects unknown shell", async () => {
    expect(run(["fish"])).rejects.toThrow(/Unsupported shell/);
  });

  test("--help prints usage", async () => {
    const out = await captureStdout(() => run(["--help"]));
    expect(out).toContain("devhq completion");
  });
});

describe("completion --list", () => {
  test("commands lists gated top-level command names", async () => {
    const out = await captureStdout(() => run(["--list", "commands"]));
    const names = out.trim().split("\n");
    expect(names).toContain("init");
    expect(names).toContain("workspace");
    expect(names).toContain("service");
    expect(names).toContain("svc");
    expect(names).toContain("ticket");
    expect(names).toContain("projects");
    expect(names).toContain("upgrade");
    expect(names).toContain("watch");
    // start, stop and resume are the agent verbs (design §7), not shortcuts for svc's.
    expect(names).toEqual(expect.arrayContaining(["start", "stop", "resume"]));
    expect(new Set(names).size).toBe(names.length);
    // Top-level shortcuts for workspace verbs are intentionally gone
    expect(names).not.toContain("create");
    expect(names).not.toContain("cd");
    // `ws` was retired in favor of always saying `workspace`
    expect(names).not.toContain("ws");
  });

  test("ticket-statuses lists the state machine", async () => {
    const out = await captureStdout(() => run(["--list", "ticket-statuses"]));
    expect(out.trim().split("\n")).toEqual([
      "inbox", "refined", "in_progress", "blocked", "in_review", "done", "archived",
    ]);
  });

  test("tickets — empty when none exist", async () => {
    const out = await captureStdout(() => run(["--list", "tickets"]));
    expect(out).toBe("");
  });

  test("tickets — emits one slug per line", async () => {
    createTicket({ project: "p", title: "first" });
    createTicket({ project: "p", title: "second" });
    const out = await captureStdout(() => run(["--list", "tickets"]));
    expect(out.trim().split("\n").sort()).toEqual(["devhq-1", "devhq-2"]);
  });

  test("workspaces — emits one branch per line, deduped across projects", async () => {
    registerWorkspace("a", "/a", { dir: "/ws/x", branch: "feature-x", index: 1, created_at: "t" });
    registerWorkspace("a", "/a", { dir: "/ws/y", branch: "feature-y", index: 2, created_at: "t" });
    registerWorkspace("b", "/b", { dir: "/ws/x2", branch: "feature-x", index: 1, created_at: "t" }); // dupe branch name
    const out = await captureStdout(() => run(["--list", "workspaces"]));
    const branches = out.trim().split("\n");
    expect(branches.sort()).toEqual(["feature-x", "feature-y"]);
  });

  test("projects — emits sorted project names", async () => {
    registerProject("zebra", "/z");
    registerProject("apple", "/a");
    const out = await captureStdout(() => run(["--list", "projects"]));
    expect(out.trim().split("\n")).toEqual(["apple", "zebra"]);
  });

  test("rejects unknown --list kind", async () => {
    expect(run(["--list", "bogus"])).rejects.toThrow(/Unknown --list kind/);
  });

  test("--list with no kind throws", async () => {
    await expect(run(["--list"])).rejects.toThrow(/--list needs a value/);
  });
});

describe("emitted scripts are valid shell syntax", () => {
  test("bash -n accepts the bash output", async () => {
    const out = await captureStdout(() => run(["bash"]));
    const r = spawnSync("bash", ["-n"], { input: out, encoding: "utf8" });
    expect(r.status).toBe(0);
    expect(r.stderr).toBe("");
  });

  test("zsh -n accepts the zsh output (skipped if zsh not installed)", async () => {
    const probe = spawnSync("zsh", ["--version"]);
    if (probe.error || probe.status !== 0) {
      // CI runners often don't ship zsh; skip rather than fail.
      return;
    }
    const out = await captureStdout(() => run(["zsh"]));
    const r = spawnSync("zsh", ["-n"], { input: out, encoding: "utf8" });
    expect(r.status).toBe(0);
    expect(r.stderr).toBe("");
  });
});
