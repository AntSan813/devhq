/**
 * `devhq agent hook <agent-id> <kind>`: the hooks of an agent devhq v1
 * started (agents.ts). v1 wrote them into the agent's settings.json, and
 * they run this devhq once the checkout is v2, so an agent still running
 * after the switch keeps its row true. Each reads Claude's JSON envelope
 * from stdin and records the event against the agent.
 *
 * None refuses anything: every call lets Claude carry on. Its PreToolUse
 * hook on Bash ("bash-deny") is where v1 checked each command against a
 * denylist; devhq no longer judges an agent's commands (#44, #46), so that
 * one answers nothing and records nothing, as an allowed command never was.
 */

import { recordAgentEvent, type AgentStatus } from "./agents";
import { logInfo } from "./logger";

// ── Envelope shapes ─────────────────────────────────────────────────────────
//
// We don't validate exhaustively — Claude's hook protocol may add fields,
// and we only care about a few. Unknown fields are ignored.

interface NotificationEnvelope {
  hook_event_name: "Notification";
  message?: string;
}

interface UserPromptSubmitEnvelope {
  hook_event_name: "UserPromptSubmit";
  prompt?: string;
}

type Envelope = NotificationEnvelope | UserPromptSubmitEnvelope | Record<string, unknown>;

// ── Public API ──────────────────────────────────────────────────────────────

export interface HandleHookInput {
  agentId: number;
  /**
   * Claude Code's hooks, as a v1 agent's settings name them: "stop" (Stop,
   * the end of every turn), "notification", "prompt" (UserPromptSubmit, a
   * turn starting), "bash-deny" (PreToolUse on Bash). "exit" is the pane's
   * shell reporting that the agent's program ended, Codex's included.
   */
  kind: "stop" | "notification" | "prompt" | "bash-deny" | "exit" | string;
  /** Raw stdin from Claude. May be empty if Claude failed to write. */
  stdin: string;
  /** For "exit": the program's exit code, or null when the shell didn't say. */
  exitCode?: number | null;
}

export function handleHook(input: HandleHookInput): void {
  if (input.kind === "bash-deny") return;
  let env: Envelope = {};
  if (input.stdin.trim()) {
    try {
      env = JSON.parse(input.stdin) as Envelope;
    } catch {
      // Corrupt envelope — record it and let claude continue.
      safeRecord(input.agentId, input.kind, "(unparseable hook envelope)");
      return;
    }
  }

  switch (input.kind) {
    case "stop":
      return handleStop(input.agentId);
    case "notification":
      return handleNotification(input.agentId, env as NotificationEnvelope);
    case "prompt":
      return handlePrompt(input.agentId, env as UserPromptSubmitEnvelope);
    case "exit":
      return handleExit(input.agentId, input.exitCode ?? null);
    default:
      // Unknown event kind: just record it as-is.
      safeRecord(input.agentId, input.kind, truncate(JSON.stringify(env), 200));
  }
}

// ── Per-event handlers ──────────────────────────────────────────────────────

/**
 * Stop fires at the end of every turn, not when the agent ends: it is idle
 * at its prompt and still live. So it leaves (or puts back) `running`, and
 * the last event says idle.
 */
function handleStop(agentId: number): void {
  safeRecord(agentId, "stop", "turn ended", "running");
  logInfo("agent", "stop_hook", { agentId });
}

/** A turn starting: whatever it waited on, it is working again. */
function handlePrompt(agentId: number, env: UserPromptSubmitEnvelope): void {
  safeRecord(agentId, "prompt", truncate(env?.prompt ?? "(prompt)", 200), "running");
}

/** The agent's program exited: the only hook that ends an agent. */
function handleExit(agentId: number, exitCode: number | null): void {
  const text = exitCode === null ? "exited (code unknown)" : `exited with code ${exitCode}`;
  safeRecord(agentId, "exit", text, exitCode === null || exitCode === 0 ? "completed" : "failed");
  logInfo("agent", "exit_hook", { agentId, exitCode });
}

function handleNotification(agentId: number, env: NotificationEnvelope): void {
  const msg = env?.message ?? "(notification)";
  safeRecord(agentId, "notification", truncate(msg, 200), "needs_attention");
  logInfo("agent", "notification_hook", { agentId, message: truncate(msg, 200) });
}

// ── Helpers ─────────────────────────────────────────────────────────────────

function safeRecord(
  agentId: number,
  kind: string,
  text: string,
  status?: AgentStatus,
): void {
  try {
    recordAgentEvent({ agent_id: agentId, kind, text, status });
  } catch {
    // Hook callbacks must not crash claude. Swallow DB errors silently —
    // worst case the dashboard misses one event.
  }
}

function truncate(s: string, n: number): string {
  if (s.length <= n) return s;
  return s.slice(0, n - 1) + "…";
}
