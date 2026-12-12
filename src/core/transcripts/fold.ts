/**
 * What the Claude and Codex readers share: folding a file's lines into a
 * state from where the last read stopped, finding files under a root, and
 * the small pure helpers their folds use.
 */
import type { Dirent } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { compressedLines, completeLines, isCompressed } from "./lines";
import type { ChatRecord, FoundFile, Reading, ReadRules, SessionAction, Todo, Unlisted } from "./reader";

/** A fold's state, holding the actions its latest line completed until readFold takes them. */
export interface Emitting {
  readonly emitted: readonly SessionAction[];
}

/** A harness's transcript format, as a pure fold over lines. */
export interface Fold<S extends Emitting> {
  /** The state before a file's first line. */
  start(file: string): S;
  /**
   * Adds one complete line, and the actions it completed to `emitted`,
   * which is empty when it is called. Must not throw: a line may be anything.
   */
  line(state: S, text: string, rules: ReadRules): S;
  /** What the state says about the session, or null while there's no session to show. */
  chat(state: S, file: string): ChatRecord | null;
  /** The working folder of a file with no chat (Reading.folder), when the state knows it. */
  folder?(state: S): string | null;
}

/**
 * Reads the lines of `file` that `prior` hasn't seen into its state. The
 * state is the reading's carry, so `prior` must come from the same fold.
 * A compressed file is finished, so it is folded whole from its start, and
 * its offset is its size: it is only read again if it changes.
 */
export async function readFold<S extends Emitting>(
  fold: Fold<S>,
  file: string,
  prior: Reading | null,
  rules: ReadRules,
): Promise<Reading> {
  const compressed = isCompressed(file);
  let state = prior === null || compressed ? fold.start(file) : (prior.carry as S);
  let offset = compressed ? (await stat(file)).size : (prior?.offset ?? 0);
  const actions: SessionAction[] = [];
  for await (const line of compressed ? compressedLines(file) : completeLines(file, offset)) {
    state = fold.line(state, line.text, rules);
    if (!compressed) offset = line.end;
    // Taken a line at a time, so the carry never holds them: a session's commands would grow it without end.
    if (state.emitted.length > 0) {
      actions.push(...state.emitted);
      state = { ...state, emitted: [] };
    }
  }
  const chat = fold.chat(state, file);
  return { chat, folder: chat?.folder ?? fold.folder?.(state) ?? null, offset, carry: state, actions };
}

export const isMissing = (err: unknown): boolean => (err as { code?: unknown }).code === "ENOENT";

export const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** Why a folder or file couldn't be listed; a missing one is no failure. */
const unlisted = (path: string, err: unknown): Unlisted => ({
  unlisted: path,
  error: isMissing(err) ? null : messageOf(err),
});

/**
 * What tells one version of a file from another, as the cache stores it:
 * size, inode and mtime to the whole millisecond (its mtime_ms column).
 * Every check against a stored version takes the file's through here: bun
 * 1.4 reports mtimeMs with the sub-millisecond digits 1.3.9 dropped, so a raw
 * mtimeMs never equals the stored one.
 */
export const versionOf = (st: { size: number; mtimeMs: number; ino: number }): Omit<FoundFile, "file"> => ({
  size: st.size,
  mtimeMs: Math.trunc(st.mtimeMs),
  ino: st.ino,
});

/** A file as discovery reports it: its size, mtime and inode, or why it couldn't be read (none when it is gone). */
export async function foundFile(file: string): Promise<FoundFile | Unlisted> {
  try {
    return { file, ...versionOf(await stat(file)) };
  } catch (err) {
    return unlisted(file, err);
  }
}

/** Walks `folder` for the patterns still to match below it, each a glob per level. */
async function* walk(folder: string, patterns: readonly (readonly Bun.Glob[])[]): AsyncGenerator<FoundFile | Unlisted> {
  let entries: Dirent[];
  try {
    entries = await readdir(folder, { withFileTypes: true });
  } catch (err) {
    yield unlisted(folder, err);
    return;
  }
  for (const entry of entries) {
    if (entry.name.startsWith(".")) continue;
    const matching = patterns.filter(([level]) => level!.match(entry.name));
    const path = join(folder, entry.name);
    if (entry.isFile() && matching.some((levels) => levels.length === 1)) {
      yield await foundFile(path);
    } else if (entry.isDirectory()) {
      const below = matching.filter((levels) => levels.length > 1).map(([, ...rest]) => rest);
      if (below.length > 0) yield* walk(path, below);
    }
  }
}

/**
 * Files under `root` whose path below it matches any of `patterns`, each a
 * glob per folder level, in one walk, with their size, mtime and inode, and
 * each folder or file that couldn't be listed. It walks a folder at a time
 * rather than use Bun.Glob's scan, which gives up on the whole root at the
 * first folder it can't open. Like that scan, it skips hidden names and
 * doesn't follow links.
 */
export const discoverFiles = (root: string, ...patterns: string[]): AsyncGenerator<FoundFile | Unlisted> =>
  walk(root, patterns.map((pattern) => pattern.split("/").map((level) => new Bun.Glob(level))));

/** An action of the session's, appended to what the latest line completed. */
export const withEmitted = <S extends Emitting>(state: S, action: SessionAction | null): S =>
  action === null ? state : { ...state, emitted: [...state.emitted, action] };

/** Milliseconds from one time to a later one; null when either is unknown, or the clock went back. */
export const between = (from: number | null, to: number | null): number | null =>
  from === null || to === null || to < from ? null : to - from;

/** A JSON line as an object, or null when it isn't one. */
export function parseObject(text: string): Readonly<Record<string, unknown>> | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>)
    : null;
}

/** `value[key]` when `value` is an object, else undefined. */
export const field = (value: unknown, key: string): unknown =>
  typeof value === "object" && value !== null ? (value as Record<string, unknown>)[key] : undefined;

export const nonEmptyString = (value: unknown): string | null =>
  typeof value === "string" && value.length > 0 ? value : null;

/** An ISO timestamp as epoch milliseconds, or null when it isn't one. */
export function epochOf(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? null : ms;
}

export const laterOf = (a: number | null, b: number | null): number | null =>
  a === null ? b : b === null ? a : Math.max(a, b);

export const earlierOf = (a: number | null, b: number | null): number | null =>
  a === null ? b : b === null ? a : Math.min(a, b);

export const withUrl = (urls: readonly string[], url: string): readonly string[] =>
  urls.includes(url) ? urls : [...urls, url];

/** The text blocks of a message's content, joined; a plain string content as is. */
export function textOf(content: unknown, textType: string): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .flatMap((block: unknown) => {
      const text = field(block, "type") === textType ? nonEmptyString(field(block, "text")) : null;
      return text === null ? [] : [text];
    })
    .join("\n");
}

/** A prompt devhq typed into the session (design §10), not one he did. */
export const isMachineLine = (text: string, rules: ReadRules): boolean =>
  rules.machineLinePrefix.length > 0 && text.startsWith(rules.machineLinePrefix);

export type StepStatus = "pending" | "in_progress" | "completed";
const STEP_STATUSES: readonly unknown[] = ["pending", "in_progress", "completed"];
export const isStepStatus = (value: unknown): value is StepStatus => STEP_STATUSES.includes(value);

export interface Step {
  readonly text: string;
  readonly status: StepStatus;
}

/**
 * A to-do list: its counts and its steps. When several steps are in
 * progress, the last one listed is current: an agent that starts the next
 * step without closing the one before has moved on to it.
 */
export function todoOf(steps: readonly Step[]): Todo {
  const currentAt = steps.findLastIndex((step) => step.status === "in_progress");
  return {
    done: steps.filter((step) => step.status === "completed").length,
    total: steps.length,
    current: currentAt === -1 ? null : steps[currentAt].text,
    items: steps.map((step, i) => ({
      text: step.text,
      state: step.status === "completed" ? "done" : i === currentAt ? "current" : "waiting",
    })),
  };
}
