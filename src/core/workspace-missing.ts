/**
 * A workspace whose folder is gone (deleted by hand, a disk that changed)
 * becomes a Tidy line offering to record it removed, and nothing is removed
 * for him (design §12.5). `missingFolderLines` is pure, so `needs` can make
 * the lines from facts; `folderFacts` is the edge that looks at the folders.
 */
import { existsSync } from "fs";
import type { Workspace } from "./workspaces";

/** A workspace, and whether its folder was there when looked at. */
export interface WorkspaceFolderFact {
  uid: string;
  dir: string;
  /** null = home. */
  machine: string | null;
  project: string;
  branch: string;
  /** Whether the folder is there; null when it can't be looked at from here (another machine's). */
  present: boolean | null;
}

/** A Tidy line for a workspace whose folder is gone. */
export interface MissingFolderLine {
  kind: "missing-folder";
  uid: string;
  project: string;
  branch: string;
  dir: string;
  /**
   * The one move: record it removed (a tombstone, so its runs still resolve).
   * It touches nothing on disk but `git worktree prune` in its repos.
   */
  command: string;
}

/** The Tidy lines for `workspaces` whose folders are gone. One on another machine is unknown, not missing. */
export function missingFolderLines(workspaces: readonly WorkspaceFolderFact[]): MissingFolderLine[] {
  return workspaces
    .filter((w) => w.present === false)
    .map((w) => ({
      kind: "missing-folder",
      uid: w.uid,
      project: w.project,
      branch: w.branch,
      dir: w.dir,
      command: `devhq workspace cleanup ${w.branch} --project ${w.project}`,
    }));
}

/** Whether `ws`'s folder is there: on this machine, by looking; another machine's can't be looked at from here (null). */
export const folderPresent = (ws: Pick<Workspace, "dir" | "machine">): boolean | null => (ws.machine === null ? existsSync(ws.dir) : null);

/** Look at each live workspace's folder (folderPresent). */
export function folderFacts(workspaces: readonly Workspace[]): WorkspaceFolderFact[] {
  return workspaces
    .filter((w) => w.removed_at === null)
    .map(({ uid, dir, machine, project, branch }) => ({ uid, dir, machine, project, branch, present: folderPresent({ dir, machine }) }));
}
