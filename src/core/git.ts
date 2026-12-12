/**
 * Every git call devhq makes goes through one of two runners here, each
 * with a time limit, so a git that hangs (a stalled fsmonitor hook, a
 * credential helper waiting on a prompt no one sees, a network that drops
 * packets) never holds devhq up, nor the watcher, its pages and its lock: a
 * call that doesn't answer in time reads as git failing, which each caller
 * already handles. The async runner (gitAsync) is run-bounded.ts's: its
 * whole process group is killed at the limit or when the watcher stops
 * (`signal`), which the daemon's calls pass down. The sync one (gitSync)
 * has a spawn timeout. A look at a checkout (status, log, show) has
 * LOOK_TIMEOUT_MS; what crosses the network (fetch, ls-remote) has
 * FETCH_TIMEOUT_MS; what writes or deletes a whole checkout and runs its
 * hooks (worktree add, remove, move) has CHECKOUT_TIMEOUT_MS. That git is
 * never left a terminal to prompt on: it runs in a session of its own.
 *
 * A command he runs at a terminal is the exception (setGitAtTerminal, which
 * the command line sets): he is there to wait, and to stop it, so git takes
 * as long as it takes, a healthy slow fetch or checkout hook included, and
 * keeps his terminal, so it can ask him for a key's passphrase or a
 * password, as it would outside devhq.
 */
import { realpathSync } from "fs";
import { resolve } from "path";
import { runBounded } from "./run-bounded";
import { DevhqError } from "../ui";

/** The most a look at a checkout may take: status, log, show, rev-parse. */
export const LOOK_TIMEOUT_MS = 20_000;
/** The most a call across the network may take: fetch, ls-remote. */
export const FETCH_TIMEOUT_MS = 2 * 60_000;
/** The most a call that writes or deletes a whole checkout, hooks and all, may take: worktree add, remove, move. */
export const CHECKOUT_TIMEOUT_MS = 5 * 60_000;

/** How a git call is bounded: its limit (LOOK_TIMEOUT_MS unless it says), and the watcher's stop, when the daemon makes it. */
export interface GitCall {
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface GitAnswer {
  ok: boolean;
  /** git's exit code; null when it was stopped (its time limit, the watcher) or never ran. */
  code: number | null;
  stdout: string;
  stderr: string;
}

let atTerminal = false;

/** Whether git runs for a person at a terminal (the file's head): unbounded, in this process's session. Off by default. */
export function setGitAtTerminal(on: boolean): void {
  atTerminal = on;
}

/** Run git in `cwd`, bounded (run-bounded.ts): it can't hold anything up. At a terminal, unbounded and on that terminal. */
export async function gitAsync(cwd: string, args: readonly string[], o: GitCall = {}): Promise<GitAnswer> {
  if (atTerminal) return gitAtTerminal(cwd, args);
  const r = await runBounded(["git", "-C", cwd, ...args], { env: process.env, timeoutMs: o.timeoutMs ?? LOOK_TIMEOUT_MS, signal: o.signal });
  const code = r.stopped === null ? r.exitCode : null;
  return { ok: code === 0, code, stdout: r.stdout, stderr: r.stderr.trim() };
}

/** git as a shell would run it at his terminal: waited for however long it takes, in his session, his terminal its stdin. */
async function gitAtTerminal(cwd: string, args: readonly string[]): Promise<GitAnswer> {
  let proc: ReturnType<typeof Bun.spawn<"inherit", "pipe", "pipe">>;
  try {
    proc = Bun.spawn(["git", "-C", cwd, ...args], { env: process.env, stdin: "inherit", stdout: "pipe", stderr: "pipe" });
  } catch (err) {
    return { ok: false, code: null, stdout: "", stderr: err instanceof Error ? err.message : String(err) };
  }
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { ok: code === 0, code, stdout, stderr: stderr.trim() };
}

export async function isGitRepo(cwd: string, o: GitCall = {}): Promise<boolean> {
  return (await gitAsync(cwd, ["rev-parse", "--is-inside-work-tree"], o)).ok;
}

export async function fetchOrigin(cwd: string, o: GitCall = {}): Promise<void> {
  const r = await gitAsync(cwd, ["fetch", "origin", "--prune"], { timeoutMs: FETCH_TIMEOUT_MS, ...o });
  if (!r.ok) throw new DevhqError(`Failed to fetch from origin${r.stderr ? `: ${r.stderr.split("\n").at(-1)}` : ""}`, "GIT_FETCH_FAILED");
}

export async function remoteBranchExists(cwd: string, branch: string, o: GitCall = {}): Promise<boolean> {
  const r = await gitAsync(cwd, ["ls-remote", "--heads", "origin", branch], { timeoutMs: FETCH_TIMEOUT_MS, ...o });
  return r.ok && r.stdout.trim().length > 0;
}

export async function localBranchExists(cwd: string, branch: string, o: GitCall = {}): Promise<boolean> {
  return (await gitAsync(cwd, ["rev-parse", "--verify", branch], o)).ok;
}

/**
 * Add a worktree of `branch` at `worktreePath`: the local branch when there
 * is one, else a new one tracking origin's, else a new one from
 * `origin/<baseBranch>`. Says whether it made the local branch, so undoing
 * it deletes only a branch it made.
 */
export async function worktreeAdd(
  cwd: string,
  worktreePath: string,
  branch: string,
  baseBranch: string,
  o: Pick<GitCall, "signal"> = {},
): Promise<{ createdBranch: boolean }> {
  // Prune stale worktrees first
  await gitAsync(cwd, ["worktree", "prune"], o);

  const remoteExists = await remoteBranchExists(cwd, branch, o);
  const localExists = await localBranchExists(cwd, branch, o);
  // So that a failure removes only a worktree this add made.
  const wasWorktree = isWorktreeAt(cwd, worktreePath);

  const add = (args: string[]) => gitAsync(cwd, ["worktree", "add", ...args], { timeoutMs: CHECKOUT_TIMEOUT_MS, ...o });
  const result = remoteExists
    ? // Branch exists on remote — track it
      localExists
      ? await add([worktreePath, branch])
      : await add(["--track", "-b", branch, worktreePath, `origin/${branch}`])
    : localExists
      ? // Local branch only
        await add([worktreePath, branch])
      : // New branch from base
        await add(["-b", branch, worktreePath, `origin/${baseBranch}`]);

  if (!result.ok) {
    const stderr = result.stderr;
    // A failed add leaves nothing of its own: git keeps the worktree when
    // only its post-checkout hook failed, and `-b` makes the branch first.
    // The worktree goes before the branch, which git won't delete while it
    // is checked out there.
    const left: string[] = [];
    if (!wasWorktree && isWorktreeAt(cwd, worktreePath)) {
      const removed = gitSync(cwd, ["worktree", "remove", "--force", worktreePath]);
      if (!removed.ok) left.push(`the worktree at ${worktreePath} (${removed.stderr})`);
    }
    if (!localExists && (await localBranchExists(cwd, branch, o))) {
      const deleted = gitSync(cwd, ["branch", "-D", branch]);
      if (!deleted.ok) left.push(`the branch ${branch} (${deleted.stderr})`);
    }
    throw new DevhqError(
      `Failed to create worktree: ${stderr}${left.length > 0 ? `\nAnd couldn't remove what git made: ${left.join("; ")}` : ""}`,
      "GIT_WORKTREE_ADD_FAILED",
    );
  }
  return { createdBranch: !localExists };
}

/** Whether `repo` has a worktree registered at `path` (`git worktree list`, which names it by its real path). */
function isWorktreeAt(repo: string, path: string): boolean {
  const listed = gitSync(repo, ["worktree", "list", "--porcelain"]);
  if (!listed.ok) return false;
  const at = new Set([resolve(path), realOr(path)]);
  return listed.stdout
    .split("\n")
    .some((line) => line.startsWith("worktree ") && (at.has(line.slice(9)) || at.has(realOr(line.slice(9)))));
}

const realOr = (path: string): string => {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
};

/**
 * Run git in `cwd` and wait for it, at most `timeoutMs` (LOOK_TIMEOUT_MS
 * unless it says): where a caller can't wait for a promise. It blocks the
 * process while it runs, so the limit is what bounds it. At a terminal, as
 * long as it takes, his terminal its stdin.
 */
export function gitSync(cwd: string, args: readonly string[], o: { timeoutMs?: number } = {}): GitAnswer {
  const timeoutMs = o.timeoutMs ?? LOOK_TIMEOUT_MS;
  const bound = atTerminal ? { stdin: "inherit" as const } : { timeout: timeoutMs, killSignal: "SIGKILL" as const };
  const result = Bun.spawnSync(["git", "-C", cwd, ...args], { stdout: "pipe", stderr: "pipe", env: process.env, ...bound });
  if (result.exitedDueToTimeout) {
    // Its subcommand: the first word that is no option, nor the value of a -c.
    const verb = args.find((a, i) => !a.startsWith("-") && args[i - 1] !== "-c") ?? "";
    return { ok: false, code: null, stdout: "", stderr: `git ${verb} didn't answer within ${Math.max(1, Math.round(timeoutMs / 1000))} s` };
  }
  return { ok: result.exitCode === 0, code: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString().trim() };
}

/**
 * `git worktree remove`. Unforced, git removes only a clean worktree, a
 * second guard behind whatever looked before; `force` takes its untracked
 * and changed files too, so it is only for a worktree devhq just made (an
 * undo) or one he said to remove anyway, after the look.
 */
export async function worktreeRemove(cwd: string, worktreePath: string, o: { force: boolean }): Promise<void> {
  const result = gitSync(cwd, ["worktree", "remove", ...(o.force ? ["--force"] : []), worktreePath], { timeoutMs: CHECKOUT_TIMEOUT_MS });
  if (!result.ok) {
    throw new DevhqError(`Failed to remove worktree: ${result.stderr}`, "GIT_WORKTREE_REMOVE_FAILED");
  }
  worktreePrune(cwd);
}

/** Forget worktrees whose folders are gone. */
export function worktreePrune(repo: string): void {
  gitSync(repo, ["worktree", "prune"]);
}

/** `git worktree move`: the worktree at `from` (and its untracked files) to `to`, which must not exist. */
export function worktreeMove(repo: string, from: string, to: string): void {
  const result = gitSync(repo, ["worktree", "move", from, to], { timeoutMs: CHECKOUT_TIMEOUT_MS });
  if (!result.ok) {
    throw new DevhqError(`git couldn't move the worktree ${from} to ${to}: ${result.stderr}`, "GIT_WORKTREE_MOVE_FAILED");
  }
}

/**
 * Tell `repo` where its worktree now is after its folder was renamed by
 * hand (`git worktree repair <path>`), so git finds it there and not where
 * it was.
 */
export function worktreeRepair(repo: string, path: string): void {
  const result = gitSync(repo, ["worktree", "repair", path]);
  if (!result.ok) {
    throw new DevhqError(`git couldn't repair the worktree at ${path}: ${result.stderr}`, "GIT_WORKTREE_REPAIR_FAILED");
  }
}

/** `git branch -D`: for undoing a branch this devhq made itself, never one that was someone's already. */
export function deleteBranch(repo: string, branch: string): void {
  const result = gitSync(repo, ["branch", "-D", branch]);
  if (!result.ok) throw new DevhqError(`git couldn't delete branch ${branch}: ${result.stderr}`, "GIT_BRANCH_DELETE_FAILED");
}

/** The top of the git checkout `dir` is in, or null when it is in none. */
export function checkoutTop(dir: string): string | null {
  const result = gitSync(dir, ["rev-parse", "--show-toplevel"]);
  return result.ok ? result.stdout.trim() : null;
}

/**
 * What git ignores in the checkout at `dir` and doesn't track, as paths
 * relative to it: each such file, and a folder holding nothing else as the
 * one entry ("node_modules/"). Removing the worktree deletes them, git
 * keeping none. Null when git couldn't say in LOOK_TIMEOUT_MS.
 */
export function ignoredFiles(dir: string): string[] | null {
  const r = gitSync(dir, ["--no-optional-locks", "ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--directory"]);
  return r.ok ? r.stdout.split("\0").filter((p) => p !== "") : null;
}

/** The content of `path` (relative to the checkout's top) as HEAD has it, or null when HEAD has none. */
export function fileAtHead(dir: string, path: string): string | null {
  const result = gitSync(dir, ["show", `HEAD:${path}`]);
  return result.ok ? result.stdout : null;
}

/**
 * `git status` asked for every change a checkout holds, a line each: every
 * untracked file (not its folder) and every submodule change, whatever his
 * git config says to show (status.showUntrackedFiles=no, a submodule's
 * ignore setting). What decides whether a checkout's work may be lost reads
 * this, since a file it hid would be deleted unasked.
 */
const EVERY_CHANGE_STATUS = [
  "-c",
  "status.showUntrackedFiles=all",
  "status",
  "--porcelain",
  "--untracked-files=all",
  "--ignore-submodules=none",
];

/** A commit that exists in a checkout and nowhere else. */
export interface LoneCommit {
  sha: string;
  subject: string;
}

/**
 * What removing a checkout would lose, and whether git could say. A
 * checkout git can't read is never taken for a clean one: whatever asks
 * before deleting must treat it as at risk.
 */
export type CheckoutWork =
  | { readable: true; uncommitted: string[]; unpushed: LoneCommit[] }
  | { readable: false; why: string };

/**
 * What removing the checkout at `dir` would lose: its uncommitted changes
 * (git status lines), and the commits on HEAD that no remote has and that
 * aren't in `origin/<base>` as the same change (so a branch squash-merged
 * one commit at a time and deleted on the remote isn't counted). Read with
 * --no-optional-locks, since an agent may be committing in it.
 */
export function checkoutWork(dir: string, base: string, o: { timeoutMs?: number } = {}): CheckoutWork {
  const status = gitSync(dir, ["--no-optional-locks", ...EVERY_CHANGE_STATUS], o);
  if (!status.ok) return { readable: false, why: status.stderr || "git status failed" };
  const uncommitted = status.stdout.split("\n").filter((l) => l.trim() !== "");

  const lone = gitSync(dir, ["log", "--format=%H %s", "HEAD", "--not", "--remotes"], o);
  if (!lone.ok) return { readable: false, why: lone.stderr || "git log failed" };
  const commits = lone.stdout
    .split("\n")
    .filter((l) => l.trim() !== "")
    .map((l) => ({ sha: l.slice(0, 40), subject: l.slice(41) }));
  if (commits.length === 0) return { readable: true, uncommitted, unpushed: [] };

  // `git cherry` marks a commit "-" when the base has the same change. When
  // the base can't be read, nothing is taken to be in it.
  const cherry = gitSync(dir, ["cherry", `origin/${base}`, "HEAD"], o);
  const inBase = new Set(
    cherry.ok ? cherry.stdout.split("\n").filter((l) => l.startsWith("- ")).map((l) => l.slice(2).trim()) : [],
  );
  return { readable: true, uncommitted, unpushed: commits.filter((c) => !inBase.has(c.sha)) };
}

export interface WorktreeInfo {
  path: string;
  branch: string;
  commit: string;
}

export async function worktreeList(cwd: string, o: GitCall = {}): Promise<WorktreeInfo[]> {
  const result = await gitAsync(cwd, ["worktree", "list", "--porcelain"], o);
  if (!result.ok) return [];

  const output = result.stdout.trim();
  if (!output) return [];

  const worktrees: WorktreeInfo[] = [];
  let current: Partial<WorktreeInfo> = {};

  for (const line of output.split("\n")) {
    if (line.startsWith("worktree ")) {
      current.path = line.slice(9);
    } else if (line.startsWith("HEAD ")) {
      current.commit = line.slice(5, 12); // short hash
    } else if (line.startsWith("branch ")) {
      current.branch = line.slice(7).replace("refs/heads/", "");
    } else if (line === "") {
      if (current.path && current.branch) {
        worktrees.push(current as WorktreeInfo);
      }
      current = {};
    }
  }
  // Handle last entry (no trailing blank line)
  if (current.path && current.branch) {
    worktrees.push(current as WorktreeInfo);
  }

  return worktrees;
}

/** The commit `rev` names in the checkout at `cwd` (its full id), or why git can't say: no such commit here, or git failing. */
export async function commitOf(cwd: string, rev: string, o: GitCall = {}): Promise<{ commit: string } | { why: string }> {
  const r = await gitAsync(cwd, ["rev-parse", "--verify", "--end-of-options", `${rev}^{commit}`], o);
  return r.ok ? { commit: r.stdout.trim() } : { why: r.stderr || `git couldn't read ${rev}` };
}

/**
 * Whether commit `commit` is `tip` or one of its ancestors, in the checkout
 * at `cwd`: every change it holds is in `tip`. Null when git can't say: a
 * commit this checkout doesn't have (pushed from elsewhere and never
 * fetched), or git failing.
 */
export async function isAncestor(cwd: string, commit: string, tip: string, o: GitCall = {}): Promise<boolean | null> {
  // git says 0 for yes and 1 for no; anything else is that it couldn't tell.
  const r = await gitAsync(cwd, ["merge-base", "--is-ancestor", "--end-of-options", commit, tip], o);
  return r.code === 0 ? true : r.code === 1 ? false : null;
}

export async function currentBranch(cwd: string, o: GitCall = {}): Promise<string> {
  return (await gitAsync(cwd, ["rev-parse", "--abbrev-ref", "HEAD"], o)).stdout.trim();
}

/** How many uncommitted changes the checkout at `cwd` holds, counted as checkoutWork counts them. */
export async function uncommittedCount(cwd: string, o: GitCall = {}): Promise<number> {
  const lines = (await gitAsync(cwd, EVERY_CHANGE_STATUS, o)).stdout.trim();
  return lines ? lines.split("\n").length : 0;
}

/**
 * Commits ahead and behind the given base branch.
 * - ahead: commits on HEAD not in base (local work not yet in base)
 * - behind: commits on base not in HEAD (base has advanced)
 *
 * Uses `origin/<base>` so the counts reflect the last-fetched remote state.
 * Callers that need fresh counts must fetch first.
 *
 * Returns null if the base ref can't be resolved (e.g. never fetched).
 */
export async function commitsAheadBehind(
  cwd: string,
  base: string,
  o: GitCall = {},
): Promise<{ ahead: number; behind: number } | null> {
  const result = await gitAsync(cwd, ["rev-list", "--left-right", "--count", `origin/${base}...HEAD`], o);
  if (!result.ok) return null;
  // Output is "<behind>\t<ahead>" — left side is origin/<base>, right side is HEAD.
  const parts = result.stdout.trim().split(/\s+/).map(Number);
  if (parts.length !== 2 || parts.some(Number.isNaN)) return null;
  return { behind: parts[0], ahead: parts[1] };
}

/**
 * Unix timestamp of the last commit on HEAD. Returns null for empty repos.
 */
export async function lastCommitTimestamp(cwd: string, o: GitCall = {}): Promise<number | null> {
  const result = await gitAsync(cwd, ["log", "-1", "--format=%ct"], o);
  if (!result.ok) return null;
  const ts = parseInt(result.stdout.trim(), 10);
  return Number.isNaN(ts) ? null : ts;
}

/**
 * Whether HEAD is fully merged into `origin/<base>`. Uses `git cherry` which
 * detects patch-equivalent commits, so squash-merged branches also register
 * as merged (unlike `merge-base --is-ancestor`, which only catches fast-forward
 * and merge-commit integrations).
 *
 * Returns false if the base can't be resolved.
 */
export async function isBranchMerged(cwd: string, base: string, o: GitCall = {}): Promise<boolean> {
  const result = await gitAsync(cwd, ["cherry", `origin/${base}`, "HEAD"], o);
  if (!result.ok) return false;
  const out = result.stdout.trim();
  // Lines starting with `+` are commits on HEAD with no equivalent in base.
  // Empty output OR all lines starting with `-` means fully merged.
  if (out === "") return true;
  return out.split("\n").every((line) => line.startsWith("-"));
}

