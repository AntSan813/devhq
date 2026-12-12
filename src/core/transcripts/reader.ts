/**
 * The transcript reader contract (design §5.3). A reader turns one harness's
 * transcript files into evidence about a session: a link to its chat, its
 * own to-do count, and when he last typed. Evidence only: nothing here
 * decides a session's status. Nothing under `transcripts` imports from
 * `agents`; a harness adapter there names its reader (design §5.2).
 *
 * In the same pass, a reader reads what a session did that a receipt
 * counts (SessionAction): each shell command it ran, and each change it
 * made with a tool that edits files, from the harness's own record of the
 * tool call and its result.
 */

import type { HarnessId } from "../harness-id";

/**
 * A step of the harness's own to-do list, in its words. `current` is the
 * step it is on (Todo.current); a step it started and then moved on from
 * without closing reads `waiting`, as one not started does.
 */
export interface TodoItem {
  text: string;
  state: "done" | "current" | "waiting";
}

export interface Todo {
  done: number;
  total: number;
  /** The step in progress, in the harness's words. */
  current: string | null;
  /** Every step, in the harness's order. */
  items: TodoItem[];
}

/** What a transcript says about one session. Times are epoch milliseconds. */
export interface ChatRecord {
  harness: HarnessId;
  sessionId: string;
  /** The transcript's absolute path. */
  file: string;
  /**
   * Where the harness filed the session: its working folder's absolute path.
   * Claude files a transcript under a name it derives from that path; until a
   * record confirms the path, this is that name (`-home-me-work`).
   */
  folder: string;
  title: string | null;
  startedAt: number;
  lastActivityAt: number;
  /** When he last sent a prompt himself: not a tool result, not a `devhq:` line, not software. */
  lastHumanAt: number | null;
  /** A link that opens the session's chat. Claude: Remote Control's, while it is on. */
  chatUrl: string | null;
  /** The harness's own to-do list; null when the session never kept one. */
  todo: Todo | null;
  /** Pull requests the session opened, oldest first. */
  prUrls: string[];
}

/**
 * Why a command's exit code says nothing of how its checks ended:
 *   background  it was sent to the background, and how it ended isn't read
 *   stopped     he, or the harness, stopped it before it ended
 *   timed out   it ran past the harness's limit and was killed
 *   unrecorded  the harness didn't record it (Claude read the code as a
 *               result of its own: grep's "No matches found"; an error
 *               whose text names no exit code)
 *   cut short   its line was longer than devhq keeps (COMMAND_KEPT): the
 *               middle that is missing may hold what decides it
 */
export const COMMAND_NOTES = ["background", "stopped", "timed out", "unrecorded", "cut short"] as const;
export type CommandNote = (typeof COMMAND_NOTES)[number];

/** How much of a command line is kept: enough for every check it runs, not a heredoc's whole file. */
export const COMMAND_KEPT = 2_000;

/** How much of a longer line's end is kept: what runs last, and a `|| true` or `| tail`, are there. */
const COMMAND_END_KEPT = 500;

/**
 * A command line as kept: whole when it fits in COMMAND_KEPT, else its
 * start and its end, from a line break where there is one, so a check run
 * after a long heredoc is still seen. Cut, its exit code is read as
 * telling nothing (the `cut short` note).
 */
export function keptCommand(line: string): { text: string; cut: boolean } {
  if (line.length <= COMMAND_KEPT) return { text: line, cut: false };
  const end = line.slice(-COMMAND_END_KEPT);
  const fromLine = end.indexOf("\n");
  const tail = fromLine === -1 ? end : end.slice(fromLine + 1);
  return { text: `${line.slice(0, COMMAND_KEPT - tail.length - 1)}\n${tail}`, cut: true };
}

/**
 * A shell command a session ran, or files it changed with an editing tool,
 * once the tool's result is in the transcript: a command still running is
 * read when it ends. Times are epoch milliseconds.
 */
export interface SessionAction {
  /** The session it is part of: for a subagent's own file, the session that started the subagent. */
  sessionId: string;
  /** Read again, the same action has the same ref: its tool call's id, after the subagent's for a subagent's. */
  ref: string;
  kind: "command" | "edit";
  /** A command: when it started. An edit: when it took effect. */
  at: number;
  /** A command's line, as keptCommand keeps it; an edit's paths, one per line. */
  what: string;
  /** Null when the transcript doesn't say (`note` says why), and for an edit. */
  exitCode: number | null;
  durationMs: number | null;
  note: CommandNote | null;
}

export interface ReadRules {
  /** A prompt that starts with this was typed by devhq, not by him (design §10). */
  machineLinePrefix: string;
}

export const DEVHQ_RULES: ReadRules = { machineLinePrefix: "devhq:" };

export interface FoundFile {
  file: string;
  size: number;
  mtimeMs: number;
  /** The file's inode: a new one at the same path means the file was replaced. */
  ino: number;
}

/**
 * A folder or file that discovery couldn't list. What it holds is unknown
 * this time, not gone.
 */
export interface Unlisted {
  readonly unlisted: string;
  /** Why; null when it doesn't exist, which is no failure: a harness he never ran has no root. */
  readonly error: string | null;
}

/** How far a reader got through a file, and what it saw. */
export interface Reading {
  /** Null while the file holds no session to show: nothing timestamped yet, or a subagent's. */
  chat: ChatRecord | null;
  /**
   * The working folder of a file with no chat of its own (a subagent's), so
   * a refresh of that folder reads it again; a chat's own folder otherwise.
   */
  folder?: string | null;
  /** Bytes read so far. The next read resumes here. */
  offset: number;
  /** The actions whose results were in the lines this read covered, in file order. */
  actions: readonly SessionAction[];
  /**
   * The reader's own running state, as JSON. The chat alone can't resume a
   * fold: rebuilding a to-do list needs every task's status, and a tool
   * call whose result hasn't been written yet.
   */
  carry: unknown;
}

/** A file in which a harness keeps its sessions' titles, apart from their transcripts. */
export interface TitleIndex {
  /** Where it is, for a home folder. */
  file(home: string): string;
  /** Its titles, by session id. */
  read(file: string): Promise<ReadonlyMap<string, string>>;
}

export interface TranscriptReader {
  readonly harness: HarnessId;
  /** A bump makes the cache rebuild every record this reader made. */
  readonly version: number;
  /** Where this harness keeps transcripts, for a home folder. */
  roots(home: string): string[];
  /**
   * Every transcript under a root, with what the cache needs to tell if it
   * changed, and every folder or file under it that couldn't be listed.
   */
  discover(root: string): AsyncIterable<FoundFile | Unlisted>;
  /**
   * Every transcript the harness filed under one working folder, when its
   * layout says where those are (Claude names a folder for each). Without
   * it, a folder's new transcripts are found only by `discover`.
   */
  discoverFolder?(home: string, folder: string): AsyncIterable<FoundFile | Unlisted>;
  /**
   * The transcripts under a root that a session started lately may be in,
   * when the harness files them by date rather than by folder (Codex): a
   * folder's refresh finds its new ones there, between full refreshes.
   */
  discoverRecent?(root: string, now: number): AsyncIterable<FoundFile | Unlisted>;
  /**
   * Reads a file from where `prior` stopped, or from its start when `prior`
   * is null. Streams; never loads a file whole.
   */
  read(file: string, prior: Reading | null, rules: ReadRules): Promise<Reading>;
  /**
   * Where this harness titles its sessions, when not in their transcripts.
   * A rename then changes only the index, so the cache reads it again
   * whenever it changes and takes this reader's titles from it.
   */
  readonly titles?: TitleIndex;
}
