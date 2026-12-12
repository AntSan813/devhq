import { narratorFor, stopServices, type StopResult } from "../core/services";
import { resolveWorkspaceDir, WORKSPACE_FLAGS } from "../core/resolve";
import { parseArgs } from "../core/args";
import { withJsonErrors } from "../core/cli-json";
import { workspaceLabel } from "./service-text";
import { log, success, warn, dim, header, whatsNext, DevhqError } from "../ui";

const USAGE = `Usage: devhq service stop [<service>...] [-w <branch> [--project <name>]] [--json]

  --json  one line: {"ok", "stopped", "failed"}`;

export async function run(args: string[]) {
  const { flags, positionals } = parseArgs(args, { ...WORKSPACE_FLAGS, json: "boolean" }, USAGE);
  const json = flags.json === true;
  let result!: StopResult;
  await withJsonErrors(json, async () => {
    const wsDir = resolveWorkspaceDir(flags);
    if (!json) header(`Stopping services in ${workspaceLabel(wsDir)}`);
    result = await stopServices(wsDir, positionals.length > 0 ? positionals : undefined, { say: narratorFor(json) });
  });

  if (json) {
    console.log(JSON.stringify({ ok: result.failed.length === 0, ...result }));
  } else {
    log();
    if (result.stopped.length > 0) {
      if (result.failed.length === 0) {
        success(`${result.stopped.length} service${result.stopped.length === 1 ? "" : "s"} stopped`);
      } else {
        warn(`${result.stopped.length} stopped ${dim("·")} ${result.failed.length} failed`);
      }
    } else if (result.failed.length === 0) {
      success("All services already stopped");
    }
    for (const f of result.failed) warn(`${f.name}: ${f.reason}`);

    whatsNext(
      "Ports are free. Bring services back up when you want to keep developing, " +
        "or retire the workspace if you're done.",
      [
        ["devhq svc start", "bring services back up"],
        ["devhq workspace cleanup <branch>", "retire this workspace"],
      ],
    );
    log();
  }
  if (result.failed.length > 0) {
    throw new DevhqError(`${result.failed.map((f) => f.name).join(", ")} didn't stop.`, "SERVICE_FAILED");
  }
}
