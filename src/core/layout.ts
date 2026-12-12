import { randomBytes } from "crypto";
import { basename, dirname, join } from "path";
import { DevhqError } from "../ui";

/**
 * Where a workspace's files live. Code asks this module for a workspace's
 * paths instead of joining them itself, so a new layout changes this file and
 * not its callers.
 *
 * Layouts:
 *   - worktree: the workspace folder is the repo's git worktree. Every v1
 *     workspace, and every one made before the folder layout, stays one.
 *   - folder:   the workspace folder holds one worktree per repo, each at
 *     `<root>/<project>/`, beside devhq's `.devhq/`, the agent primer
 *     (`AGENTS.md`), `NOTES.md` and `shots/`. Every workspace devhq creates
 *     now (NEW_WORKSPACE_LAYOUT).
 *
 * Two facts hold in every layout. The workspace folder (`root`) never moves:
 * it is what the user cds into, the agent's working folder, and what Claude's
 * transcript folder and the Caddy name key off, so `workspace convert` keeps
 * it. And devhq's own files for the workspace live in `<root>/.devhq`.
 */

export type Layout = "worktree" | "folder";

/**
 * The layout of a workspace nothing says otherwise about: the column default,
 * which every v1 row has, and a folder with no row (a project's main checkout).
 */
export const DEFAULT_LAYOUT: Layout = "worktree";

/**
 * The layout `workspace create` gives every new workspace (design §12.7). The
 * one place that decides it: existing workspaces keep theirs, and
 * `workspace convert` changes one when asked.
 */
export const NEW_WORKSPACE_LAYOUT: Layout = "folder";

/** Enough of a workspace to place its files. */
export interface WorkspaceLocation {
  dir: string;
  layout: Layout;
  /**
   * The projects whose repos the workspace holds, its own first, as
   * workspace_repos records them. The folder layout places a worktree for
   * each; the worktree layout's one repo is the folder itself, so it needs
   * none (and a folder with no row has none).
   */
  projects?: readonly string[];
}

export interface WorkspacePaths {
  /** The workspace folder. */
  root: string;
  /** Each repo checkout in the workspace; the workspace's own project first. */
  repos: string[];
  /** devhq's files for the workspace: metadata, pids, logs, agent settings. */
  state: string;
}

/** Name of the state folder, and so the `.gitignore` entry that hides it. */
export const STATE_DIR_NAME = ".devhq";

/** A folder workspace's notes file, the agent's own: decisions, things noticed. */
export const NOTES_FILE = "NOTES.md";

/** A folder workspace's screenshots folder, which devhq shows him. */
export const SHOTS_DIR = "shots";

/**
 * A folder workspace's agent primer (task E writes it), and the pointer to
 * it Claude reads. Written through workspace-root-files.writeRootFile, so
 * convert --back and cleanup can tell devhq's from one he wrote.
 */
export const PRIMER_FILES = ["AGENTS.md", "CLAUDE.md"] as const;

/** What a new folder workspace's NOTES.md says until the agent writes in it. */
export const NOTES_TEMPLATE = "# Notes\n\nDecisions, things noticed and not filed, what is in the way.\n";

/** Names a folder workspace keeps for itself at its root, so no repo can take one. */
const ROOT_NAMES: ReadonlySet<string> = new Set([STATE_DIR_NAME, NOTES_FILE, SHOTS_DIR, ...PRIMER_FILES]);

/**
 * A new name beside the workspace folder `dir`, for a change to put
 * something aside while it works (`why`: "convert", "cleanup"). Hidden, and
 * no workspace or branch name can be it.
 */
export function asideOf(dir: string, why: string): string {
  return join(dirname(dir), `.${basename(dir)}.devhq-${why}-${randomBytes(4).toString("hex")}`);
}

/**
 * The state folder of the workspace whose folder is `root`. The same in every
 * layout, so code that only has the folder (not the row) can use it.
 */
export function stateDir(root: string): string {
  return join(root, STATE_DIR_NAME);
}

/**
 * Where a folder workspace at `root` keeps `project`'s worktree. A project's
 * name is one folder name, and none of the root's own.
 */
export function repoDirIn(root: string, project: string): string {
  if (!project || project === "." || project === ".." || /[\\/]/.test(project) || ROOT_NAMES.has(project)) {
    throw new DevhqError(
      `A folder workspace can't hold a repo named "${project}".`,
      "PROJECT_NAME_UNUSABLE",
      {
        why:
          "A folder workspace keeps each repo's worktree in a folder named after its project, " +
          `beside its own ${[...ROOT_NAMES].join(", ")}.`,
        hint: "Rename the project in its devhq.yaml (project.name).",
      },
    );
  }
  return join(root, project);
}

export function pathsOf(ws: WorkspaceLocation): WorkspacePaths {
  switch (ws.layout) {
    case "worktree":
      return { root: ws.dir, repos: [ws.dir], state: stateDir(ws.dir) };
    case "folder": {
      const projects = ws.projects ?? [];
      // A folder workspace's row always has its own project's repo row, so
      // a location without one was built without asking the ledger.
      if (projects.length === 0) throw new Error(`Folder workspace ${ws.dir} came without its repos (projects)`);
      return { root: ws.dir, repos: projects.map((p) => repoDirIn(ws.dir, p)), state: stateDir(ws.dir) };
    }
    default:
      throw new Error(`Workspace ${ws.dir} has no known layout (got ${JSON.stringify(ws.layout)})`);
  }
}

/**
 * The checkout of the workspace's own project: where its devhq.yaml applies,
 * its services run, and git commands about "the workspace" run.
 */
export function primaryCheckout(ws: WorkspaceLocation): string {
  return pathsOf(ws).repos[0];
}

/**
 * The checkouts that hold the state folder, so must hide it in their
 * `.gitignore`: a lone worktree's (the state is inside it), and none of a
 * folder workspace's (the state is beside them).
 */
export function checkoutsHoldingState(paths: WorkspacePaths): string[] {
  return paths.repos.filter((repo) => paths.state.startsWith(repo + "/"));
}
