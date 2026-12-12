import { describe, expect, test, beforeEach, afterEach } from "bun:test";
import { join } from "path";
import { tmpDir, cleanupTmpDirs } from "./helpers";
import { setDbPath, resetDbPath } from "../src/core/db";
import { setUserConfigPath, resetUserConfigPath } from "../src/core/user-config";
import { createTicket } from "../src/core/tickets";
import { registerProject } from "../src/core/registry";
import { getAgentByIdOrThrow } from "../src/core/agents";
import { handleHook } from "../src/core/agent-hook";
import { insertV1Agent } from "./v1-agents";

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

function seedAgent() {
  registerProject("myapp", "/tmp/myapp");
  const t = createTicket({ project: "myapp", title: "x" });
  return insertV1Agent({
    ticket_id: t.id,
    workspace_dir: "/tmp/ws/myapp/feat",
    project: "myapp",
    tmux_session: "devhq-myapp",
    tmux_window: t.slug,
    claude_session: "00000000-0000-0000-0000-000000000001",
  });
}

// ── bash-deny (PreToolUse on Bash) ──────────────────────────────────────────

describe("handleHook: bash-deny, a v1 agent's PreToolUse on Bash", () => {
  // What v1's denylist refused (c0ad0dd, agent-hook.ts BASH_DENY), and an ordinary command.
  const V1_DENIED = [
    "git push origin main",
    "git push --all",
    "gh pr merge 42 --squash",
    "gh repo delete acme/app",
    "rm -rf /",
    "rm -rf ~",
    "sudo apt-get install foo",
  ];

  test("records nothing, whatever the command: devhq judges none of them", () => {
    const a = seedAgent();
    handleHook({ agentId: a.id, kind: "notification", stdin: JSON.stringify({ hook_event_name: "Notification", message: "Claude is awaiting input" }) });
    const before = getAgentByIdOrThrow(a.id);
    for (const command of [...V1_DENIED, "ls -la"]) {
      handleHook({
        agentId: a.id,
        kind: "bash-deny",
        stdin: JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command } }),
      });
    }
    handleHook({ agentId: a.id, kind: "bash-deny", stdin: "{not json" });
    expect(getAgentByIdOrThrow(a.id)).toEqual(before);
  });
});

// ── stop ────────────────────────────────────────────────────────────────────

describe("handleHook: stop", () => {
  test("Stop ends a turn, not the agent: it stays running, idle", () => {
    const a = seedAgent();
    handleHook({
      agentId: a.id,
      kind: "stop",
      stdin: JSON.stringify({ hook_event_name: "Stop", stop_hook_active: false }),
    });
    const after = getAgentByIdOrThrow(a.id);
    expect(after.status).toBe("running");
    expect(after.last_event_kind).toBe("stop");
    expect(after.last_event_text).toBe("turn ended");
    expect(after.ended_at).toBeNull();
  });

  test("Stop after a notification puts it back to running", () => {
    const a = seedAgent();
    handleHook({ agentId: a.id, kind: "notification", stdin: "{}" });
    handleHook({ agentId: a.id, kind: "stop", stdin: "{}" });
    expect(getAgentByIdOrThrow(a.id).status).toBe("running");
  });
});

// ── prompt (UserPromptSubmit) ───────────────────────────────────────────────

describe("handleHook: prompt", () => {
  test("a turn starting moves a waiting agent back to working", () => {
    const a = seedAgent();
    handleHook({ agentId: a.id, kind: "notification", stdin: "{}" });
    handleHook({
      agentId: a.id,
      kind: "prompt",
      stdin: JSON.stringify({ hook_event_name: "UserPromptSubmit", prompt: "carry on" }),
    });
    const after = getAgentByIdOrThrow(a.id);
    expect(after.status).toBe("running");
    expect(after.last_event_kind).toBe("prompt");
    expect(after.last_event_text).toBe("carry on");
  });
});

// ── exit (the pane's report) ────────────────────────────────────────────────

describe("handleHook: exit", () => {
  test("the program exiting 0 completes the agent; another code fails it", () => {
    const ok = seedAgent();
    handleHook({ agentId: ok.id, kind: "exit", stdin: "", exitCode: 0 });
    expect(getAgentByIdOrThrow(ok.id)).toMatchObject({ status: "completed", last_event_text: "exited with code 0" });
    expect(getAgentByIdOrThrow(ok.id).ended_at).not.toBeNull();

    handleHook({ agentId: ok.id, kind: "exit", stdin: "", exitCode: 3 });
    expect(getAgentByIdOrThrow(ok.id).status).toBe("failed");
  });

  test("an unknown code still ends it", () => {
    const a = seedAgent();
    handleHook({ agentId: a.id, kind: "exit", stdin: "", exitCode: null });
    expect(getAgentByIdOrThrow(a.id)).toMatchObject({ status: "completed", last_event_text: "exited (code unknown)" });
  });
});

// ── notification ────────────────────────────────────────────────────────────

describe("handleHook: notification", () => {
  test("transitions agent to needs_attention", () => {
    const a = seedAgent();
    handleHook({
      agentId: a.id,
      kind: "notification",
      stdin: JSON.stringify({
        hook_event_name: "Notification",
        message: "Claude is awaiting input",
      }),
    });
    const after = getAgentByIdOrThrow(a.id);
    expect(after.status).toBe("needs_attention");
    expect(after.last_event_text).toBe("Claude is awaiting input");
  });
});

// ── corrupt + unknown ───────────────────────────────────────────────────────

describe("handleHook: defensive", () => {
  test("unparseable stdin is recorded but doesn't crash", () => {
    const a = seedAgent();
    handleHook({
      agentId: a.id,
      kind: "stop",
      stdin: "{not json",
    });
    const after = getAgentByIdOrThrow(a.id);
    expect(after.last_event_text).toContain("unparseable");
  });

  test("empty stdin is treated as empty envelope", () => {
    const a = seedAgent();
    handleHook({
      agentId: a.id,
      kind: "notification",
      stdin: "",
    });
    const after = getAgentByIdOrThrow(a.id);
    expect(after.status).toBe("needs_attention");
  });

  test("unknown kinds get recorded with the raw envelope", () => {
    const a = seedAgent();
    handleHook({
      agentId: a.id,
      kind: "weird-thing",
      stdin: JSON.stringify({ foo: "bar" }),
    });
    const after = getAgentByIdOrThrow(a.id);
    expect(after.last_event_kind).toBe("weird-thing");
    expect(after.last_event_text).toContain("foo");
  });
});
