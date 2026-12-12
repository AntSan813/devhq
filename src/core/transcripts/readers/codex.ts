/**
 * Codex's rollouts: `~/.codex/sessions/YYYY/MM/DD/rollout-<time>-<id>.jsonl`,
 * one `{timestamp, type, payload}` record per line, the first a
 * `session_meta`. Codex later compresses a finished rollout to `.jsonl.zst`.
 * Read as of codex-cli 0.144 to 0.167.
 *
 * What Codex lacks stays null rather than guessed: it has no chat link, and
 * a to-do list only when the agent calls `update_plan` as a tool of its own
 * (a plan updated from inside code it runs isn't read).
 *
 * Its commands come from the `CommandExecution` items it completes, which
 * carry each command's exit code and duration, never from the scripts its
 * code-mode tool runs (verified-facts, 2026-11-30); its edits, from its
 * `FileChange` items. A subagent's rollout (`thread_spawn`) is read as the
 * work of the session that spawned it.
 */
import { join } from "node:path";
import { lineOfArgv } from "../../shell-line";
import { completeLines } from "../lines";
import {
  discoverFiles,
  earlierOf,
  epochOf,
  field,
  isMachineLine,
  isStepStatus,
  laterOf,
  nonEmptyString,
  parseObject,
  readFold,
  textOf,
  todoOf,
  withEmitted,
  withUrl,
  type Fold,
  type Step,
} from "../fold";
import { keptCommand, type ChatRecord, type FoundFile, type ReadRules, type SessionAction, type TranscriptReader, type Unlisted } from "../reader";

interface CodexState {
  readonly sessionId: string | null;
  readonly folder: string | null;
  /** Spawned by another session (a subagent, a reviewer): that session's work, not a chat of its own. */
  readonly subagent: boolean;
  /** The session that spawned it, when it says (a subagent's `thread_spawn`): its commands are that session's. */
  readonly parentId: string | null;
  /** Codex's terminal or editor client, which he types into; not `codex exec`. */
  readonly interactive: boolean;
  readonly startedAt: number | null;
  readonly lastActivityAt: number | null;
  readonly lastHumanAt: number | null;
  /** The latest plan the agent set; null until it sets one. */
  readonly plan: readonly Step[] | null;
  readonly prUrls: readonly string[];
  readonly emitted: readonly SessionAction[];
}

// Every rollout line starts with its timestamp. Most lines matter only for
// it, so it's read off the front instead of parsing what can be megabytes.
const TIMESTAMP_PREFIX = /^\{"timestamp":"([^"]+)"/;

// The client sources a person types into. Others (`exec`, `mcp`) are software.
const INTERACTIVE_SOURCES = new Set(["cli", "vscode"]);

// His answer to the agent's question is a tool result, as in Claude, not a prompt.
const INJECTED_OPENING = /^<send_user_message_question_reply/;

const PR_CREATE = "gh pr create";
const PR_URL = /https:\/\/github\.com\/[^/\s]+\/[^/\s]+\/pull\/\d+/g;

const touched = (state: CodexState, at: number | null): CodexState =>
  at === null
    ? state
    : { ...state, startedAt: earlierOf(state.startedAt, at), lastActivityAt: laterOf(state.lastActivityAt, at) };

/** A forked session repeats its parent's meta after its own, so the first one wins. */
function withMeta(state: CodexState, meta: unknown): CodexState {
  if (state.sessionId !== null) return state;
  const source = field(meta, "source");
  return {
    ...state,
    sessionId: nonEmptyString(field(meta, "id")),
    folder: nonEmptyString(field(meta, "cwd")),
    subagent: field(source, "subagent") !== undefined,
    parentId: nonEmptyString(field(field(field(source, "subagent"), "thread_spawn"), "parent_thread_id")),
    interactive: typeof source === "string" && INTERACTIVE_SOURCES.has(source),
  };
}

const numberOr = (value: unknown, fallback: number | null): number | null => (typeof value === "number" && Number.isFinite(value) ? value : fallback);

/** `{secs, nanos}` as milliseconds. */
function millisOf(duration: unknown): number | null {
  const secs = field(duration, "secs");
  const nanos = field(duration, "nanos");
  return typeof secs === "number" ? Math.round(secs * 1_000 + (typeof nanos === "number" ? nanos / 1e6 : 0)) : null;
}

// An item that never ran (he declined it), or a change that wasn't made.
const NOT_DONE = new Set(["declined", "failed"]);

/**
 * What a completed item did that a receipt counts, as the session's own
 * (a subagent's, its spawner's, its ref after its own id): a command with
 * its exit code and duration, or the files a change wrote. `payload` is
 * the event's, which times the item.
 */
function actionOf(state: CodexState, item: unknown, payload: unknown, at: number | null): SessionAction | null {
  const id = nonEmptyString(field(item, "id"));
  const owner = state.parentId ?? state.sessionId;
  if (id === null || owner === null) return null;
  const ref = state.parentId === null ? id : `${state.sessionId}/${id}`;
  const done = numberOr(field(payload, "completed_at_ms"), at);
  if (field(item, "type") === "FileChange") {
    const changes = field(item, "changes");
    const paths = Array.isArray(changes)
      ? changes.flatMap((c: unknown) => nonEmptyString(field(c, "path")) ?? [])
      : typeof changes === "object" && changes !== null
        ? Object.keys(changes)
        : [];
    if (paths.length === 0 || done === null || NOT_DONE.has(String(field(item, "status")))) return null;
    return { sessionId: owner, ref, kind: "edit", at: done, what: paths.join("\n"), exitCode: null, durationMs: null, note: null };
  }
  const command = field(item, "command");
  const line = Array.isArray(command) && command.every((w) => typeof w === "string") ? lineOfArgv(command) : nonEmptyString(command);
  if (line === null || field(item, "status") === "declined") return null;
  const durationMs = millisOf(field(item, "duration"));
  const started = numberOr(field(payload, "started_at_ms"), done !== null && durationMs !== null ? done - durationMs : done);
  if (started === null) return null;
  const exit = field(item, "exit_code");
  const kept = keptCommand(line);
  const exitCode = typeof exit === "number" ? exit : null;
  const note = exitCode === null ? "unrecorded" : kept.cut ? "cut short" : null;
  return { sessionId: owner, ref, kind: "command", at: started, what: kept.text, exitCode, durationMs, note };
}

/** The pull requests `gh pr create` printed it made. */
function withPrUrls(state: CodexState, item: unknown): CodexState {
  const command = field(item, "command");
  const ran = Array.isArray(command) ? command.join(" ") : "";
  const output = field(item, "aggregated_output");
  if (field(item, "exit_code") !== 0 || !ran.includes(PR_CREATE) || typeof output !== "string") return state;
  return { ...state, prUrls: [...output.matchAll(PR_URL)].reduce((urls, [url]) => withUrl(urls, url), state.prUrls) };
}

function withItem(state: CodexState, item: unknown, payload: unknown, at: number | null, rules: ReadRules): CodexState {
  switch (field(item, "type")) {
    case "UserMessage": {
      if (!state.interactive) return state;
      const text = textOf(field(item, "content"), "text").trimStart();
      const typed = text.length > 0 && !INJECTED_OPENING.test(text) && !isMachineLine(text, rules);
      return typed ? { ...state, lastHumanAt: laterOf(state.lastHumanAt, at) } : state;
    }
    case "CommandExecution":
      return withEmitted(withPrUrls(state, item), actionOf(state, item, payload, at));
    case "FileChange":
      return withEmitted(state, actionOf(state, item, payload, at));
    default:
      return state;
  }
}

/** `update_plan` replaces the whole plan each time. */
function withPlan(state: CodexState, args: unknown): CodexState {
  const plan = typeof args === "string" ? field(parseObject(args), "plan") : undefined;
  if (!Array.isArray(plan)) return state;
  const steps = plan.flatMap((entry: unknown): Step[] => {
    const text = nonEmptyString(field(entry, "step"));
    const status = field(entry, "status");
    return text !== null && isStepStatus(status) ? [{ text, status }] : [];
  });
  return { ...state, plan: steps };
}

// Lines worth parsing whole; every other line only moves the clock.
const isNeeded = (text: string): boolean =>
  text.includes('"session_meta"') ||
  text.includes('"UserMessage"') ||
  text.includes('"update_plan"') ||
  text.includes('"CommandExecution"') ||
  text.includes('"FileChange"');

function foldLine(state: CodexState, text: string, rules: ReadRules): CodexState {
  if (!isNeeded(text)) {
    const prefix = TIMESTAMP_PREFIX.exec(text);
    return touched(state, epochOf(prefix !== null ? prefix[1] : field(parseObject(text), "timestamp")));
  }
  const record = parseObject(text);
  if (record === null) return state;
  const at = epochOf(record.timestamp);
  const seen = touched(state, at);
  const payload = record.payload;
  switch (record.type) {
    case "session_meta":
      return withMeta(seen, payload);
    case "event_msg":
      return field(payload, "type") === "item_completed" ? withItem(seen, field(payload, "item"), payload, at, rules) : seen;
    case "response_item":
      return field(payload, "type") === "function_call" && field(payload, "name") === "update_plan"
        ? withPlan(seen, field(payload, "arguments"))
        : seen;
    default:
      return seen;
  }
}

const codexFold: Fold<CodexState> = {
  start: () => ({
    sessionId: null,
    folder: null,
    subagent: false,
    parentId: null,
    interactive: false,
    startedAt: null,
    lastActivityAt: null,
    lastHumanAt: null,
    plan: null,
    prUrls: [],
    emitted: [],
  }),
  line: foldLine,
  folder: (state) => state.folder,
  chat: (state, file): ChatRecord | null =>
    state.sessionId === null ||
    state.folder === null ||
    state.subagent ||
    state.startedAt === null ||
    state.lastActivityAt === null
      ? null
      : {
          harness: "codex",
          sessionId: state.sessionId,
          file,
          folder: state.folder,
          // Codex keeps thread names in an index of their own: the reader's `titles`.
          title: null,
          startedAt: state.startedAt,
          lastActivityAt: state.lastActivityAt,
          lastHumanAt: state.lastHumanAt,
          chatUrl: null,
          todo: state.plan === null ? null : todoOf(state.plan),
          prUrls: [...state.prUrls],
        },
};

/** Codex's thread names: appended to, the latest entry per id winning. */
async function threadNames(index: string): Promise<ReadonlyMap<string, string>> {
  const byId = new Map<string, string>();
  for await (const line of completeLines(index, 0)) {
    const entry = parseObject(line.text);
    const id = nonEmptyString(field(entry, "id"));
    const name = nonEmptyString(field(entry, "thread_name"));
    if (id !== null && name !== null) byId.set(id, name);
  }
  return byId;
}

const DAY_MS = 24 * 60 * 60 * 1000;
const two = (n: number): string => String(n).padStart(2, "0");

/**
 * The day folders (`YYYY/MM/DD`) a rollout started in the last day is
 * filed under. Both by local time and by UTC: which Codex names them by
 * isn't a fact devhq relies on.
 */
export function recentDays(now: number): string[] {
  const days = [now, now - DAY_MS].flatMap((t) => {
    const d = new Date(t);
    return [`${d.getFullYear()}/${two(d.getMonth() + 1)}/${two(d.getDate())}`, `${d.getUTCFullYear()}/${two(d.getUTCMonth() + 1)}/${two(d.getUTCDate())}`];
  });
  return [...new Set(days)];
}

const ROLLOUTS = "rollout-*.{jsonl,jsonl.zst}";

async function* recentRollouts(root: string, now: number): AsyncGenerator<FoundFile | Unlisted> {
  for (const day of recentDays(now)) yield* discoverFiles(join(root, day), ROLLOUTS);
}

export const codexReader: TranscriptReader = {
  harness: "codex",
  // 2: the to-do list carries its items. 3: commands and edits. 4: a long line is kept cut short, and a
  // subagent's rollout is filed under its folder.
  version: 4,
  roots: (home) => [join(home, ".codex", "sessions")],
  discover: (root) => discoverFiles(root, `*/*/*/${ROLLOUTS}`),
  discoverRecent: recentRollouts,
  read: (file, prior, rules) => readFold(codexFold, file, prior, rules),
  titles: { file: (home) => join(home, ".codex", "session_index.jsonl"), read: threadNames },
};
