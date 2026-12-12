import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "child_process";
import { existsSync, mkdirSync, writeFileSync } from "fs";
import { homedir, tmpdir } from "os";
import { join, resolve } from "path";
import { dbPath, resetDbPath } from "../src/core/db";
import { devhqDir } from "../src/core/paths";
import { cleanupTmpDirs, tmpDir } from "./helpers";

const SRC = resolve(import.meta.dir, "..", "src");
const ENTRY = join(SRC, "index.ts");
const PRELOAD = join(import.meta.dir, "home.ts");

afterEach(() => cleanupTmpDirs());

// tests/home.ts, preloaded first: the run's own home, never the one the suite was started under.
describe("the run's home", () => {
  const home = process.env.HOME!;

  test("is a fresh temporary folder, as HOME and DEVHQ_HOME both", () => {
    expect(home.startsWith(join(tmpdir(), "devhq-test-home-"))).toBe(true);
    expect(process.env.DEVHQ_HOME).toBe(home);
    expect(home).not.toBe(homedir());
  });

  test("holds devhq's data folder, and the ledger every module opens by default", () => {
    expect(devhqDir()).toBe(join(home, ".devhq"));
    resetDbPath();
    expect(dbPath()).toBe(join(home, ".devhq", "devhq.db"));
  });

  test("gives git an identity and a default branch, from its own .gitconfig", () => {
    const get = (key: string) => spawnSync("git", ["config", "--global", key], { env: process.env, encoding: "utf8" }).stdout.trim();
    expect(get("user.email")).toBe("tests@devhq.invalid");
    expect(get("init.defaultBranch")).toBe("main");
  });

  test("leaves no variable pointing a reader back at the invoking home: Claude's and Codex's folders, the XDG folders, git's config, an agent's launch (review s2f #6)", () => {
    // An invoking home with a marker where each of those variables points.
    const invoking = tmpDir();
    const claude = join(invoking, "claude-config");
    mkdirSync(claude);
    const usage = { five_hour: { utilization: 77, resets_at: null }, seven_day: null };
    writeFileSync(join(claude, ".claude.json"), JSON.stringify({ cachedUsageUtilization: { fetchedAtMs: Date.now(), utilization: usage } }));
    mkdirSync(join(invoking, ".config", "git"), { recursive: true });
    writeFileSync(join(invoking, ".config", "git", "config"), "[devhq]\n\tmarker = from-the-invoking-xdg\n");
    writeFileSync(join(invoking, "gitconfig"), "[user]\n\temail = someone@invoking.invalid\n");
    const inherited = {
      CLAUDE_CONFIG_DIR: claude,
      CODEX_HOME: join(invoking, ".codex"),
      XDG_CONFIG_HOME: join(invoking, ".config"),
      XDG_DATA_HOME: join(invoking, ".local", "share"),
      XDG_STATE_HOME: join(invoking, ".local", "state"),
      XDG_CACHE_HOME: join(invoking, ".cache"),
      GIT_CONFIG_GLOBAL: join(invoking, "gitconfig"),
      DEVHQ_LAUNCH_ID: "the-invoking-agent's",
    };
    // A run started from there: the preload, then what a test would read.
    const probe = join(tmpDir(), "probe.ts");
    writeFileSync(
      probe,
      `import { spawnSync } from "child_process";
import { claudeUsage } from ${JSON.stringify(join(SRC, "core", "agents", "usage.ts"))};
const git = (key: string) => spawnSync("git", ["config", key], { env: process.env, encoding: "utf8" }).stdout.trim();
console.log(JSON.stringify({
  left: ${JSON.stringify(Object.keys(inherited))}.filter((k) => process.env[k] !== undefined),
  fuel: await claudeUsage(),
  email: git("user.email"),
  marker: git("devhq.marker"),
}));
`,
    );
    const r = spawnSync(process.execPath, ["--preload", PRELOAD, probe], { cwd: tmpDir(), env: { ...process.env, ...inherited }, encoding: "utf8" });
    expect(r.stderr).toBe("");
    expect(JSON.parse(r.stdout)).toEqual({ left: [], fuel: null, email: "tests@devhq.invalid", marker: "" });
  });

  test("leaves nothing naming the session the suite was started from: its launch id, each harness's session id, its hc terminal", () => {
    const inherited = {
      DEVHQ_LAUNCH_ID: "the-invoking-agent's",
      CLAUDE_CODE_SESSION_ID: "the-invoking-claude-session",
      CODEX_THREAD_ID: "the-invoking-codex-session",
      PI_SESSION_ID: "the-invoking-pi-session",
      ANTIGRAVITY_CONVERSATION_ID: "the-invoking-agy-session",
      HC_TERMINAL_ID: "t1h",
      HC_TERMINAL_SOCKET: join(tmpDir(), "hc.sock"),
      HC_SCOPE: "the-invoking-scope",
    };
    const probe = join(tmpDir(), "probe.ts");
    writeFileSync(probe, `console.log(JSON.stringify(${JSON.stringify(Object.keys(inherited))}.filter((k) => process.env[k] !== undefined)));\n`);
    const r = spawnSync(process.execPath, ["--preload", PRELOAD, probe], { cwd: tmpDir(), env: { ...process.env, ...inherited }, encoding: "utf8" });
    expect(r.stderr).toBe("");
    expect(JSON.parse(r.stdout)).toEqual([]);
  });

  test("is the home of a devhq a test runs with its environment", () => {
    const r = spawnSync(process.execPath, ["run", ENTRY, "task", "list", "--all", "--json"], { env: process.env, encoding: "utf8" });
    expect(r.status).toBe(0);
    expect(existsSync(join(home, ".devhq", "devhq.db"))).toBe(true);
  });
});
