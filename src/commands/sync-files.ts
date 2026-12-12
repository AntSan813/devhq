import { loadProjectConfig } from "../core/config";
import { parseArgs } from "../core/args";
import { findWorkspaceByBranch } from "../core/registry";
import { resolveWorkspaceDir } from "../core/resolve";
import { syncFiles } from "../core/workspace-files";
import { getWorkspaceByDir, workspaceRepos } from "../core/workspaces";
import { DevhqError, bold, dim, info, log, success, warn } from "../ui";

const USAGE = `Usage: devhq workspace sync-files [<branch>] [--project <name>]

Copy the files git ignores that each repo's devhq.yaml lists (project.sync_files)
from its main checkout into the workspace's worktree, never over a file already there,
and never through a folder that is a symlink in either.
Without <branch>, the workspace you are in.`;

export async function run(args: string[]) {
  const { flags, positionals } = parseArgs(args, { project: "string" }, USAGE);
  const branch = positionals[0];
  if (flags.project && !branch) throw new DevhqError(`--project says which project's <branch>.\n\n${USAGE}`, "USAGE");
  const dir = branch ? findWorkspaceByBranch(branch, flags.project)?.workspace.dir : resolveWorkspaceDir();
  const ws = dir ? getWorkspaceByDir(dir) : null;
  if (!ws) {
    throw new DevhqError(
      branch ? `No workspace found for branch "${branch}".` : `${dir} is a main checkout, not a workspace.`,
      "WORKSPACE_NOT_FOUND",
      { hint: "Run 'devhq workspace list' to see available workspaces." },
    );
  }

  for (const repo of workspaceRepos(ws)) {
    const patterns = loadProjectConfig(repo.repo_path)?.project.sync_files ?? [];
    if (patterns.length === 0) {
      info(`${bold(repo.project)} ${dim("lists no sync_files in its devhq.yaml")}`);
      continue;
    }
    const synced = syncFiles(repo.repo_path, repo.worktree_dir, patterns);
    success(
      `${bold(repo.project)}: copied ${synced.copied.length}${synced.kept.length ? dim(`, ${synced.kept.length} already there`) : ""}`,
    );
    for (const f of synced.copied) log(`  ${f}`);
    if (synced.missing.length > 0) warn(`  not in the main checkout: ${synced.missing.join(", ")}`);
    if (synced.refused.length > 0) warn(`  not copied, as a folder on their way is a symlink: ${synced.refused.join(", ")}`);
  }
}
