/**
 * v1's agents: the `agents` table, where v1's `agent spawn` kept each agent
 * it started in tmux. devhq no longer starts one (v2's are runs, started
 * with `devhq start`), and migration 0014 copied every row into runs as an
 * ended run. What stays here is for an agent v1 started that still runs
 * after the switch: its hooks keep its row true (agent-hook.ts), and
 * `devhq agent list|status|attach|logs|stop` are how to see and stop it,
 * since v2's pages and verbs know only runs.
 */
import { getDb } from "./db";
import { killSession, killWindow, ticketSession, tmuxSnapshot, windowKey, type TmuxRunner, type TmuxSnapshot } from "./tmux";
import { DevhqError } from "../ui";

// ── Types ────────────────────────────────────────────────────────────────────────

export type AgentStatus = "running" | "stopped" | "completed" | "needs_attention" | "failed";

/**
 * What the status column means:
 *   running          launched, working, or idle after a turn (last event "stop")
 *   needs_attention  Claude's Notification: waiting on a person
 *   completed/failed its program exited, with code 0 / another code
 *   stopped          devhq ended it (`agent stop`), or found it gone when another was spawned on its ticket
 * Whether an agent is live is not a status: it is whether its tmux session or
 * window exists (isInTmux).
 */
const ENDED: readonly AgentStatus[] = ["stopped", "completed", "failed"];

export interface Agent {
  id: number;
  ticket_id: number;
  workspace_dir: string;
  project: string;
  tmux_session: string;
  tmux_window: string;
  claude_session: string;
  status: AgentStatus;
  started_at: number;
  ended_at: number | null;
  last_event_at: number | null;
  last_event_kind: string | null;
  last_event_text: string | null;
}

export interface RecordEventInput {
  agent_id: number;
  kind: string;
  text?: string;
  status?: AgentStatus;
}

// ── Reads ───────────────────────────────────────────────────────────────────────

export function getAgentById(id: number): Agent | null {
  const db = getDb();
  const row = db.prepare("SELECT * FROM agents WHERE id = $id").get({ $id: id });
  return row ? rowToAgent(row) : null;
}

export function getAgentByIdOrThrow(id: number): Agent {
  const a = getAgentById(id);
  if (!a) throw new DevhqError(`No agent with id ${id}`, "AGENT_NOT_FOUND");
  return a;
}

// ── Liveness ────────────────────────────────────────────────────────────────

/**
 * Each agent owns the session `devhq-<slug>` (its window is `<slug>`).
 * Agents recorded before per-ticket sessions share their project's session,
 * where only their window is theirs.
 */
function ownsSession(agent: Agent): boolean {
  return agent.tmux_session === ticketSession(agent.tmux_window);
}

/** Whether what `agent stop` would kill for this agent, its session or its window, exists. */
export function isInTmux(agent: Agent, tmux: TmuxSnapshot): boolean {
  return ownsSession(agent)
    ? tmux.sessions.has(agent.tmux_session)
    : tmux.windows.has(windowKey(agent.tmux_session, agent.tmux_window));
}

/**
 * The live agent of each ticket among `agents`: its newest one still in
 * tmux. Live is whether the tmux session or window exists, whatever the last
 * hook said: Claude's Stop fires at the end of every turn, and a window
 * outlives the program that exited in it (its shell stays).
 */
export function liveAgents(agents: readonly Agent[], tmux: TmuxSnapshot): Agent[] {
  const found = new Set<number>();
  return [...agents].sort(newestFirst).filter((a) => {
    if (found.has(a.ticket_id) || !isInTmux(a, tmux)) return false;
    found.add(a.ticket_id);
    return true;
  });
}

/** The ticket's live agent (liveAgents), or null. Every lookup of `agent stop|attach|logs|status` goes through here. */
export function getActiveAgentForTicket(ticketId: number, tmux?: TmuxRunner): Agent | null {
  const agents = listAgents({ ticket_id: ticketId });
  // No agent, no question for tmux.
  if (agents.length === 0) return null;
  return liveAgents(agents, tmuxSnapshot(tmux))[0] ?? null;
}

export interface ListAgentsOptions {
  project?: string;
  status?: AgentStatus;
  ticket_id?: number;
}

export function listAgents(opts: ListAgentsOptions = {}): Agent[] {
  const db = getDb();
  const where: string[] = [];
  const params: Record<string, string | number> = {};
  if (opts.project) {
    where.push("project = $project");
    params.$project = opts.project;
  }
  if (opts.status) {
    where.push("status = $status");
    params.$status = opts.status;
  }
  if (opts.ticket_id !== undefined) {
    where.push("ticket_id = $ticket_id");
    params.$ticket_id = opts.ticket_id;
  }
  const sql =
    "SELECT * FROM agents" +
    (where.length ? " WHERE " + where.join(" AND ") : "") +
    " ORDER BY started_at DESC, id DESC";
  const rows = db.prepare(sql).all(params) as unknown[];
  return rows.map(rowToAgent);
}

// ── Writes: its hooks, and `agent stop` ─────────────────────────────────────────

/**
 * Record a hook-emitted event against an agent. Updates the agent's
 * `last_event_*` columns; optionally transitions status, in both directions:
 * a turn starting moves needs_attention back to running. `ended_at` is set
 * only while the status says the agent ended. Once devhq has stopped an
 * agent, a late hook from it (its exit, racing `agent stop`) can't revive it.
 *
 * Used by the `devhq agent hook` callback the agent's hooks run.
 */
export function recordAgentEvent(input: RecordEventInput): Agent {
  const existing = getAgentByIdOrThrow(input.agent_id);
  const now = Date.now();
  const newStatus = existing.status === "stopped" ? "stopped" : (input.status ?? existing.status);
  const endedAt = ENDED.includes(newStatus) ? (existing.ended_at ?? now) : null;

  const db = getDb();
  db.prepare(
    `UPDATE agents SET
       status = $status,
       ended_at = $ended_at,
       last_event_at = $last_event_at,
       last_event_kind = $last_event_kind,
       last_event_text = $last_event_text
     WHERE id = $id`,
  ).run({
    $status: newStatus,
    $ended_at: endedAt,
    $last_event_at: now,
    $last_event_kind: input.kind,
    $last_event_text: input.text ?? null,
    $id: existing.id,
  });
  return getAgentByIdOrThrow(existing.id);
}

/** Mark the agent stopped (no event metadata), keeping the first end it had. */
export function markAgentStopped(id: number): Agent {
  getDb()
    .prepare("UPDATE agents SET status = 'stopped', ended_at = COALESCE(ended_at, $ended_at) WHERE id = $id")
    .run({ $ended_at: Date.now(), $id: id });
  return getAgentByIdOrThrow(id);
}

export interface StopAgentResult {
  agent: Agent;
  /** True if a tmux session was actually killed (false = it was already gone). */
  sessionKilled: boolean;
}

/**
 * `devhq agent stop`: kill a live agent (getActiveAgentForTicket) and mark
 * it stopped. Each agent owns its session, so stop tears the whole session
 * down. Agents recorded before per-ticket sessions shared a per-project
 * session: for those, killing the whole session would take sibling agents
 * down with it, so only the window goes.
 */
export function stopAgent(agent: Agent, tmux?: TmuxRunner): StopAgentResult {
  const killed = ownsSession(agent)
    ? killSession(agent.tmux_session, tmux)
    : killWindow(agent.tmux_session, agent.tmux_window, tmux);
  return { agent: markAgentStopped(agent.id), sessionKilled: killed };
}

// ── Internal ────────────────────────────────────────────────────────────────────

function newestFirst(a: Agent, b: Agent): number {
  return b.started_at - a.started_at || b.id - a.id;
}

function rowToAgent(row: unknown): Agent {
  const r = row as Record<string, unknown>;
  return {
    id: r.id as number,
    ticket_id: r.ticket_id as number,
    workspace_dir: r.workspace_dir as string,
    project: r.project as string,
    tmux_session: r.tmux_session as string,
    tmux_window: r.tmux_window as string,
    claude_session: r.claude_session as string,
    status: r.status as AgentStatus,
    started_at: r.started_at as number,
    ended_at: (r.ended_at as number | null) ?? null,
    last_event_at: (r.last_event_at as number | null) ?? null,
    last_event_kind: (r.last_event_kind as string | null) ?? null,
    last_event_text: (r.last_event_text as string | null) ?? null,
  };
}
