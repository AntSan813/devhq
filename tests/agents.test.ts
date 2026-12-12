import { describe, expect, test, beforeEach, afterEach } from "bun:test";
import { join } from "path";
import { tmpDir, cleanupTmpDirs, fakeTmux } from "./helpers";
import type { TmuxRunner } from "../src/core/tmux";
import { setDbPath, resetDbPath, getDb } from "../src/core/db";
import { setUserConfigPath, resetUserConfigPath } from "../src/core/user-config";
import { createTicket } from "../src/core/tickets";
import { registerProject } from "../src/core/registry";
import {
  getActiveAgentForTicket,
  getAgentById,
  listAgents,
  liveAgents,
  markAgentStopped,
  recordAgentEvent,
  stopAgent,
} from "../src/core/agents";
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

function makeTicketAndProject() {
  registerProject("myapp", "/tmp/myapp");
  return createTicket({ project: "myapp", title: "Add login" });
}

const baseInput = (ticketId: number) => ({
  ticket_id: ticketId,
  workspace_dir: "/tmp/ws/myapp/feat-login",
  project: "myapp",
  tmux_session: "devhq-myapp",
  tmux_window: "devhq-1",
  claude_session: "00000000-0000-0000-0000-000000000001",
});

// ── getActiveAgentForTicket ─────────────────────────────────────────────────

describe("getActiveAgentForTicket", () => {
  // baseInput's agent shares its project's session (from before per-ticket
  // sessions), so its window is what has to exist.
  const ITS_WINDOW = "devhq-myapp:devhq-1";

  test("returns the agent whose window exists", () => {
    const t = makeTicketAndProject();
    const a = insertV1Agent(baseInput(t.id));
    expect(getActiveAgentForTicket(t.id, fakeTmux([ITS_WINDOW]).runner)?.id).toBe(a.id);
  });

  test("returns null when the ticket has no agent, without asking tmux", () => {
    const t = makeTicketAndProject();
    const tmux = fakeTmux([ITS_WINDOW]);
    expect(getActiveAgentForTicket(t.id, tmux.runner)).toBeNull();
    expect(tmux.calls).toEqual([]);
  });

  test("a live agent is active whatever its last hook said", () => {
    const t = makeTicketAndProject();
    const a = insertV1Agent(baseInput(t.id));
    for (const status of ["needs_attention", "completed", "failed"] as const) {
      recordAgentEvent({ agent_id: a.id, kind: "x", status });
      expect(getActiveAgentForTicket(t.id, fakeTmux([ITS_WINDOW]).runner)?.id).toBe(a.id);
    }
  });

  test("an agent whose window is gone is not active, even marked running", () => {
    const t = makeTicketAndProject();
    insertV1Agent(baseInput(t.id));
    expect(getActiveAgentForTicket(t.id, fakeTmux(["devhq-myapp:other"]).runner)).toBeNull();
  });

  test("an agent owning its session is live while the session is, its window or not", () => {
    const t = makeTicketAndProject();
    const a = insertV1Agent({ ...baseInput(t.id), tmux_session: "devhq-devhq-1" });
    expect(getActiveAgentForTicket(t.id, fakeTmux(["devhq-devhq-1:_devhq"]).runner)?.id).toBe(a.id);
    expect(getActiveAgentForTicket(t.id, fakeTmux([]).runner)).toBeNull();
  });

  test("no tmux server running means nothing is live; another failure is not 'gone'", () => {
    const t = makeTicketAndProject();
    insertV1Agent(baseInput(t.id));
    const failing = (stderr: string): TmuxRunner => () =>
      ({ status: 1, stdout: "", stderr, signal: null, pid: 0, output: [] }) as unknown as ReturnType<TmuxRunner>;
    expect(getActiveAgentForTicket(t.id, failing("no server running on /tmp/tmux-1000/default"))).toBeNull();
    expect(() => getActiveAgentForTicket(t.id, failing("permission denied"))).toThrow(/list-windows failed/);
  });
});

describe("liveAgents", () => {
  const snap = (...windows: string[]) => ({
    sessions: new Set(windows.map((w) => w.split(":")[0])),
    windows: new Set(windows),
  });

  test("picks each ticket's newest agent still in tmux", async () => {
    const t = makeTicketAndProject();
    const t2 = createTicket({ project: "myapp", title: "Other" });
    const old = insertV1Agent(baseInput(t.id));
    markAgentStopped(old.id);
    await Bun.sleep(2);
    const fresh = insertV1Agent({ ...baseInput(t.id), claude_session: "s2" });
    const other = insertV1Agent({ ...baseInput(t2.id), tmux_window: t2.slug });
    const live = liveAgents(listAgents(), snap("devhq-myapp:devhq-1", `devhq-myapp:${t2.slug}`));
    expect(live.map((a) => a.id).sort()).toEqual([fresh.id, other.id].sort());
  });
});

// ── listAgents ──────────────────────────────────────────────────────────────

describe("listAgents", () => {
  test("returns all agents sorted by started_at desc", async () => {
    const t = makeTicketAndProject();
    const a1 = insertV1Agent(baseInput(t.id));
    markAgentStopped(a1.id);
    // Force a measurable gap so started_at differs.
    await Bun.sleep(2);
    const a2 = insertV1Agent({
      ...baseInput(t.id),
      claude_session: "00000000-0000-0000-0000-000000000002",
    });
    const all = listAgents();
    expect(all.map((a) => a.id)).toEqual([a2.id, a1.id]);
  });

  test("filters by status", () => {
    const t = makeTicketAndProject();
    const a = insertV1Agent(baseInput(t.id));
    markAgentStopped(a.id);
    expect(listAgents({ status: "running" })).toEqual([]);
    expect(listAgents({ status: "stopped" }).map((x) => x.id)).toEqual([a.id]);
  });

  test("filters by project", () => {
    const t = makeTicketAndProject();
    registerProject("other", "/tmp/other");
    const t2 = createTicket({ project: "other", title: "x" });
    insertV1Agent(baseInput(t.id));
    insertV1Agent({ ...baseInput(t2.id), project: "other", tmux_session: "devhq-other" });
    expect(listAgents({ project: "myapp" }).length).toBe(1);
    expect(listAgents({ project: "other" }).length).toBe(1);
  });
});

// ── recordAgentEvent ────────────────────────────────────────────────────────

describe("recordAgentEvent", () => {
  test("updates last_event_* without changing status", () => {
    const t = makeTicketAndProject();
    const a = insertV1Agent(baseInput(t.id));
    const updated = recordAgentEvent({
      agent_id: a.id,
      kind: "PostToolUse",
      text: "Edit on src/foo.ts",
    });
    expect(updated.status).toBe("running");
    expect(updated.last_event_kind).toBe("PostToolUse");
    expect(updated.last_event_text).toBe("Edit on src/foo.ts");
    expect(updated.last_event_at).toBeGreaterThan(0);
    expect(updated.ended_at).toBeNull();
  });

  test("transitions status when status is provided", () => {
    const t = makeTicketAndProject();
    const a = insertV1Agent(baseInput(t.id));
    const updated = recordAgentEvent({
      agent_id: a.id,
      kind: "exit",
      text: "exited with code 0",
      status: "completed",
    });
    expect(updated.status).toBe("completed");
    expect(updated.ended_at).not.toBeNull();
  });

  test("status follows hooks both ways, and ended_at only while it says ended", () => {
    const t = makeTicketAndProject();
    const a = insertV1Agent(baseInput(t.id));
    const waiting = recordAgentEvent({ agent_id: a.id, kind: "notification", status: "needs_attention" });
    expect(waiting.status).toBe("needs_attention");
    expect(waiting.ended_at).toBeNull();
    const working = recordAgentEvent({ agent_id: a.id, kind: "prompt", status: "running" });
    expect(working.status).toBe("running");
    // A v1 row stamped ended_at on needs_attention; the next turn clears it.
    getDb().run("UPDATE agents SET status = 'needs_attention', ended_at = 1 WHERE id = ?", [a.id]);
    expect(recordAgentEvent({ agent_id: a.id, kind: "prompt", status: "running" }).ended_at).toBeNull();
  });

  test("a stopped agent stays stopped: a late hook records but can't revive it", () => {
    const t = makeTicketAndProject();
    const a = insertV1Agent(baseInput(t.id));
    const stopped = markAgentStopped(a.id);
    const late = recordAgentEvent({ agent_id: a.id, kind: "exit", text: "exited with code 129", status: "failed" });
    expect(late.status).toBe("stopped");
    expect(late.ended_at).toBe(stopped.ended_at);
    expect(late.last_event_kind).toBe("exit");
  });

  test("preserves first ended_at on subsequent events", async () => {
    const t = makeTicketAndProject();
    const a = insertV1Agent(baseInput(t.id));
    const first = recordAgentEvent({
      agent_id: a.id,
      kind: "exit",
      status: "completed",
    });
    await Bun.sleep(2);
    const second = recordAgentEvent({
      agent_id: a.id,
      kind: "late",
      status: "completed",
    });
    expect(second.ended_at).toBe(first.ended_at);
  });
});

// ── markAgentStopped / stopAgent ────────────────────────────────────────────

describe("markAgentStopped", () => {
  test("default status is 'stopped'", () => {
    const t = makeTicketAndProject();
    const a = insertV1Agent(baseInput(t.id));
    const after = markAgentStopped(a.id);
    expect(after.status).toBe("stopped");
    expect(after.ended_at).not.toBeNull();
  });

  test("keeps the first end it had", () => {
    const t = makeTicketAndProject();
    const a = insertV1Agent(baseInput(t.id));
    const exited = recordAgentEvent({ agent_id: a.id, kind: "exit", status: "completed" });
    expect(markAgentStopped(a.id).ended_at).toBe(exited.ended_at);
  });
});

describe("stopAgent", () => {
  test("kills the session the agent owns and marks it stopped", () => {
    const t = makeTicketAndProject();
    const tmux = fakeTmux(["devhq-devhq-1:devhq-1", "devhq-other:x"]);
    insertV1Agent({ ...baseInput(t.id), tmux_session: "devhq-devhq-1" });
    const result = stopAgent(getActiveAgentForTicket(t.id, tmux.runner)!, tmux.runner);
    expect(result.sessionKilled).toBe(true);
    expect(result.agent.status).toBe("stopped");
    expect(result.agent.ended_at).not.toBeNull();
    expect(tmux.windows()).toEqual(["devhq-other:x"]);
    expect(getActiveAgentForTicket(t.id, tmux.runner)).toBeNull();
  });

  test("an agent from before per-ticket sessions: only its window goes, its project's session and siblings stay", () => {
    const t = makeTicketAndProject();
    const tmux = fakeTmux(["devhq-myapp:_devhq", "devhq-myapp:devhq-1", "devhq-myapp:sibling"]);
    const a = insertV1Agent(baseInput(t.id));
    expect(stopAgent(a, tmux.runner).sessionKilled).toBe(true);
    expect(tmux.windows()).toEqual(["devhq-myapp:_devhq", "devhq-myapp:sibling"]);
    expect(tmux.calls.some((c) => c[0] === "kill-session")).toBe(false);
  });

  test("a session gone between the look and the kill: marked stopped, nothing killed", () => {
    const t = makeTicketAndProject();
    const a = insertV1Agent({ ...baseInput(t.id), tmux_session: "devhq-devhq-1" });
    const tmux = fakeTmux([]);
    const result = stopAgent(a, tmux.runner);
    expect(result.sessionKilled).toBe(false);
    expect(result.agent.status).toBe("stopped");
    expect(tmux.calls.some((c) => c[0] === "kill-session")).toBe(false);
  });
});

// ── Cascade behavior ────────────────────────────────────────────────────────

describe("FK cascade", () => {
  test("deleting a ticket cascades the agent", () => {
    const t = makeTicketAndProject();
    const a = insertV1Agent(baseInput(t.id));
    const db = getDb();
    db.prepare("DELETE FROM tickets WHERE id = $id").run({ $id: t.id });
    expect(getAgentById(a.id)).toBeNull();
  });

  test("deleting the project cascades the agent", () => {
    const t = makeTicketAndProject();
    const a = insertV1Agent(baseInput(t.id));
    const db = getDb();
    db.prepare("DELETE FROM projects WHERE name = $name").run({ $name: "myapp" });
    expect(getAgentById(a.id)).toBeNull();
  });
});
