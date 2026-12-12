import { getStatus, printStatus } from "../core/services";
import { loadConfig } from "../core/config";
import { readMeta } from "../core/workspace";
import { resolveWorkspaceDir, WORKSPACE_FLAGS } from "../core/resolve";
import { parseArgs } from "../core/args";
import { withJsonErrors } from "../core/cli-json";
import { primaryCheckout } from "../core/layout";
import { locateWorkspace } from "../core/workspaces";
import { printMergedNudge } from "../core/stale";
import { bold, dim, header } from "../ui";

const USAGE = `Usage: devhq service ps [-w <branch> [--project <name>]] [--json]

  Each service's health: healthy (its check passes), starting (failing
  within its start period), unhealthy, unknown (running, with no health
  check to say it serves), stopped, or exited (it ended by itself, with
  its exit code). A service declares its check under health: in
  devhq.yaml.

  --json prints one line: {"ok": true, "workspace", "services": [...]}`;

export async function run(args: string[]) {
  const { flags } = parseArgs(args, { ...WORKSPACE_FLAGS, json: "boolean" }, USAGE, 0);
  const json = flags.json === true;
  await withJsonErrors(json, async () => {
    const wsDir = resolveWorkspaceDir(flags);
    const statuses = await getStatus(wsDir);
    if (json) {
      console.log(JSON.stringify({ ok: true, workspace: wsDir, services: statuses }));
      return;
    }
    const { config } = loadConfig(primaryCheckout(locateWorkspace(wsDir)));
    const meta = readMeta(wsDir);
    header(meta ? `${bold(config.project.name)} ${dim(`[${meta.branch}]`)}` : `${bold(config.project.name)} ${dim("[main]")}`);
    printStatus(statuses);
    await printMergedNudge();
  });
}
