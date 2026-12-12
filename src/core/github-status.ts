/**
 * Whether GitHub is answering the watcher (ui-spec 1.4, "GitHub quiet"):
 * when the poller (daemon/poller.ts) last asked it and had its answer, and,
 * while it can't, for how many rounds in a row and why. The poller keeps it
 * in ~/.devhq/cache/github.json; the pages read it for their banner, since
 * a Deck that says nothing while reviews go unread would be untrue.
 *
 * The banner shows only when gh is there and the poller has failed twice
 * running: once may be a moment's blip. With gh not installed there is no
 * banner (doctor's gh check fails instead, on Settings › Doctor). It leaves on
 * the next round that has GitHub's answer.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "fs";
import { dirname, join } from "path";
import { dbPath } from "./db";
import type { GhTrouble } from "./pr";

export interface GitHubStatus {
  /** When a round of the poller last asked GitHub and had its answer; null when none has since this was first kept. */
  checkedAt: number | null;
  /** While it can't: the rounds in a row that couldn't ask, and why the last couldn't, when. */
  failing: { rounds: number; kind: GhTrouble["kind"]; why: string; at: number } | null;
}

/** The rounds in a row that fail before the pages say so. */
export const QUIET_AFTER_ROUNDS = 2;

const VERSION = 1;
const NOTHING_YET: GitHubStatus = { checkedAt: null, failing: null };

/** Beside the ledger it is about (~/.devhq/cache/github.json): a ledger elsewhere, as each test's is, has its own. */
export function githubStatusFile(): string {
  return join(dirname(dbPath()), "cache", "github.json");
}

/** What the poller last kept; nothing yet when there is no file, or none it can read. */
export function readGitHubStatus(file = githubStatusFile()): GitHubStatus {
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as { v?: unknown } & Partial<GitHubStatus>;
    if (parsed.v !== VERSION) return NOTHING_YET;
    return { checkedAt: typeof parsed.checkedAt === "number" ? parsed.checkedAt : null, failing: parsed.failing ?? null };
  } catch {
    return NOTHING_YET;
  }
}

/** Kept whole: written beside the file and moved over it, so a page never reads half of it. */
function keep(status: GitHubStatus, file: string): void {
  mkdirSync(dirname(file), { recursive: true });
  const part = `${file}.${process.pid}.part`;
  writeFileSync(part, JSON.stringify({ v: VERSION, ...status }));
  renameSync(part, file);
}

/** A round had GitHub's answer. */
export function recordGitHubAnswered(at: number, file = githubStatusFile()): void {
  keep({ checkedAt: at, failing: null }, file);
}

/** A round couldn't ask GitHub, for `trouble`. */
export function recordGitHubFailed(trouble: GhTrouble, at: number, file = githubStatusFile()): GitHubStatus {
  const was = readGitHubStatus(file);
  const status: GitHubStatus = { checkedAt: was.checkedAt, failing: { rounds: (was.failing?.rounds ?? 0) + 1, kind: trouble.kind, why: trouble.why, at } };
  keep(status, file);
  return status;
}

/** What the banner says, when it shows: gh logged out, or GitHub not answering, since when it last did (null: not since this was kept). */
export function gitHubQuiet(s: GitHubStatus): { loggedOut: boolean; since: number | null } | null {
  if (s.failing === null || s.failing.rounds < QUIET_AFTER_ROUNDS || s.failing.kind === "missing") return null;
  return { loggedOut: s.failing.kind === "unauthenticated", since: s.checkedAt };
}
