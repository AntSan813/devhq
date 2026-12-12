/**
 * Hand-made transcript fixtures, placed in a temp home where the readers
 * look. Every value in them is invented; only their shapes follow what
 * Claude Code 2.1.331 and codex-cli 0.167 write.
 */
import { copyFileSync, mkdirSync } from "fs";
import { dirname, join } from "path";

const FIXTURES = import.meta.dir;

export const CLAUDE_SESSION = "c1a0de00-0000-4000-8000-000000000001";
export const CODEX_SESSION = "0c0dex00-0000-7000-8000-000000000002";
export const CLAUDE_FIXTURE = join(FIXTURES, "claude-session.jsonl");
export const CODEX_FIXTURE = join(FIXTURES, "codex-rollout.jsonl");
export const CODEX_INDEX_FIXTURE = join(FIXTURES, "codex-session-index.jsonl");

/**
 * Sessions that run commands and edit files, each with a subagent's file:
 * a failed run, a pass after the last edit, one in the background, one
 * refused, one stopped, one timed out, and (Claude) one still running.
 */
export const CLAUDE_COMMANDS_SESSION = "c1a0de00-0000-4000-8000-000000000011";
export const CODEX_COMMANDS_SESSION = "0c0dex00-0000-7000-8000-000000000012";
export const CODEX_SUBAGENT_SESSION = "0c0dex00-0000-7000-8000-000000000013";
export const CLAUDE_COMMANDS_FIXTURE = join(FIXTURES, "claude-commands.jsonl");
export const CLAUDE_SUBAGENT_FIXTURE = join(FIXTURES, "claude-subagent.jsonl");
export const CODEX_COMMANDS_FIXTURE = join(FIXTURES, "codex-commands.jsonl");
export const CODEX_SUBAGENT_FIXTURE = join(FIXTURES, "codex-subagent.jsonl");

/** One JSONL line. */
export const line = (record: unknown): string => JSON.stringify(record) + "\n";

/** Where Claude keeps a session's transcript, for the folder it names `folderName`. */
export const claudePath = (home: string, folderName = "-work-shop", id = CLAUDE_SESSION): string =>
  join(home, ".claude", "projects", folderName, `${id}.jsonl`);

/** Where Codex keeps a rollout started on `day` (`YYYY/MM/DD`). */
export const codexPath = (home: string, id = CODEX_SESSION, day = "2026/11/20", ext = ".jsonl"): string =>
  join(home, ".codex", "sessions", day, `rollout-${day.replaceAll("/", "-")}T11-00-00-${id}${ext}`);

export const codexIndexPath = (home: string): string => join(home, ".codex", "session_index.jsonl");

function place(from: string, to: string): string {
  mkdirSync(dirname(to), { recursive: true });
  copyFileSync(from, to);
  return to;
}

/** The Claude fixture session, at its place under `home`. */
export const putClaudeSession = (home: string): string => place(CLAUDE_FIXTURE, claudePath(home));

/** The Claude session that runs commands, and its subagent's file beside it, under `home`. */
export function putClaudeCommands(home: string): { main: string; subagent: string } {
  const main = place(CLAUDE_COMMANDS_FIXTURE, claudePath(home, "-work-shop", CLAUDE_COMMANDS_SESSION));
  const subagent = place(CLAUDE_SUBAGENT_FIXTURE, join(dirname(main), CLAUDE_COMMANDS_SESSION, "subagents", "agent-a1.jsonl"));
  return { main, subagent };
}

/** The Codex rollout that runs commands, and the rollout of a subagent it spawned, under `home`. */
export function putCodexCommands(home: string): { rollout: string; subagent: string } {
  return {
    rollout: place(CODEX_COMMANDS_FIXTURE, codexPath(home, CODEX_COMMANDS_SESSION, "2026/11/21")),
    subagent: place(CODEX_SUBAGENT_FIXTURE, codexPath(home, CODEX_SUBAGENT_SESSION, "2026/11/21")),
  };
}

/** The Codex fixture rollout and Codex's index of thread names, under `home`. */
export function putCodexSession(home: string): string {
  place(CODEX_INDEX_FIXTURE, codexIndexPath(home));
  return place(CODEX_FIXTURE, codexPath(home));
}
