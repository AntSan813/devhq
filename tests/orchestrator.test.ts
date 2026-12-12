import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "fs";
import { join, resolve } from "path";
import { hcTerminal } from "../src/core/agents/terminal-hc";
import {
  ORCHESTRATOR_ROLE,
  PROJECT_LABEL,
  ROLE_LABEL,
} from "../src/core/agents/terminal";
import { PARENT_SESSION_VARS } from "../src/core/agents/harness/shared";
import { resetDbPath, setDbPath } from "../src/core/db";
import {
  listOrchestrators,
  ORCHESTRATOR_DEFAULT_HARNESS,
  ORCHESTRATOR_TEMPLATE,
  orchestratorArgv,
  orchestratorLabels,
  orchestratorTerminalName,
  renderOrchestratorBrief,
  startOrchestrator,
  stopOrchestrator,
} from "../src/core/orchestrator";
import { registerProject } from "../src/core/registry";
import { resetUserConfigPath, setUserConfigPath } from "../src/core/user-config";
import { DevhqError } from "../src/ui";
import { cleanupTmpDirs, tmpDir } from "./helpers";
import { makeStandins, type Standins } from "./standins";

const ENTRY = resolve(import.meta.dir, "../src/index.ts");

let savedDevhqHome: string | undefined;
let home: string;
let repoDir: string;
let standins: Standins;

function makeBackends(s: Standins) {
  const hc = hcTerminal({ env: { ...process.env, ...s.env } });
  return { hc, tmux: { ...hc, id: "tmux" as const, attach: undefined } };
}

beforeEach(() => {
  savedDevhqHome = process.env.DEVHQ_HOME;
  home = tmpDir();
  process.env.DEVHQ_HOME = home;
  setDbPath(join(home, ".devhq", "devhq.db"));
  setUserConfigPath(join(home, ".devhq", "config.yaml"));

  repoDir = join(tmpDir(), "ledger-api");
  mkdirSync(repoDir, { recursive: true });
  registerProject("ledger-api", repoDir);

  standins = makeStandins({
    hc: {
      terminals: [
        { address: "t1", argv: ["env", "--", "claude"], cwd: "/ws/app/a", status: { state: "idle", app: "claude-code" } },
      ],
      run: {
        claude: { status: { state: "idle", app: "claude-code" } },
        agy: { status: { state: "idle", app: "antigravity" } },
      },
    },
  });
});

afterEach(() => {
  resetDbPath();
  resetUserConfigPath();
  if (savedDevhqHome === undefined) delete process.env.DEVHQ_HOME;
  else process.env.DEVHQ_HOME = savedDevhqHome;
  cleanupTmpDirs();
});

describe("ORCHESTRATOR.md template & pure helpers", () => {
  test("bundled ORCHESTRATOR.md is crisp (~25 lines) and harness-agnostic", () => {
    const raw = readFileSync(ORCHESTRATOR_TEMPLATE, "utf8");
    const lines = raw.trimEnd().split("\n");
    expect(lines.length).toBeGreaterThanOrEqual(18);
    expect(lines.length).toBeLessThanOrEqual(32);
    expect(raw).toContain("{{project}}");
    expect(raw).toContain("{{repoPath}}");
    expect(raw).toContain("<10s");
    expect(raw).toContain("devhq chrome reply");
    expect(raw).toContain("devhq chrome thread new");
    expect(raw).toContain("--user-reply");
    expect(raw).toContain("--ticket <slug>");
    expect(raw).toContain("devhq ticket status <slug> done");
  });

  test("renderOrchestratorBrief substitutes placeholders safely and honors user override under ~/.devhq/templates/agents/", () => {
    const rendered = renderOrchestratorBrief({ project: "ledger-api", repoPath: "/home/dev/projects/$ledger-api" });
    expect(rendered).toContain("# ledger-api Orchestrator");
    expect(rendered).toContain("`/home/dev/projects/$ledger-api`");
    expect(rendered).not.toContain("{{project}}");
    expect(rendered).not.toContain("{{repoPath}}");

    const overrideDir = join(home, ".devhq", "templates", "agents");
    mkdirSync(overrideDir, { recursive: true });
    writeFileSync(join(overrideDir, "ORCHESTRATOR.md"), "Custom brief for {{project}} at {{repoPath}}\n");
    expect(renderOrchestratorBrief({ project: "ledger-api", repoPath: repoDir })).toBe(
      `Custom brief for ledger-api at ${repoDir}`,
    );
  });

  test("orchestratorTerminalName always satisfies hc --name constraints (1-32 of a-z0-9-_)", () => {
    for (const name of ["ledger-api", "roastery-web", "My.Super.Very.Long.Project.Name.2026", "___"]) {
      const termName = orchestratorTerminalName(name);
      expect(termName).toMatch(/^[a-z0-9_-]{1,32}$/);
      expect(termName.endsWith("-orchestrator")).toBe(true);
    }
    expect(orchestratorTerminalName("ledger-api")).toBe("ledger-api-orchestrator");
    expect(orchestratorTerminalName("roastery-web")).toBe("roastery-web-orchestrator");
  });

  test("orchestratorArgv defaults to claude and supports config and per-call harness/model overrides", () => {
    expect(ORCHESTRATOR_DEFAULT_HARNESS).toBe("claude");
    const def = orchestratorArgv({ project: "ledger-api", repoPath: repoDir });
    expect(def.argv[0]).toBe("claude");
    expect(def.argv[1]).toBe("--");
    expect(def.argv[2]).toContain("# ledger-api Orchestrator");
    expect(def.argv[2]).toContain(repoDir);
    expect(def.unset).toEqual([...PARENT_SESSION_VARS, "ANTHROPIC_API_KEY"]);

    // Configured in ~/.devhq/config.yaml
    mkdirSync(join(home, ".devhq"), { recursive: true });
    writeFileSync(join(home, ".devhq", "config.yaml"), "orchestrator_harness: codex\norchestrator_model: o3\n");
    setUserConfigPath(join(home, ".devhq", "config.yaml"));
    const fromCfg = orchestratorArgv({ project: "ledger-api", repoPath: repoDir });
    expect(fromCfg.argv.slice(0, 5)).toEqual(["codex", "--no-alt-screen", "--no-daemon", "--model", "o3"]);
    expect(fromCfg.unset).toEqual([...PARENT_SESSION_VARS, "CODEX_API_KEY", "OPENAI_API_KEY"]);

    // Explicit per-call override wins over config.yaml
    const explicit = orchestratorArgv({ project: "ledger-api", repoPath: repoDir, harness: "agy", model: "gemini-2.5-pro" });
    expect(explicit.argv.slice(0, 4)).toEqual(["agy", "--model", "gemini-2.5-pro", "--prompt-interactive"]);
    expect(explicit.unset).toEqual([...PARENT_SESSION_VARS]);
  });

  test("orchestratorLabels tags devhq.role=orchestrator and devhq.project", () => {
    expect(orchestratorLabels("ledger-api")).toEqual({
      [ROLE_LABEL]: ORCHESTRATOR_ROLE,
      [PROJECT_LABEL]: "ledger-api",
      where: "Orchestrators / ledger-api Orchestrator",
    });
  });
});

describe("startOrchestrator, listOrchestrators, stopOrchestrator", () => {
  test("starts once, reuses on repeat and concurrent calls, never calls hc.send, and stops cleanly", async () => {
    const backends = makeBackends(standins);

    // 1. First start launches a new Herdr terminal in the project's repo dir.
    const first = await startOrchestrator({ project: "ledger-api", backends });
    expect(first.created).toBe(true);
    expect(first.project).toBe("ledger-api");
    expect(first.repoPath).toBe(repoDir);
    expect(first.name).toBe("ledger-api Orchestrator");
    expect(first.terminalName).toBe("ledger-api-orchestrator");
    expect(first.terminal).toMatch(/^t[0-9a-z]+$/);
    expect(first.attach).toEqual(["hc", "attach", first.terminal]);

    const runCalls = standins.calls("hc").filter((c) => c.argv[0] === "run");
    expect(runCalls).toHaveLength(1);
    expect(runCalls[0].argv).toContain("--label");
    expect(runCalls[0].argv).toContain(`${ROLE_LABEL}=${ORCHESTRATOR_ROLE}`);
    expect(runCalls[0].argv).toContain(`${PROJECT_LABEL}=ledger-api`);
    expect(runCalls[0].argv).toContain("--cwd");
    expect(runCalls[0].argv).toContain(repoDir);
    expect(runCalls[0].argv).toContain("--name");
    expect(runCalls[0].argv).toContain("ledger-api-orchestrator");
    expect(runCalls[0].argv).toContain("claude");

    // 2. Second start for the same project reuses the existing terminal — strictly idempotent.
    const second = await startOrchestrator({ project: "ledger-api", backends });
    expect(second.created).toBe(false);
    expect(second.terminal).toBe(first.terminal);
    expect(standins.calls("hc").filter((c) => c.argv[0] === "run")).toHaveLength(1);

    // 3. listOrchestrators returns only live orchestrators (excludes regular claude session t1).
    const listed = await listOrchestrators({ backends });
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({
      project: "ledger-api",
      terminal: first.terminal,
      name: "ledger-api Orchestrator",
      repoPath: repoDir,
    });

    // 4. Zero hc send calls.
    expect(standins.calls("hc").filter((c) => c.argv[0] === "send")).toEqual([]);

    // 5. stopOrchestrator kills it; stopping again is a clean idempotent no-op.
    const stopped = await stopOrchestrator({ project: "ledger-api", backends });
    expect(stopped).toEqual({ project: "ledger-api", stopped: true, killed: [first.terminal] });
    expect(await listOrchestrators({ backends })).toEqual([]);

    const stoppedAgain = await stopOrchestrator({ project: "ledger-api", backends });
    expect(stoppedAgain).toEqual({ project: "ledger-api", stopped: false, killed: [] });
  });

  test("concurrent starts for the same project spawn only one terminal", async () => {
    const backends = makeBackends(standins);
    const [a, b] = await Promise.all([
      startOrchestrator({ project: "ledger-api", backends }),
      startOrchestrator({ project: "ledger-api", backends }),
    ]);
    expect(a.terminal).toBe(b.terminal);
    expect([a.created, b.created].sort()).toEqual([false, true]);
    expect(standins.calls("hc").filter((c) => c.argv[0] === "run")).toHaveLength(1);
  });

  test("rejects unknown project and missing repo directory with DevhqError", async () => {
    const backends = makeBackends(standins);
    await expect(startOrchestrator({ project: "does-not-exist", backends })).rejects.toMatchObject({
      code: "UNKNOWN_PROJECT",
    });

    registerProject("ghost", join(tmpDir(), "missing-repo"));
    await expect(startOrchestrator({ project: "ghost", backends })).rejects.toMatchObject({
      code: "PROJECT_REPO_MISSING",
    });

    await expect(stopOrchestrator({ project: "does-not-exist", backends })).rejects.toBeInstanceOf(DevhqError);
  });
});

describe("CLI `devhq orchestrator` and shell completions", () => {
  function runCli(args: string[]) {
    const proc = Bun.spawnSync([process.execPath, "run", ENTRY, ...args], {
      env: { ...process.env, ...standins.env, DEVHQ_HOME: home },
      stdout: "pipe",
      stderr: "pipe",
    });
    return {
      code: proc.exitCode,
      stdout: proc.stdout.toString("utf8"),
      stderr: proc.stderr.toString("utf8"),
    };
  }

  test("start / list / stop --json round-trip and invalid project JSON error", () => {
    const s1 = runCli(["orchestrator", "start", "ledger-api", "--json"]);
    expect(s1.code).toBe(0);
    const j1 = JSON.parse(s1.stdout) as { ok: boolean; created: boolean; project: string; terminal: string; name: string };
    expect(j1).toMatchObject({ ok: true, created: true, project: "ledger-api", name: "ledger-api Orchestrator" });

    const s2 = runCli(["orchestrator", "start", "ledger-api", "--json"]);
    expect(s2.code).toBe(0);
    const j2 = JSON.parse(s2.stdout) as { ok: boolean; created: boolean; terminal: string };
    expect(j2).toMatchObject({ ok: true, created: false, terminal: j1.terminal });

    const ls = runCli(["orchestrator", "list", "--json"]);
    expect(ls.code).toBe(0);
    const jls = JSON.parse(ls.stdout) as { ok: boolean; orchestrators: { project: string; terminal: string }[] };
    expect(jls.ok).toBe(true);
    expect(jls.orchestrators).toEqual([expect.objectContaining({ project: "ledger-api", terminal: j1.terminal })]);

    const st = runCli(["orchestrator", "stop", "ledger-api", "--json"]);
    expect(st.code).toBe(0);
    expect(JSON.parse(st.stdout)).toEqual({ ok: true, project: "ledger-api", stopped: true, killed: [j1.terminal] });

    const bad = runCli(["orchestrator", "start", "unknown-proj", "--json"]);
    expect(bad.code).not.toBe(0);
    expect(JSON.parse(bad.stdout)).toMatchObject({ ok: false, error: { code: "UNKNOWN_PROJECT" } });
  });

  test("shell completion lists orchestrator command and project completions", () => {
    const cmds = runCli(["completion", "--list", "commands"]);
    expect(cmds.code).toBe(0);
    expect(cmds.stdout.trim().split("\n")).toContain("orchestrator");

    const zsh = runCli(["completion", "zsh"]);
    expect(zsh.code).toBe(0);
    expect(zsh.stdout).toContain("orchestrator)");
    expect(zsh.stdout).toContain("start list stop");

    const bash = runCli(["completion", "bash"]);
    expect(bash.code).toBe(0);
    expect(bash.stdout).toContain("orchestrator)");
    expect(bash.stdout).toContain("start list stop");
  });
});
