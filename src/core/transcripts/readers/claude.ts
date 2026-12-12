/**
 * Claude Code's transcripts: `~/.claude/projects/<folder name>/<session id>.jsonl`,
 * one JSON record per line, appended as the session runs. A subagent
 * writes its own file a level deeper, `<session id>/subagents/<agent>.jsonl`:
 * no chat of its own, but what it runs and changes is the session's work,
 * so its commands and edits are read as the session's.
 *
 * Claude Code JSONL transcript reader, including the chat link, to-do list,
 * list, the custom title, and the commands and edits.
 */
import { basename, dirname, join } from "node:path";
import {
  between,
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
  type StepStatus,
} from "../fold";
import { keptCommand, type ChatRecord, type CommandNote, type ReadRules, type SessionAction, type TranscriptReader } from "../reader";

interface Task extends Step {
  readonly id: string;
}

/** A TaskCreate or TaskUpdate call whose result isn't in the transcript yet. */
type TaskCall =
  | { readonly tool: "TaskCreate"; readonly subject: string }
  | {
      readonly tool: "TaskUpdate";
      readonly taskId: string;
      readonly status: StepStatus | "deleted" | null;
      readonly subject: string | null;
    };

/** A shell command or a file edit whose result isn't in the transcript yet. */
type ActionCall =
  | { readonly tool: "Bash"; readonly command: string; readonly cut: boolean; readonly at: number | null; readonly background: boolean }
  | { readonly tool: "Edit"; readonly paths: readonly string[] };

type ToolCall = TaskCall | ActionCall;

interface ClaudeState {
  /** The session's id: for a subagent's file, the session that started it. */
  readonly sessionId: string;
  /** A subagent's own file: the subagent's name, which its actions' refs start with. Null for the session's file. */
  readonly side: string | null;
  /** Claude's name for the session's folder: its path with every symbol replaced by a dash. */
  readonly project: string;
  /** That folder's real path, once a record confirms it. */
  readonly folder: string | null;
  readonly aiTitle: string | null;
  /** The name he gave the session (`/rename`, `--name`), which Claude shows over its own title. */
  readonly customTitle: string | null;
  readonly startedAt: number | null;
  readonly lastActivityAt: number | null;
  readonly lastHumanAt: number | null;
  readonly chatUrl: string | null;
  /** In creation order; null until the session creates a task. */
  readonly tasks: readonly Task[] | null;
  /** Task, shell and edit tool calls by tool-use id, until their results arrive. */
  readonly pending: Readonly<Record<string, ToolCall>>;
  readonly prUrls: readonly string[];
  readonly emitted: readonly SessionAction[];
}

type ClaudeRecord = { readonly type: RecordType } & Readonly<Record<string, unknown>>;

const RECORD_TYPES = ["user", "assistant", "system", "attachment", "ai-title", "custom-title", "pr-link"] as const;
type RecordType = (typeof RECORD_TYPES)[number];

// Most of a transcript's bytes are logged API requests, some of them megabytes
// per line. Looking for these markers first avoids parsing those lines at all.
const RECORD_MARKERS = RECORD_TYPES.map((type) => `"type":"${type}"`);

// How Claude Code labels a prompt a person sent. Anything else (background
// tasks, schedules, other sessions, headless runs) was sent by software.
const HUMAN_PROMPT_SOURCES = new Set(["typed", "queued", "suggestion_accepted"]);

// Slash commands, their output and background-task notices are stored as user
// records. Records written before Claude Code tracked who sent a prompt can
// only be told apart by this opening tag.
const INJECTED_OPENING = /^<(system-reminder|local-command|command-name|task-notification)/;

// What Claude Code writes, as a user record of its own, when he stops the
// agent. Stopping it isn't a prompt, whatever sender the record names.
const INTERRUPTION = /^\[Request interrupted by user/;

/** How Claude Code names a working folder when it files transcripts under it. */
export const projectNameOf = (folder: string): string => folder.replace(/[^A-Za-z0-9]/g, "-");

/** Where Claude Code files every folder's transcripts. */
const projectsOf = (home: string): string => join(home, ".claude", "projects");

const isRecordType = (value: unknown): value is RecordType => RECORD_TYPES.includes(value as RecordType);

/** The record on a transcript line, or null when the line is not one this reader uses. */
export function parseRecord(line: string): ClaudeRecord | null {
  if (!RECORD_MARKERS.some((marker) => line.includes(marker))) return null;
  const record = parseObject(line);
  return record !== null && isRecordType(record.type) ? (record as ClaudeRecord) : null;
}

function sentByPerson(record: ClaudeRecord, text: string): boolean {
  const originKind = nonEmptyString(field(record.origin, "kind"));
  if (originKind !== null) return originKind === "human";
  const promptSource = nonEmptyString(record.promptSource);
  if (promptSource !== null) return HUMAN_PROMPT_SOURCES.has(promptSource);
  return !INJECTED_OPENING.test(text);
}

/** A prompt he typed: not a tool result, a compaction summary, an interruption, software's, or devhq's. */
export function isHumanPrompt(record: ClaudeRecord, rules: ReadRules): boolean {
  // A compaction summary carries no sender, so without this it would pass as typed.
  if (record.type !== "user" || record.isMeta === true || record.isCompactSummary === true) return false;
  if (record.isVisibleInTranscriptOnly === true) return false;
  const text = textOf(field(record.message, "content"), "text").trimStart();
  return text.length > 0 && !INTERRUPTION.test(text) && sentByPerson(record, text) && !isMachineLine(text, rules);
}

const idOf = (value: unknown): string | null =>
  typeof value === "number" ? String(value) : nonEmptyString(value);

/** Claude's tools that change files, and where each names the file. */
const EDIT_TOOLS: Readonly<Record<string, string>> = { Edit: "file_path", MultiEdit: "file_path", Write: "file_path", NotebookEdit: "notebook_path" };

/** A shell or edit call: what a receipt counts. */
function actionCallOf(block: unknown, at: number | null): ActionCall | null {
  const input = field(block, "input");
  const name = field(block, "name");
  if (name === "Bash") {
    const command = nonEmptyString(field(input, "command"));
    if (command === null) return null;
    const kept = keptCommand(command);
    return { tool: "Bash", command: kept.text, cut: kept.cut, at, background: field(input, "run_in_background") === true };
  }
  const pathField = typeof name === "string" ? EDIT_TOOLS[name] : undefined;
  const path = pathField === undefined ? null : nonEmptyString(field(input, pathField));
  return path === null ? null : { tool: "Edit", paths: [path] };
}

function taskCallOf(block: unknown): TaskCall | null {
  const input = field(block, "input");
  switch (field(block, "name")) {
    case "TaskCreate": {
      const subject = nonEmptyString(field(input, "subject"));
      return subject === null ? null : { tool: "TaskCreate", subject };
    }
    case "TaskUpdate": {
      const taskId = idOf(field(input, "taskId"));
      const status = field(input, "status");
      return taskId === null
        ? null
        : {
            tool: "TaskUpdate",
            taskId,
            status: isStepStatus(status) || status === "deleted" ? status : null,
            subject: nonEmptyString(field(input, "subject")),
          };
    }
    default:
      return null;
  }
}

const blocksOf = (record: ClaudeRecord): readonly unknown[] => {
  const content = field(record.message, "content");
  return Array.isArray(content) ? content : [];
};

// A call whose result never comes (the session was stopped mid-call) would
// otherwise be carried, and stored, for good. A result comes soon after its
// call, so one this many calls old isn't coming.
const PENDING_CALLS_KEPT = 64;

/**
 * `pending` with one more call, less the oldest past the bound. Tool-use ids
 * aren't integers, so an object's keys keep the order they came in.
 */
function withPending(pending: ClaudeState["pending"], id: string, call: ToolCall): ClaudeState["pending"] {
  const next = { ...pending, [id]: call };
  const ids = Object.keys(next);
  if (ids.length <= PENDING_CALLS_KEPT) return next;
  return Object.fromEntries(ids.slice(-PENDING_CALLS_KEPT).map((key) => [key, next[key]!]));
}

/**
 * Remembers the tool calls whose results matter until they come back: every
 * shell and edit call, and the session's own task calls (`tasks`), not a
 * subagent's.
 */
function withToolCalls(state: ClaudeState, record: ClaudeRecord, o: { tasks: boolean }): ClaudeState {
  const at = epochOf(record.timestamp);
  return blocksOf(record).reduce<ClaudeState>((next, block) => {
    const id = field(block, "type") === "tool_use" ? nonEmptyString(field(block, "id")) : null;
    const call = id === null ? null : (actionCallOf(block, at) ?? (o.tasks ? taskCallOf(block) : null));
    return id === null || call === null ? next : { ...next, pending: withPending(next.pending, id, call) };
  }, state);
}

/** A task call that succeeded, applied. Claude assigns a task's id, so a create needs its result. */
function applyTaskCall(tasks: readonly Task[] | null, call: TaskCall, result: unknown): readonly Task[] | null {
  if (call.tool === "TaskCreate") {
    const id = idOf(field(field(result, "task"), "id"));
    if (id === null) return tasks;
    const task: Task = { id, text: call.subject, status: "pending" };
    // An id created again takes its old task's place, so the list keeps its order.
    const known = tasks ?? [];
    return known.some((each) => each.id === id) ? known.map((each) => (each.id === id ? task : each)) : [...known, task];
  }
  if (tasks === null) return null;
  const { taskId, status, subject } = call;
  if (status === "deleted") return tasks.filter((task) => task.id !== taskId);
  return tasks.map((task) =>
    task.id === taskId ? { ...task, status: status ?? task.status, text: subject ?? task.text } : task,
  );
}

const isToolResult = (block: unknown): boolean => field(block, "type") === "tool_result";

// Claude has no exit-code field: a command that exits non-zero is an error
// whose text starts "Exit code N" (verified-facts, 2026-11-30).
const EXIT_CODE = /^\s*(?:Error: )?Exit code (-?\d+)\b/;

/**
 * An error that says the command never ran: he said no to it, a permission
 * rule or a hook refused it, or Claude refused its input. Any other error
 * ran, and ended in a way its text may not say.
 */
const NEVER_RAN: readonly RegExp[] = [
  /^(?:Error: )?<tool_use_error>/,
  /^(?:Error: )?The user doesn't want to (?:proceed|take this action)/,
  /^(?:Error: )?Permission (?:to use|for this action)\b/,
  /^(?:Error: )?\S*:?\S* ?hook (?:error|denied|blocked)/i,
  /^(?:Error: )?\S+ operation blocked by hook/i,
];

/**
 * How a shell command ended, from its result: its exit code, or why there
 * is none. Null when it never ran (NEVER_RAN). An error is never a pass: one
 * whose text names no exit code, or names 0, is unrecorded.
 */
function endOf(call: Extract<ActionCall, { tool: "Bash" }>, block: unknown, result: unknown): { exitCode: number | null; note: CommandNote | null } | null {
  if (typeof field(result, "timedOutAfterMs") === "number") return { exitCode: null, note: "timed out" };
  if (field(result, "interrupted") === true) return { exitCode: null, note: "stopped" };
  if (call.background || nonEmptyString(field(result, "backgroundTaskId")) !== null) return { exitCode: null, note: "background" };
  if (field(block, "is_error") !== true) {
    // A code Claude read as an answer of the command's own (grep's "No matches found"): not 0, and not recorded.
    if (nonEmptyString(field(result, "returnCodeInterpretation")) !== null) return { exitCode: null, note: "unrecorded" };
    return { exitCode: 0, note: null };
  }
  const said = [textOf(field(block, "content"), "text"), typeof result === "string" ? result : ""].map((text) => text.slice(0, 1_000));
  if (said.some((text) => NEVER_RAN.some((never) => never.test(text)))) return null;
  const code = said.map((text) => EXIT_CODE.exec(text)).find((m) => m !== null);
  return code && Number(code[1]) !== 0 ? { exitCode: Number(code[1]), note: null } : { exitCode: null, note: "unrecorded" };
}

/** The action a shell or edit call's result completes, or null when it did nothing. */
function actionOf(state: ClaudeState, id: string, call: ActionCall, block: unknown, result: unknown, at: number | null): SessionAction | null {
  const ref = state.side === null ? id : `${state.side}/${id}`;
  if (call.tool === "Edit") {
    return at === null || field(block, "is_error") === true
      ? null
      : { sessionId: state.sessionId, ref, kind: "edit", at, what: call.paths.join("\n"), exitCode: null, durationMs: null, note: null };
  }
  const end = endOf(call, block, result);
  const started = call.at ?? at;
  if (end === null || started === null) return null;
  const note = end.note ?? (call.cut === true ? "cut short" : null);
  return { sessionId: state.sessionId, ref, kind: "command", at: started, what: call.command, exitCode: end.exitCode, note, durationMs: between(call.at, at) };
}

/** Settles the calls whose results this record carries: a task call applied, a shell or edit call read as an action. */
function withToolResults(state: ClaudeState, record: ClaudeRecord): ClaudeState {
  if (Object.keys(state.pending).length === 0) return state;
  const blocks = blocksOf(record);
  // A record has one toolUseResult however many results it carries: with
  // several, it can't be told whose it is, so none of them gets it.
  const result = blocks.filter(isToolResult).length === 1 ? record.toolUseResult : undefined;
  const at = epochOf(record.timestamp);
  return blocks.reduce<ClaudeState>((next, block) => {
    const id = isToolResult(block) ? nonEmptyString(field(block, "tool_use_id")) : null;
    const call = id === null ? undefined : next.pending[id];
    if (id === null || call === undefined) return next;
    const { [id]: _settled, ...pending } = next.pending;
    if (call.tool === "Bash" || call.tool === "Edit") return withEmitted({ ...next, pending }, actionOf(next, id, call, block, result, at));
    const failed = field(block, "is_error") === true || field(result, "success") === false;
    return { ...next, pending, tasks: failed ? next.tasks : applyTaskCall(next.tasks, call, result) };
  }, state);
}

/** Adds one record to a session's state. Records must arrive in file order. */
function foldRecord(state: ClaudeState, record: ClaudeRecord, rules: ReadRules): ClaudeState {
  // A subagent's records (its own file's, or sidechain records in the session's, as
  // older ones were written) are the agent's work, not the session's chat:
  // only what it ran and changed is read, for the receipt.
  if (record.isSidechain === true || state.side !== null) {
    if (record.type === "assistant") return withToolCalls(state, record, { tasks: false });
    return record.type === "user" ? withToolResults(state, record) : state;
  }

  const at = epochOf(record.timestamp);
  // A session's records carry whichever folder the agent was in at the time,
  // which can be a subfolder or a scratch folder. Only the one Claude Code
  // filed the transcript under is the session's own.
  const cwd = nonEmptyString(record.cwd);
  const seen: ClaudeState = {
    ...state,
    folder: state.folder ?? (cwd !== null && projectNameOf(cwd) === state.project ? cwd : null),
    startedAt: earlierOf(state.startedAt, at),
    lastActivityAt: laterOf(state.lastActivityAt, at),
  };

  switch (record.type) {
    case "ai-title":
      return { ...seen, aiTitle: nonEmptyString(record.aiTitle) ?? seen.aiTitle };
    case "custom-title":
      return { ...seen, customTitle: nonEmptyString(record.customTitle) ?? seen.customTitle };
    case "pr-link": {
      const url = nonEmptyString(record.prUrl);
      return url === null ? seen : { ...seen, prUrls: withUrl(seen.prUrls, url) };
    }
    case "system":
      // Remote Control connected, with its link.
      return record.subtype === "bridge_status" ? { ...seen, chatUrl: nonEmptyString(record.url) ?? seen.chatUrl } : seen;
    case "attachment":
      // The remote session as it is now: without a link, Remote Control is off and the last link is dead.
      return field(record.attachment, "type") === "remote_session_change"
        ? { ...seen, chatUrl: nonEmptyString(field(record.attachment, "url")) }
        : seen;
    case "assistant":
      return withToolCalls(seen, record, { tasks: true });
    case "user": {
      const settled = withToolResults(seen, record);
      return isHumanPrompt(record, rules) ? { ...settled, lastHumanAt: laterOf(settled.lastHumanAt, at) } : settled;
    }
  }
}

/** A subagent's file is `<folder name>/<session id>/subagents/<agent>.jsonl`. */
function whoseFile(file: string): Pick<ClaudeState, "sessionId" | "side" | "project"> {
  const folder = dirname(file);
  if (basename(folder) !== "subagents") return { sessionId: basename(file, ".jsonl"), side: null, project: basename(folder) };
  const session = dirname(folder);
  return { sessionId: basename(session), side: basename(file, ".jsonl"), project: basename(dirname(session)) };
}

const claudeFold: Fold<ClaudeState> = {
  start: (file) => ({
    ...whoseFile(file),
    folder: null,
    aiTitle: null,
    customTitle: null,
    startedAt: null,
    lastActivityAt: null,
    lastHumanAt: null,
    chatUrl: null,
    tasks: null,
    pending: {},
    prUrls: [],
    emitted: [],
  }),
  line: (state, text, rules) => {
    const record = parseRecord(text);
    return record === null ? state : foldRecord(state, record, rules);
  },
  chat: (state, file): ChatRecord | null =>
    state.side !== null || state.startedAt === null || state.lastActivityAt === null
      ? null
      : {
          harness: "claude",
          sessionId: state.sessionId,
          file,
          folder: state.folder ?? state.project,
          title: state.customTitle ?? state.aiTitle,
          startedAt: state.startedAt,
          lastActivityAt: state.lastActivityAt,
          lastHumanAt: state.lastHumanAt,
          chatUrl: state.chatUrl,
          todo: state.tasks === null ? null : todoOf(state.tasks),
          prUrls: [...state.prUrls],
        },
};

export const claudeReader: TranscriptReader = {
  harness: "claude",
  // 2: the to-do list carries its items, and the fold's review fixes (a cleared chat
  // link, interruptions, bounded pending calls, a re-created task) rebuild the records.
  // 3: commands and edits, and subagents' files. 4: an error is never a pass, and a long line is kept cut short.
  version: 4,
  roots: (home) => [projectsOf(home)],
  discover: (root) => discoverFiles(root, "*/*.jsonl", "*/*/subagents/*.jsonl"),
  discoverFolder: (home, folder) => discoverFiles(join(projectsOf(home), projectNameOf(folder)), "*.jsonl", "*/subagents/*.jsonl"),
  read: (file, prior, rules) => readFold(claudeFold, file, prior, rules),
};
