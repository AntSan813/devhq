import { existsSync } from "fs";
import { CHECKOUT_TIMEOUT_MS, FETCH_TIMEOUT_MS, gitAsync, uncommittedCount } from "./git";
import { primaryCheckout, type WorkspaceLocation } from "./layout";
import { workspaceFinished } from "./pr-sync";
import type { Workspace } from "./workspaces";

export type SyncStatus = "synced" | "skipped" | "conflict" | "failed" | "up-to-date";

export interface SyncOneResult {
  branch: string;
  dir: string;
  status: SyncStatus;
  reason?: string;
  /** True if the merge moved HEAD (i.e., there were new upstream commits). */
  changed?: boolean;
}

export interface SyncOneOptions {
  /** If true, fetch inside the worktree before merging. Default true. */
  fetch?: boolean;
  /**
   * How to handle uncommitted work.
   * - "stash" (default): stash, merge, pop
   * - "skip": return status "skipped" if uncommitted changes exist
   */
  onDirty?: "stash" | "skip";
}

/**
 * Sync a single workspace by merging origin/<baseBranch> into its current branch.
 *
 * Returns a SyncOneResult describing the outcome. Never throws — callers
 * inspect the status to decide how to present the result.
 *
 * Merge semantics (not rebase) are intentional: consistent with `devhq workspace sync`,
 * reversible, and safe for shared branch history.
 */
export async function syncOne(
  dir: string,
  baseBranch: string,
  opts: SyncOneOptions = {},
): Promise<SyncOneResult> {
  const { fetch = true, onDirty = "stash" } = opts;
  // Every git call bounded (git.ts).
  const git = async (args: string[], timeoutMs?: number) => {
    const r = await gitAsync(dir, args, timeoutMs ? { timeoutMs } : {});
    return { ok: r.ok, output: `${r.stdout}${r.stderr}`.trim() };
  };
  const popStash = async () => {
    const list = await git(["stash", "list"]);
    if (list.ok && list.output.includes(STASH_MESSAGE)) await git(["stash", "pop"], CHECKOUT_TIMEOUT_MS);
  };
  const head = await git(["rev-parse", "--abbrev-ref", "HEAD"]);
  const branch = head.ok ? head.output : "";

  if (!existsSync(dir)) {
    return { branch, dir, status: "skipped", reason: "directory missing" };
  }

  // Handle uncommitted work
  const dirty = await uncommittedCount(dir);
  let stashed = false;
  if (dirty > 0) {
    if (onDirty === "skip") {
      return { branch, dir, status: "skipped", reason: "uncommitted changes" };
    }
    const stash = await git(["stash", "push", "--include-untracked", "-m", STASH_MESSAGE], CHECKOUT_TIMEOUT_MS);
    if (!stash.ok) {
      return { branch, dir, status: "failed", reason: "stash failed" };
    }
    stashed = true;
  }

  if (fetch) {
    const fetchResult = await git(["fetch", "origin"], FETCH_TIMEOUT_MS);
    if (!fetchResult.ok) {
      if (stashed) await popStash();
      return { branch, dir, status: "failed", reason: "fetch failed" };
    }
  }

  const before = (await git(["rev-parse", "HEAD"])).output;
  const merge = await git(["merge", `origin/${baseBranch}`, "--no-edit"], CHECKOUT_TIMEOUT_MS);

  if (merge.ok) {
    const after = (await git(["rev-parse", "HEAD"])).output;
    const changed = before !== after;
    if (stashed) await popStash();
    return {
      branch,
      dir,
      status: changed ? "synced" : "up-to-date",
      changed,
    };
  }

  if (merge.output.includes("CONFLICT")) {
    await git(["merge", "--abort"]);
    if (stashed) await popStash();
    return {
      branch,
      dir,
      status: "conflict",
      reason: "merge conflicts — resolve manually",
    };
  }

  if (stashed) await popStash();
  return {
    branch,
    dir,
    status: "failed",
    reason: merge.output.slice(0, 200),
  };
}

const STASH_MESSAGE = "devhq workspace sync: auto-stash";

/**
 * What syncing `ws` comes to when it is finished (pr-sync.ts
 * workspaceFinished): skipped, "merged", nothing of it touched; null when
 * it isn't, and is synced. It needs nothing of its base, and once
 * squash-merged, merging its base in makes a commit no merged pull request
 * holds, which ends its merged line and has its Remove refused (#47). Every
 * sync of a workspace asks it first: the one after a removal, `workspace
 * sync`, and `workspace cd`'s.
 */
export async function skippedAsMerged(ws: Pick<Workspace, "uid" | "project" | "branch" | "created_at"> & WorkspaceLocation): Promise<SyncOneResult | null> {
  return (await workspaceFinished(ws)) ? { branch: ws.branch, dir: primaryCheckout(ws), status: "skipped", reason: "merged" } : null;
}
