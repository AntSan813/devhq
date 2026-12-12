import { mergeServiceEnv } from "../core/workspace";
import { envOverlays, serviceContext, skippedOverlayWarning } from "../core/services";
import { resolveWorkspaceDir, WORKSPACE_FLAGS } from "../core/resolve";
import { parseArgs } from "../core/args";
import { step, success, info, warn, dim, bold, log, whatsNext } from "../ui";

export async function run(args: string[]) {
  const { flags } = parseArgs(args, WORKSPACE_FLAGS, "Usage: devhq service env [-w <branch> [--project <name>]]");
  const wsDir = resolveWorkspaceDir(flags);
  const { checkout, config, vars } = serviceContext(wsDir);

  let count = 0;

  for (const overlay of envOverlays(checkout, config, vars)) {
    if ("skipped" in overlay) {
      warn(skippedOverlayWarning(overlay.service));
      continue;
    }
    const s = step(`Overlaying env for ${bold(overlay.service)}`);
    mergeServiceEnv(overlay.dir, overlay.values);
    s.done(`${Object.keys(overlay.values).length} variables`);
    count++;
  }

  if (count === 0) {
    info("No env defined in devhq.yaml services");
  } else {
    success(`Overlaid ${count} env file(s)`);
  }

  // Show port map
  log();
  info("Port map:");
  for (const [name, port] of Object.entries(vars.ports)) {
    log(`  ${bold(name)} ${dim("→")} ${port}`);
  }

  if (count > 0) {
    whatsNext(
      "Service .env files are regenerated. Restart the affected services so " +
        "they pick up the new values.",
      [
        ["devhq svc restart", "restart all services in this workspace"],
        ["devhq svc restart <service>", "restart just one"],
      ],
    );
    log();
  }
}
