import { DEFAULT_WAIT_MS, narratorFor, restartServices, type StartResult } from "../core/services";
import { readMeta } from "../core/workspace";
import { resolveWorkspaceDir, WORKSPACE_FLAGS } from "../core/resolve";
import { parseArgs } from "../core/args";
import { withJsonErrors } from "../core/cli-json";
import { failureLines, startFailures, timeoutMs, workspaceLabel } from "./service-text";
import { log, success, warn, dim, header, whatsNext, DevhqError } from "../ui";

const USAGE = `Usage: devhq service restart [<service>...] [--wait] [--timeout <duration>] [--force-low-memory] [-w <branch> [--project <name>]] [--json]

  Stops the services, then starts them as svc start does, with the same
  --wait, --timeout, --force-low-memory and --json.`;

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
    if (!json) header(`Restarting services in ${workspaceLabel(wsDir)}`);
    result = await restartServices(wsDir, positionals.length > 0 ? positionals : undefined, {
      wait: flags.wait === true,
      timeoutMs: timeout,
      forceLowMemory: flags["force-low-memory"] === true,
      say: narratorFor(json),
    });
  });

  const failures = startFailures(result);
  if (json) {
    console.log(JSON.stringify({ ok: failures.length === 0, ...result }));
  } else {
    const parts: string[] = [];
    if (result.started.length > 0) parts.push(`${result.started.length} restarted`);
    if (result.failed.length > 0) parts.push(`${result.failed.length} failed`);
    log();
    if (failures.length === 0) {
      success(parts.join(dim(" · ")));
    } else {
      warn(parts.join(dim(" · ")));
      log();
      for (const f of failures) for (const line of failureLines(f)) log(line);
    }

    const tips: Array<[string, string]> = [
      ["devhq svc ps", "service status"],
      ["devhq svc logs <service> -f", "follow logs"],
    ];
    if (failures.length > 0) tips.unshift([`devhq svc why ${failures[0].name}`, "why it isn't up"]);
    if (readMeta(wsDir)) tips.push(["devhq svc urls", "print the URLs to hit"]);

    whatsNext(
      "Services are back up. Tail logs while you work, and stop them when " +
        "you're done so the next workspace can take the ports.",
      tips,
    );
    log();
  }
  if (failures.length > 0) {
    throw new DevhqError(`${failures.map((f) => f.name).join(", ")} ${failures.length === 1 ? "isn't" : "aren't"} up: devhq svc why <service> says why.`, "SERVICE_FAILED");
  }
}
