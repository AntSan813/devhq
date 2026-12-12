import { existsSync } from "fs";
import { loadConfig, resetConfigCache } from "../core/config";
import { workspaceDir, listWorkspaces } from "../core/workspace";
import { findWorkspaceByBranch, loadRegistry } from "../core/registry";
import { lookupProject } from "../core/project-picker";
import { parseArgs } from "../core/args";
import { skippedAsMerged, syncOne } from "../core/sync-one";
import { primaryCheckout } from "../core/layout";
import { getWorkspaceByDir, locateWorkspace } from "../core/workspaces";
import { DevhqError, info, bold, dim, green, yellow, red, icons } from "../ui";

const USAGE = "Usage: devhq workspace cd <branch> [--project <name>] [--no-sync]";

export async function run(args: string[]) {
  const { flags, positionals } = parseArgs(args, { project: "string", "no-sync": "boolean" }, USAGE);
  const projectName = flags.project;
  if (projectName) lookupProject(projectName); // validate/throw
  const noSync = flags["no-sync"] === true;
  const branch = positionals[0];

  if (!branch) {
    // List workspaces from registry (works from anywhere)
    const registry = loadRegistry();
    const allWorkspaces: { project: string; branch: string; dir: string }[] = [];

    const projectEntries = projectName
      ? Object.entries(registry.projects).filter(([name]) => name === projectName)
      : Object.entries(registry.projects);

    for (const [pName, project] of projectEntries) {
      for (const ws of Object.values(project.workspaces)) {
        allWorkspaces.push({ project: pName, branch: ws.branch, dir: ws.dir });
      }
    }

    try {
      const { config } = loadConfig();
      if (!projectName || config.project.name === projectName) {
        const workspaces = listWorkspaces(config);
        for (const ws of workspaces) {
          if (!allWorkspaces.find((w) => w.dir === ws.dir)) {
            allWorkspaces.push({
              project: ws.meta.project,
              branch: ws.meta.branch,
              dir: ws.dir,
            });
          }
        }
      }
    } catch {
      // Not in a project — registry entries are sufficient
    }

    if (allWorkspaces.length === 0) {
      throw new DevhqError(
        "No workspaces found.",
        "NO_WORKSPACES",
        {
          hint:
            "Create one with 'devhq workspace create <branch>', or run 'devhq projects list' to see registered projects.",
        },
      );
    }

    info("Available workspaces:");
    for (const ws of allWorkspaces) {
      console.log(`  ${bold(ws.branch)} ${dim(`(${ws.project})`)} ${dim(ws.dir)}`);
    }
    console.log();
    console.log(dim(USAGE));
    return;
  }

  // Resolve workspace. Order: --project-scoped → global by branch → cwd config.
  let wsDir: string | null = null;
  let repoRoot: string | null = null;

  const found = findWorkspaceByBranch(branch, projectName);
  if (found && existsSync(found.workspace.dir)) {
    wsDir = found.workspace.dir;
    repoRoot = found.repo;
  }

  if (!wsDir || !repoRoot) {
    try {
      const { config, projectRoot } = loadConfig();
      if (!projectName || config.project.name === projectName) {
        const candidate = workspaceDir(config, branch);
        if (existsSync(candidate)) {
          wsDir = candidate;
          repoRoot = projectRoot;
        }
      }
    } catch {
      // Not in a project
    }
  }

  if (!wsDir || !repoRoot) {
    throw new DevhqError(
      `Workspace not found: ${branch}${projectName ? ` in project ${projectName}` : ""}.`,
      "WORKSPACE_NOT_FOUND",
      {
        hint:
          "Run 'devhq workspace list' to see available branches, or 'devhq workspace create " +
          `${branch}' to create one.`,
      },
    );
  }

  // Auto-sync before cd (default on). All output goes to stderr so the shell
  // function only captures the workspace path on stdout.
  if (!noSync) {
    await autoSyncToStderr(wsDir, repoRoot);
  }

  process.stdout.write(wsDir);
}

async function autoSyncToStderr(wsDir: string, repoRoot: string): Promise<void> {
  let baseBranch: string;
  try {
    resetConfigCache();
    const { config } = loadConfig(repoRoot);
    baseBranch = config.project.base_branch;
  } catch {
    return; // No config — silently skip auto-sync
  }

  const ws = getWorkspaceByDir(wsDir);
  const result = (ws && (await skippedAsMerged(ws))) ?? (await syncOne(primaryCheckout(ws ?? locateWorkspace(wsDir)), baseBranch, { onDirty: "skip" }));

  const stderr = (msg: string) => process.stderr.write(msg + "\n");

  switch (result.status) {
    case "up-to-date":
      // Quiet on the happy path — most cd's will land here.
      break;
    case "synced":
      stderr(`${icons.check} ${dim("synced with")} ${bold(`origin/${baseBranch}`)}`);
      break;
    case "skipped":
      stderr(`${icons.dot} ${dim(`sync skipped (${result.reason})`)}`);
      break;
    case "conflict":
      stderr(`${icons.warn} ${yellow(`merge conflicts against origin/${baseBranch} — resolve manually`)}`);
      stderr(dim(`  git merge origin/${baseBranch}`));
      break;
    case "failed":
      stderr(`${icons.cross} ${red(`sync failed: ${result.reason ?? "unknown"}`)}`);
      break;
  }
}
