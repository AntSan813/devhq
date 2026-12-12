import { existsSync } from "fs";
import { join } from "path";
import { ancestors } from "./paths";
import { findWorkspaceByBranch } from "./registry";
import { metaPath } from "./workspace";
import { workspaceHoldingCheckout } from "./workspaces";
import { lookupProject } from "./project-picker";
import { DevhqError } from "../ui";

/**
 * The flags of every command that targets a workspace: `-w <branch>` and
 * `--project <name>` (core/args.ts spec).
 */
export const WORKSPACE_FLAGS = { w: "string", project: "string" } as const;

/**
 * Resolve the workspace directory for a command.
 *
 * Priority:
 * 1. -w <branch> [--project <name>] → look up in global registry
 *    (--project is required when the same branch name exists in several
 *    projects; without it that is a WORKSPACE_AMBIGUOUS error)
 * 2. The nearest of cwd and its parents that is a workspace folder
 *    (.devhq/workspace.json) or a checkout (devhq.yaml): the workspace, or
 *    the main repo. A checkout that is one of a folder workspace's repos
 *    means that workspace, whose folder is the one above it.
 * 3. Error with helpful message
 */
export function resolveWorkspaceDir(target: { w?: string; project?: string } = {}): string {
  const { w: branch, project: projectName } = target;
  if (branch) {
    if (projectName) lookupProject(projectName); // validate/throw
    const found = findWorkspaceByBranch(branch, projectName);

    if (!found) {
      throw new DevhqError(
        `No workspace found for branch "${branch}"${projectName ? ` in project ${projectName}` : ""}.\n` +
          `  Run 'devhq workspace list' to see available workspaces.`,
        "WORKSPACE_NOT_FOUND",
      );
    }
    if (!existsSync(found.workspace.dir)) {
      throw new DevhqError(
        `Workspace directory no longer exists: ${found.workspace.dir}\n` +
        `  It may have been removed. Run 'devhq workspace cleanup ${branch}' to clean up.`,
        "WORKSPACE_NOT_FOUND"
      );
    }
    return found.workspace.dir;
  }
  // --project only says which project's <branch>; on its own it would be ignored.
  if (projectName) {
    throw new DevhqError(
      "--project says which project's -w <branch> to use; give -w <branch> with it.",
      "USAGE",
    );
  }

  // Check cwd and parents for workspace or repo
  for (const dir of ancestors(process.cwd())) {
    if (existsSync(metaPath(dir))) return dir;
    if (existsSync(join(dir, "devhq.yaml"))) return workspaceHoldingCheckout(dir)?.dir ?? dir;
  }

  throw new DevhqError(
    "Not inside a workspace or project.\n" +
    "  Use 'devhq workspace cd <branch>' to navigate to a workspace, or\n" +
    "  Use '-w <branch>' to target a specific workspace.",
    "NO_WORKSPACE_CONTEXT"
  );
}
