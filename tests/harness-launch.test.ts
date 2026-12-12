/**
 * Each harness's command line (Harness.sessionArgv, design §5.2): every
 * combination of trust, kickoff and resume, interactive only, argv never a
 * shell string.
 */
import { describe, expect, test } from "bun:test";
import { HARNESS, LAUNCH_LINES, type SessionOptions, type WorkspaceInfo } from "../src/core/agents/harness";
import { codexOverrides, toml } from "../src/core/agents/harness/codex";
import { devhqArgv, PARENT_SESSION_VARS } from "../src/core/agents/harness/shared";
import { HARNESSES, type HarnessId } from "../src/core/harness-id";

const ws: WorkspaceInfo = { root: "/home/me/workspaces/app/feat", machine: null };
const base: SessionOptions = { workspace: ws, launchId: "L-1", trust: "ask", kickoff: true };

/** Each harness's word for "permission prompts off", and how it resumes. */
const AUTO: Record<HarnessId, string[]> = {
  claude: ["--permission-mode", "bypassPermissions"],
  codex: ["--dangerously-bypass-approvals-and-sandbox"],
  pi: [],
  agy: ["--dangerously-skip-permissions"],
};
const RESUME: Record<HarnessId, (id: string) => string[]> = {
  claude: (id) => ["--resume", id],
  codex: (id) => ["resume", id],
  pi: (id) => ["--session", id],
  agy: (id) => ["--conversation", id],
};

/** Whether `part` appears in `argv` as consecutive words. */
const has = (argv: readonly string[], part: readonly string[]) =>
  part.length === 0 || argv.some((_, i) => part.every((w, j) => argv[i + j] === w));

const combos = (["ask", "auto"] as const).flatMap((trust) =>
  [true, false].flatMap((kickoff) => [undefined, { sessionId: "S-9" }].map((resume) => ({ trust, kickoff, resume }))),
);

describe.each([...HARNESSES])("%s's command line", (id) => {
  const h = HARNESS[id];

  test.each(combos.map((c) => [`trust ${c.trust}, kickoff ${c.kickoff}, ${c.resume ? "resume" : "new"}`, c] as const))("%s", (_, c) => {
    const { argv, env, unset } = h.sessionArgv({ ...base, ...c });
    expect(argv[0]).toBe(h.binary);
    expect(argv.every((w) => typeof w === "string")).toBe(true);
    // Interactive only: never a print mode, exec or SDK entry.
    for (const word of ["-p", "--print", "--prompt", "exec", "--output-format", "--mode"]) expect(argv).not.toContain(word);

    // Trust auto turns the harness's own prompts off; ask leaves them as he set them.
    const auto = AUTO[id];
    if (auto.length > 0) expect(has(argv, auto)).toBe(c.trust === "auto");

    // Resume by id, as the CLI does it.
    expect(has(argv, RESUME[id]("S-9"))).toBe(c.resume !== undefined);

    // The launch line: none when it opens idle, the resume line for a resume, and always last.
    const line = !c.kickoff ? null : c.resume ? LAUNCH_LINES.resume : LAUNCH_LINES.kickoff;
    for (const l of Object.values(LAUNCH_LINES)) expect(argv.includes(l)).toBe(l === line);
    if (line) expect(argv.at(-1)).toBe(line);

    // Its hooks find the run by the launch id; no session devhq starts inherits another's markers.
    expect(env).toEqual({ DEVHQ_LAUNCH_ID: "L-1" });
    for (const v of PARENT_SESSION_VARS) expect(unset).toContain(v);
  });

  test("pi has no permission prompts, so trust doesn't change its command line", () => {
    if (id !== "pi") return;
    expect(h.sessionArgv({ ...base, trust: "auto" })).toEqual(h.sessionArgv({ ...base, trust: "ask" }));
  });

  test("model and effort pass through; a remote chat name only where it can have one", () => {
    const { argv } = h.sessionArgv({ ...base, model: "m-1", effort: "high", remoteName: "app feat" });
    expect(argv).toContain("m-1");
    expect(argv.some((w) => w === "high" || w.endsWith('"high"'))).toBe(true);
    expect(has(argv, ["--remote-control", "app feat"])).toBe(h.can.remoteChat);
  });
});

describe("Claude", () => {
  test("in full: the workspace's settings and MCP config, Remote Control, and the line after --", () => {
    const { argv, unset } = HARNESS.claude.sessionArgv({
      ...base,
      trust: "auto",
      remoteName: "devhq feat",
      model: "opus",
      effort: "xhigh",
      resume: { sessionId: "5e1f" },
    });
    expect(argv).toEqual([
      "claude",
      "--settings",
      `${ws.root}/.devhq/claude-settings.json`,
      "--mcp-config",
      `${ws.root}/.devhq/mcp.json`,
      "--permission-mode",
      "bypassPermissions",
      "--remote-control",
      "devhq feat",
      "--model",
      "opus",
      "--effort",
      "xhigh",
      "--resume",
      "5e1f",
      // --mcp-config takes several values: the line follows -- so it can't be read as one.
      "--",
      LAUNCH_LINES.resume,
    ]);
    // An API key would bill the API, not his subscription.
    expect(unset).toContain("ANTHROPIC_API_KEY");
  });

  test("opened idle, ask: nothing after the flags", () => {
    expect(HARNESS.claude.sessionArgv({ ...base, kickoff: false }).argv).toEqual([
      "claude",
      "--settings",
      `${ws.root}/.devhq/claude-settings.json`,
      "--mcp-config",
      `${ws.root}/.devhq/mcp.json`,
    ]);
  });
});

describe("Codex", () => {
  const parsed = (value: string) => (Bun.TOML.parse(`v = ${value}`) as { v: unknown }).v;
  const override = (argv: string[], key: string) => {
    const i = argv.findIndex((w, j) => argv[j - 1] === "-c" && w.startsWith(`${key}=`));
    return i === -1 ? undefined : parsed(argv[i].slice(key.length + 1));
  };

  test("in full: no alt screen, no daemon, its wiring as -c overrides, resume before the line", () => {
    const { argv, unset } = HARNESS.codex.sessionArgv({ ...base, trust: "auto", model: "gpt-x", effort: "high", resume: { sessionId: "019a" } });
    expect(argv.slice(0, 3)).toEqual(["codex", "--no-alt-screen", "--no-daemon"]);
    expect(argv.slice(-3)).toEqual(["resume", "019a", LAUNCH_LINES.resume]);
    expect(argv).toContain("--dangerously-bypass-hook-trust");
    expect(has(argv, ["--model", "gpt-x"])).toBe(true);
    expect(override(argv, "model_reasoning_effort")).toBe("high");
    expect(unset).toEqual(expect.arrayContaining(["CODEX_API_KEY", "OPENAI_API_KEY"]));

    const [bun, ...devhq] = devhqArgv();
    expect(override(argv, "mcp_servers.devhq")).toEqual({
      command: bun,
      args: [...devhq, "mcp", ws.root],
      env: { DEVHQ_HOME: expect.any(String) },
      default_tools_approval_mode: "approve",
    });
    expect(override(argv, "projects")).toEqual({ [ws.root]: { trust_level: "trusted" } });
    const hook = (event: string) => (override(argv, `hooks.${event}`) as { hooks: { type: string; command: string }[] }[])[0].hooks[0];
    expect(hook("SessionStart")).toMatchObject({ type: "command", command: expect.stringContaining(" agent hook session-start codex") });
    // The identity hook is the only one devhq gives it.
    expect(argv.filter((w, j) => argv[j - 1] === "-c" && w.startsWith("hooks.")).map((w) => w.slice(0, w.indexOf("=")))).toEqual(["hooks.SessionStart"]);
  });

  test("a workspace path with dots, spaces and quotes stays one key", () => {
    const odd: WorkspaceInfo = { root: `/tmp/a.b/c d/"q'\\x`, machine: null };
    const projects = codexOverrides(odd).find((c) => c.startsWith("projects="))!;
    expect(parsed(projects.slice("projects=".length))).toEqual({ [odd.root]: { trust_level: "trusted" } });
  });

  test("toml: what Bun's TOML parser reads back is what went in", () => {
    const value = {
      plain: "a",
      "dotted.key": "b",
      "spaced key": ["x", "y \"z\"", "back\\slash", "new\nline", "tab\t", "del\x7f", "é ✓"],
      n: 3,
      yes: true,
      nested: { deeper: [{ k: "v" }] },
    };
    expect(parsed(toml(value))).toEqual(value);
  });
});

test("pi and agy: the line where each takes one", () => {
  expect(HARNESS.pi.sessionArgv(base).argv).toEqual(["pi", "--approve", "--", LAUNCH_LINES.kickoff]);
  expect(HARNESS.agy.sessionArgv({ ...base, trust: "auto" }).argv).toEqual([
    "agy",
    "--dangerously-skip-permissions",
    "--prompt-interactive",
    LAUNCH_LINES.kickoff,
  ]);
});

test("what each can do, as design §5.2's tiers say", () => {
  expect(Object.fromEntries(HARNESSES.map((id) => [id, HARNESS[id].can]))).toEqual({
    claude: { identity: true, tools: true, resume: true, remoteChat: true, usage: true },
    codex: { identity: true, tools: true, resume: true, remoteChat: false, usage: true },
    pi: { identity: false, tools: false, resume: true, remoteChat: false, usage: false },
    agy: { identity: false, tools: false, resume: true, remoteChat: false, usage: true },
  });
  for (const id of HARNESSES) expect(typeof HARNESS[id].usage === "function").toBe(HARNESS[id].can.usage);
});
