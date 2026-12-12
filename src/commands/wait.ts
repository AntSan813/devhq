import { DEFAULT_WAIT_MS, waitForService, type WaitResult } from "../core/services";
import { resolveWorkspaceDir, WORKSPACE_FLAGS } from "../core/resolve";
import { parseArgs } from "../core/args";
import { withJsonErrors } from "../core/cli-json";
import { formatSeconds } from "../core/when";
import { failureLines, timeoutMs, waitFailure } from "./service-text";
import { bold, info, log, success, DevhqError } from "../ui";

const USAGE = `Usage: devhq service wait <service> [--timeout <duration>] [-w <branch> [--project <name>]] [--json]

  Returns once the service is healthy, probing its health check every
  interval, or fails at once if it isn't running or stops, or when the
  timeout passes (default 120s), naming its state, its check's answer and
  its log's last lines. A service with no health check returns at once,
  saying there is nothing to wait on. So an agent never sleeps to wait.

  --json  one line: {"ok", "name", "state", "detail", "waitedMs", "note"?, "logTail"?}`;

export async function run(args: string[]) {
  const { flags, positionals } = parseArgs(args, { ...WORKSPACE_FLAGS, timeout: "string", json: "boolean" }, USAGE, 1);
  const json = flags.json === true;
  const name = positionals[0];
  let w!: WaitResult;
  await withJsonErrors(json, async () => {
    if (!name) throw new DevhqError(`Name the service to wait for.\n\n${USAGE}`, "USAGE");
    w = await waitForService(resolveWorkspaceDir(flags), name, timeoutMs(flags.timeout, DEFAULT_WAIT_MS, USAGE));
  });
  if (json) console.log(JSON.stringify(w));
  else if (!w.ok) for (const line of failureLines(waitFailure(w))) log(line);
  else if (w.note) info(`${bold(name)}: ${w.note}`);
  else success(`${bold(name)} is healthy (${w.detail}, after ${formatSeconds(w.waitedMs)})`);
  if (!w.ok) throw new DevhqError(`${name} isn't healthy.`, "SERVICE_UNHEALTHY");
}
