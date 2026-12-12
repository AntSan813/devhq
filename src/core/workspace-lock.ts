/**
 * One change to a workspace at a time, and no work begun in it during one.
 * create, convert, add-repo and cleanup each move or remove a workspace's
 * folders, worktrees and rows over several steps, so two at once on one
 * workspace would interleave: a cleanup removing what a convert is halfway
 * through moving. Each holds the workspace's lock exclusively for as long
 * as it runs. What begins work in a workspace (`svc start`, `svc restart`,
 * `svc setup`, `devhq adopt`, `devhq start`) holds it shared: any number of
 * those go on side by side (an adopt during a long `svc start`), and none
 * while a change has it. A take the lock refuses is refused at once, with
 * who holds it.
 *
 * The lock is keyed by the workspace's folder (workspace-lock-file.ts).
 *
 * A change that found the lock held may owe the workspace its primer (his
 * ticket rename while svc start runs: primer.ts owePrimer). An exclusive
 * holder pays what is owed as it takes the lock, and again before it lets
 * go, for one owed while it held it. A shared holder may not write in the
 * workspace while others share it, so it pays before it takes the lock and
 * after it lets go, each time only if it can have the lock to itself for
 * the moment: the last to let go does.
 */
import { takeFileLock, type LockMode } from "./file-lock";
import { payOwedPrimer, payOwedPrimerWhenFree } from "./primer";
import { workspaceLockFile } from "./workspace-lock-file";
import { getWorkspaceByUid, type Workspace } from "./workspaces";
import { DevhqError } from "../ui";

export interface WorkspaceLockOptions {
  /** exclusive (the default) for a change to the workspace; shared for work begun in it. */
  mode?: LockMode;
}

/**
 * Run `fn` holding the lock of the workspace at `dir`, saying it is doing
 * `what` (e.g. "workspace convert"). Refuses at once, with who holds it, when
 * the lock is held in a way `mode` can't share. It is let go however `fn` ends.
 */
export async function withWorkspaceLock<T>(dir: string, what: string, fn: () => Promise<T> | T, o: WorkspaceLockOptions = {}): Promise<T> {
  const shared = o.mode === "shared";
  if (shared) payOwedPrimerWhenFree(dir);
  const got = takeFileLock(workspaceLockFile(dir), { what, mode: o.mode });
  if (!("held" in got)) {
    const by = got.heldBy;
    const named = by ? `: \`${by.what ?? "devhq"}\` (pid ${by.pid})` : "";
    throw new DevhqError(
      by?.shared ? `Work is under way in the workspace at ${dir}${named}.` : `Another change to the workspace at ${dir} is under way${named}.`,
      "WORKSPACE_BUSY",
      {
        why:
          "create, convert, add-repo and cleanup each change a workspace over several steps, so each has it to itself; " +
          "svc start, restart and setup, adopt and devhq start begin work in it, side by side, but never during a change.",
        hint: "Run this again once that one has finished.",
      },
    );
  }
  try {
    if (!shared) payOwedPrimer(dir);
    return await fn();
  } finally {
    if (!shared) payOwedPrimer(dir);
    got.held.release();
    if (shared) payOwedPrimerWhenFree(dir);
  }
}

/**
 * withWorkspaceLock for an existing workspace, handing `fn` the workspace as
 * it stands once the lock is held: whatever held it before may have changed
 * it (converted it) or removed it, which is refused.
 */
export async function withLockedWorkspace<T>(
  ws: Pick<Workspace, "uid" | "dir" | "branch">,
  what: string,
  fn: (ws: Workspace) => Promise<T> | T,
  o: WorkspaceLockOptions = {},
): Promise<T> {
  return withWorkspaceLock(ws.dir, what, () => {
    const now = getWorkspaceByUid(ws.uid);
    if (!now || now.removed_at !== null) {
      throw new DevhqError(`The workspace ${ws.branch} was removed (${ws.dir}).`, "WORKSPACE_NOT_FOUND", {
        hint: "Run 'devhq workspace list' to see the ones there are.",
      });
    }
    return fn(now);
  }, o);
}
