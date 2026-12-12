import { DEFAULT_WAIT_MS, narratorFor, startServices, type StartResult } from "../core/services";
import { loadConfig } from "../core/config";
import { resolveWorkspaceDir, WORKSPACE_FLAGS } from "../core/resolve";
import { parseArgs } from "../core/args";
import { withJsonErrors } from "../core/cli-json";
import { primaryCheckout } from "../core/layout";
import { getWorkspaceByDir, locateWorkspace } from "../core/workspaces";
import { caddyStatus, workspaceRoutes, urlFor } from "../core/caddy";
import { failureLines, startFailures, timeoutMs, workspaceLabel } from "./service-text";
import { log, success, warn, dim, bold, cyan, header, whatsNext, DevhqError } from "../ui";

const USAGE = `Usage: devhq service start [<service>...] [--wait] [--timeout <duration>] [--force-low-memory] [-w <branch> [--project <name>]] [--json]

  Starts the services in dependency order: each one's install first when
  its inputs changed, and its setup on its first start. A service whose
  dependency declares a health check waits for it to be healthy first.
  On services already running, it is the setup pass.

  --wait              return once every service asked for is healthy, or
                      fail naming the one that isn't, why, and its log's last lines
  --timeout           how long a wait for health may take (default 120s; 90s, 2m)
  --force-low-memory  start even when free memory is below min_free_memory_mb
                      (~/.devhq/config.yaml, default 1024), which refuses otherwise
  --json              one line: {"ok", "started", "alreadyRunning", "failed",
                      "waited", "steps", "restartNeeded", "memory"}

  Exits non-zero when a service failed to start, or with --wait didn't
  become healthy.`;

export async function run(args: string[]) {
  const { flags, positionals } = parseArgs(
    args,
    { ...WORKSPACE_FLAGS, wait: "boolean", timeout: "string", "force-low-memory": "boolean", json: "boolean" },
    USAGE,
  );
  const json = flags.json === true;
  let wsDir = "";
  let result!: StartResult;
  await withJsonErrors(json, async () => {
    wsDir = resolveWorkspaceDir(flags);
    const timeout = timeoutMs(flags.timeout, DEFAULT_WAIT_MS, USAGE);
    if (!json) header(`Starting services in ${workspaceLabel(wsDir)}`);
    result = await startServices(wsDir, positionals.length > 0 ? positionals : undefined, {
      wait: flags.wait === true,
      timeoutMs: timeout,
      forceLowMemory: flags["force-low-memory"] === true,
      say: narratorFor(json),
    });
  });

  const failures = startFailures(result);
  if (json) console.log(JSON.stringify({ ok: failures.length === 0, ...result }));
  else printStarted(wsDir, result, failures);
  if (failures.length > 0) {
    throw new DevhqError(`${failures.map((f) => f.name).join(", ")} ${failures.length === 1 ? "isn't" : "aren't"} up: devhq svc why <service> says why.`, "SERVICE_FAILED");
  }
}

function printStarted(wsDir: string, result: StartResult, failures: ReturnType<typeof startFailures>): void {
  const { config } = loadConfig(primaryCheckout(locateWorkspace(wsDir)));
  const parts: string[] = [];
  if (result.started.length > 0) parts.push(`${result.started.length} started`);
  if (result.alreadyRunning.length > 0) parts.push(`${result.alreadyRunning.length} already running`);
  if (result.failed.length > 0) parts.push(`${result.failed.length} failed`);
  const healthy = result.waited.filter((w) => w.ok && !w.note).length;
  if (healthy > 0) parts.push(`${healthy} healthy`);

  log();
  if (failures.length === 0) {
    success(parts.join(dim(" · ")));
  } else {
    warn(parts.join(dim(" · ")));
    log();
    for (const f of failures) for (const line of failureLines(f)) log(line);
  }

  // Print Caddy URLs for services that are actually live (started or
  // already-running). Services that failed are excluded so the user isn't
  // handed a URL that 502s. We only need this once a service is up — printing
  // it at workspace-create time would be misleading.
  const ws = getWorkspaceByDir(wsDir);
  if (ws) {
    const down = new Set(failures.map((f) => f.name));
    const liveNames = new Set(
      [...result.started, ...result.alreadyRunning].map((s) => s.name).filter((name) => !down.has(name)),
    );
    const routes = workspaceRoutes(ws, config.services).filter(
      (r) => liveNames.has(r.serviceName),
    );
    if (routes.length > 0) {
      log();
      log(bold("URLs:"));
      for (const r of routes) {
        log(`  ${cyan(urlFor(r))}  ${dim(`→ 127.0.0.1:${r.port}`)}`);
      }
      const status = caddyStatus();
      if (!status.running) {
        log();
        warn(
          "Caddy is not running — URLs won't resolve until you start it: " +
            bold("devhq daemon start"),
        );
      }
    }
  }

  const tips: Array<[string, string]> = [
    ["devhq svc ps", "service status"],
    ["devhq svc logs <service> -f", "follow logs"],
  ];
  if (failures.length > 0) tips.unshift([`devhq svc why ${failures[0].name}`, "why it isn't up"]);
  tips.push(["devhq svc stop", "release the ports"]);

  whatsNext(
    "Services are up on their assigned ports. Tail logs while you work, hit " +
      "the URLs to test, and stop them when you're done so the next workspace " +
      "can take the ports.",
    tips,
  );
  log();
}
