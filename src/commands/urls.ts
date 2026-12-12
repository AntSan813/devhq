import { loadConfig, resetConfigCache } from "../core/config";
import { getRepoRoot } from "../core/registry";
import { resolveWorkspaceDir, WORKSPACE_FLAGS } from "../core/resolve";
import { parseArgs } from "../core/args";
import { getWorkspaceByDir } from "../core/workspaces";
import { workspaceRoutes, urlFor } from "../core/caddy";
import { bold, cyan, dim, info, log, DevhqError } from "../ui";

export async function run(args: string[]): Promise<void> {
  const { flags } = parseArgs(args, WORKSPACE_FLAGS, "Usage: devhq service urls [-w <branch> [--project <name>]]");
  // -w, else the workspace the cwd is in.
  const wsDir = resolveWorkspaceDir(flags);
  const ws = getWorkspaceByDir(wsDir);
  const repo = getRepoRoot(wsDir);
  if (!ws || !repo) {
    throw new DevhqError(
      `Not a registered devhq workspace: ${wsDir}`,
      "NOT_A_WORKSPACE",
    );
  }
  const branch = ws.branch;

  resetConfigCache();
  const { config } = loadConfig(repo);
  const routes = workspaceRoutes(ws, config.services);

  if (routes.length === 0) {
    info(`No addressable services in workspace ${bold(branch)}.`);
    log(dim("  Mark a service as addressable: true in devhq.yaml and re-run devhq workspace create."));
    return;
  }

  log(`${bold(branch)} ${dim("→")} ${cyan(ws.slug ?? "(no slug)")}`);
  log();
  for (const r of routes) {
    log(`  ${bold(r.serviceName)}  ${cyan(urlFor(r))}  ${dim(`→ 127.0.0.1:${r.port}`)}`);
  }
  log();
  log(dim("Tip: devhq svc open " + branch + " <service> to launch in browser."));
}
