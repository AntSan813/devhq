/**
 * Where the lock of a workspace is (workspace-lock.ts takes it): keyed by
 * the workspace's folder, which a create knows before the workspace has a
 * row and which no change moves, by its real path (realKeyOf), so a symlink
 * to it is no way round. Its file lives beside the ledger
 * (`<ledger folder>/locks/`), never in the workspace folder the changes
 * holding it create, move and remove. Its own module, so the primer, which
 * owes its writes to the lock's next holder, finds it without the lock
 * module, which pays them. A repo's lock (githooks.ts) is kept the same way,
 * by its git folder.
 */
import { createHash } from "crypto";
import { realpathSync } from "fs";
import { basename, dirname, join, resolve } from "path";
import { dbPath } from "./db";

/**
 * `dir` as one key whatever path names it: the real path of its deepest
 * folder that exists, symlinks resolved, then the rest as given. So a
 * folder reached through a symlink has the same key, made or not yet, and
 * two creates through two names for one place can't both hold a lock.
 */
export function realKeyOf(dir: string): string {
  const abs = resolve(dir);
  const rest: string[] = [];
  for (let head = abs; ; head = dirname(head)) {
    try {
      return join(realpathSync(head), ...rest);
    } catch {
      if (dirname(head) === head) return abs;
      rest.unshift(basename(head));
    }
  }
}

/** The lock file for `kind` of thing at `dir`, keyed by its real path. */
function lockFileAt(kind: "workspace" | "repo", dir: string): string {
  const abs = resolve(dir);
  const key = createHash("sha256").update(realKeyOf(abs)).digest("hex").slice(0, 16);
  // The folder's name keeps the file recognisable; the hash keeps it unique.
  const name = basename(abs).replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 40);
  return join(dirname(dbPath()), "locks", `${kind}-${name}-${key}.lock`);
}

/** The lock file for the workspace at `dir`. */
export const workspaceLockFile = (dir: string): string => lockFileAt("workspace", dir);

/**
 * The lock file for the repo whose git folder (its common dir, which every
 * worktree of it shares) is `gitDir`: held while its shared config is
 * changed on a workspace's behalf (githooks.ts), whichever workspace that is.
 */
export const repoLockFile = (gitDir: string): string => lockFileAt("repo", gitDir);
