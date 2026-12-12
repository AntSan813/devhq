/**
 * v1's agents as v1 left them, for the tests of what devhq still does for
 * one still running. v2 never starts one, so a test makes what v1's
 * `agent spawn` made (devhq c0ad0dd): the agents row (core/agents.ts
 * createAgent), the hook settings it wrote in the workspace
 * (core/runners/claude.ts buildSettings), and the agent's tmux session,
 * started by the line v1 typed into its window (buildClaudeCommand).
 */
import { spawnSync } from "child_process";
import { randomUUID } from "crypto";
import { mkdirSync, writeFileSync } from "fs";
import { join, resolve } from "path";
import { getAgentByIdOrThrow, type Agent } from "../src/core/agents";
import { getDb } from "../src/core/db";
import { shellQuote } from "../src/core/shell-line";
import { getTicketBySlugOrThrow } from "../src/core/tickets";
import { ensureSession, newWindow, sendKeys, ticketSession, type TmuxRunner } from "../src/core/tmux";
import { listWorkspaces } from "../src/core/workspaces";
import { inLedger } from "./agent-rig";
import type { E2E } from "./e2e-helpers";
import { STANDIN_BIN, type Standins } from "./standins";

export interface V1AgentRow {
  ticket_id: number;
  workspace_dir: string;
  project: string;
  tmux_session: string;
  tmux_window: string;
  claude_session: string;
}

/** A running agent, started now, in the ledger getDb opens. */
export function insertV1Agent(row: V1AgentRow): Agent {
  const r = getDb()
    .prepare(
      `INSERT INTO agents (ticket_id, workspace_dir, project, tmux_session, tmux_window, claude_session, runner, status, started_at)
       VALUES ($ticket_id, $workspace_dir, $project, $tmux_session, $tmux_window, $claude_session, 'claude', 'running', $started_at)`,
    )
    .run({
      $ticket_id: row.ticket_id,
      $workspace_dir: row.workspace_dir,
      $project: row.project,
      $tmux_session: row.tmux_session,
      $tmux_window: row.tmux_window,
      $claude_session: row.claude_session,
      $started_at: Date.now(),
    });
  return getAgentByIdOrThrow(Number(r.lastInsertRowid));
}

/** v1's command line, as its hooks ran it: `bun run <its src/index.ts>`, which is this devhq once the checkout is v2. */
const V1_DEVHQ = `bun run ${resolve(import.meta.dir, "..", "src", "index.ts")}`;

/**
 * The settings v1 wrote for agent `id`, passed to claude with --settings:
 * Stop, Notification and PreToolUse on Bash, each running
 * `<devhq> agent hook <id> <kind>`, with no home pinned.
 */
function v1Settings(id: number) {
  const hook = (kind: string) => ({ type: "command", command: `${V1_DEVHQ} agent hook ${id} ${kind}` });
  return {
    skipAutoPermissionPrompt: true,
    hooks: {
      Stop: [{ hooks: [hook("stop")] }],
      Notification: [{ hooks: [hook("notification")] }],
      PreToolUse: [{ matcher: "Bash", hooks: [hook("bash-deny")] }],
    },
  };
}

const V1_PROMPT =
  "Read .devhq/ticket.md and work autonomously on this ticket. When you finish, stop. " +
  "If you need clarification or are stuck, stop with a question instead of guessing.";

/** The line v1 typed into the agent's window, which started it. */
function v1PaneLine(o: { id: number; sessionId: string; settings: string; slug: string }): string {
  return [
    `DEVHQ_AGENT_ID=${o.id}`,
    shellQuote(join(STANDIN_BIN, "claude")),
    "--dangerously-skip-permissions",
    "--session-id",
    o.sessionId,
    "--settings",
    shellQuote(o.settings),
    "--name",
    shellQuote(o.slug),
    shellQuote(V1_PROMPT),
  ].join(" ");
}

/**
 * The agent v1 started on ticket `slug`, in its workspace on `branch`, in
 * the e2e home: its row, its settings, and its session `devhq-<slug>` with
 * claude (the stand-in, as `s` scripts it) running in window `<slug>`. The
 * pane gets the tmux server's environment: his HOME, and no DEVHQ_HOME,
 * which v1 never set.
 */
export function startV1Agent(e: E2E, s: Standins, o: { slug: string; branch: string }): Agent {
  const { agent, dir } = inLedger(e, () => {
    const ws = listWorkspaces({ branch: o.branch })[0]!;
    const row = { ticket_id: getTicketBySlugOrThrow(o.slug).id, workspace_dir: ws.dir, project: ws.project, claude_session: randomUUID() };
    return { agent: insertV1Agent({ ...row, tmux_session: ticketSession(o.slug), tmux_window: o.slug }), dir: ws.dir };
  });
  const settings = join(dir, ".devhq", "agent-settings.json");
  mkdirSync(join(dir, ".devhq"), { recursive: true });
  writeFileSync(settings, JSON.stringify(v1Settings(agent.id), null, 2));
  const { DEVHQ_HOME: _, ...outer } = process.env;
  const env = { ...outer, ...s.env, HOME: e.home };
  const tmux: TmuxRunner = (args) => spawnSync(join(STANDIN_BIN, "tmux"), args, { env, encoding: "utf8" });
  const at = { session: ticketSession(o.slug), windowName: o.slug };
  ensureSession(at.session, tmux);
  newWindow({ ...at, cwd: dir }, tmux);
  sendKeys({ ...at, line: v1PaneLine({ id: agent.id, sessionId: agent.claude_session, settings, slug: o.slug }) }, tmux);
  return agent;
}
