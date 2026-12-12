/**
 * Reading a blocked agent's prompt and answering it, shared by Chrome
 * Canvas (chrome-bridge.ts) and the web pages (the agent.respond verb).
 * An answer is pressed only on his explicit click, only while the terminal
 * is still blocked, and only on the prompt he saw: when hc's status message
 * changed since it was drawn, nothing is pressed. Nothing here is a send:
 * a queued message is never sent by answering a prompt (#48).
 */
import { DevhqError } from "../ui";
import { parseBlockedPrompt, type BlockedPromptSnapshot } from "./blocked-prompt";
import type { BlockedRespondStatus } from "./chrome-protocol";
import { promptKeys, promptText, type Terminal, type TerminalFacts, type TerminalRef } from "./agents/terminal";
import type { HarnessId } from "./harness-id";

/** How many lines of history a prompt is read with: a dialog and what it is about. */
const PROMPT_READ_LINES = 60;

/** A blocked terminal's prompt. A screen that can't be read leaves hc's status alone to go on. */
export async function readBlockedPrompt(
  terminal: Terminal,
  ref: TerminalRef,
  facts: Pick<TerminalFacts, "blockedKind" | "message">,
  harness: HarnessId | "shell" | null,
): Promise<BlockedPromptSnapshot> {
  const screenText = await terminal
    .read(ref, { lines: PROMPT_READ_LINES })
    .then((r) => r.text)
    .catch(() => "");
  return parseBlockedPrompt({ harness, blockedKind: facts.blockedKind, message: facts.message, screenText });
}

export interface BlockedRespondRequest {
  action: "keys" | "text";
  /** With "keys", what to press. With "text", the keys that reach the prompt's typing box first (its freeTextKeys), if any. */
  keys?: readonly unknown[];
  text?: unknown;
  /** hc's status message the answer was drawn for; when given, any other message now refuses it as stale. */
  expectedMessage?: string | null;
}

export type BlockedRespondResult = { ok: true; status: "sent" } | { ok: false; status: Exclude<BlockedRespondStatus, "sent">; message: string };

const refused = (status: Exclude<BlockedRespondStatus, "sent">, message: string): BlockedRespondResult => ({ ok: false, status, message });
const GONE = refused("gone", "Session is no longer running.");

/** The answer in `req`, checked before the terminal is asked anything. */
function answerOf(req: BlockedRespondRequest): { keys: string[]; text: string | null } {
  if (req.action === "keys") return { keys: promptKeys(req.keys ?? []), text: null };
  if (req.action === "text") return { keys: req.keys && req.keys.length > 0 ? promptKeys(req.keys) : [], text: promptText(req.text) };
  throw new DevhqError(`An answer presses keys or types text, not ${JSON.stringify(req.action)}.`, "USAGE", { field: "action" });
}

export async function respondToBlockedTerminal(terminal: Terminal, ref: TerminalRef, req: BlockedRespondRequest): Promise<BlockedRespondResult> {
  let answer: { keys: string[]; text: string | null };
  try {
    answer = answerOf(req);
  } catch (err) {
    return refused("error", err instanceof Error ? err.message : String(err));
  }
  if (answer.text === null ? !terminal.pressKeys : !terminal.sendForce || (answer.keys.length > 0 && !terminal.pressKeys)) {
    return refused("error", `${terminal.label} can't answer a prompt from here: answer it in its terminal.`);
  }
  const facts = await terminal.get(ref);
  if (!facts || facts.state !== "live") return GONE;
  if (facts.status !== "blocked") return refused("not_blocked", "Session is no longer waiting on a prompt.");
  // A page's form says no message as "": hc's "" and null are the same no message.
  if (req.expectedMessage !== undefined && (facts.message || null) !== (req.expectedMessage || null)) {
    return refused("stale", "The prompt changed before your click landed — refreshed.");
  }
  if (answer.keys.length > 0 && (await terminal.pressKeys!(ref, answer.keys)) === "gone") return GONE;
  if (answer.text !== null && (await terminal.sendForce!(ref, answer.text)) === "gone") return GONE;
  return { ok: true, status: "sent" };
}
