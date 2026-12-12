import { spawn } from "child_process";
import { loadConfig, resetConfigCache } from "../core/config";
import { findWorkspaceByBranch, toFoundWorkspace, type FoundWorkspace } from "../core/registry";
import { lookupProject } from "../core/project-picker";
import { resolveWorkspaceDir, WORKSPACE_FLAGS } from "../core/resolve";
import { parseArgs } from "../core/args";
import { getWorkspaceByDir } from "../core/workspaces";
import { workspaceRoutes, urlFor } from "../core/caddy";
import { cyan, dim, log, success, DevhqError } from "../ui";

const USAGE =
  "Usage: devhq svc open [<branch>] <service> [--project <name>]   (or: -w <branch> <service>)";

export async function run(args: string[]): Promise<void> {
  // The service is always given; the workspace is a branch named before it,
  // or -w <branch>, or else the one the cwd is in.
  const { flags, positionals: positional } = parseArgs(args, WORKSPACE_FLAGS, USAGE);
  const projectName = flags.project;
  if (projectName) lookupProject(projectName); // validate/throw
  const explicitBranch = flags.w;

  const byBranch = (branch: string): FoundWorkspace => {
    const hit = findWorkspaceByBranch(branch, projectName);
    if (!hit) {
      throw new DevhqError(`No workspace registered for branch "${branch}"`, "WORKSPACE_NOT_FOUND");
    }
    return hit;
  };

  let reg: FoundWorkspace;
  let serviceName: string;

  if (explicitBranch) {
    if (positional.length < 1) throw new DevhqError(USAGE, "USAGE");
    reg = byBranch(explicitBranch);
    serviceName = positional[0];
  } else if (positional.length >= 2) {
    reg = byBranch(positional[0]);
    serviceName = positional[1];
  } else if (positional.length === 1) {
    if (projectName) throw new DevhqError(`--project says which project's <branch>; name the branch.\n\n${USAGE}`, "USAGE");
    const wsDir = resolveWorkspaceDir();
    const ws = getWorkspaceByDir(wsDir);
    const hit = ws ? toFoundWorkspace(ws) : null;
    if (!hit) {
      throw new DevhqError(`Not a registered devhq workspace: ${wsDir}`, "NOT_A_WORKSPACE");
    }
    reg = hit;
    serviceName = positional[0];
  } else {
    throw new DevhqError(USAGE, "USAGE");
  }
  const branch = reg.workspace.branch;

  resetConfigCache();
  const { config } = loadConfig(reg.repo);
  const routes = workspaceRoutes({ ...reg.workspace, project: reg.project }, config.services);
  const route = routes.find((r) => r.serviceName === serviceName);
  if (!route) {
    const known = routes.map((r) => r.serviceName).join(", ") || "(none)";
    throw new DevhqError(
      `No addressable route for service "${serviceName}" in ${branch}. Known: ${known}`,
      "ROUTE_NOT_FOUND",
    );
  }

  const url = urlFor(route);
  // Prefer xdg-open on Linux, open on macOS, start on Windows.
  const opener = process.platform === "darwin" ? "open" : process.platform === "win32" ? "start" : "xdg-open";
  spawn(opener, [url], { stdio: "ignore", detached: true }).unref();
  success(`Opened ${cyan(url)}`);
  log(dim(`(via ${opener})`));
}
