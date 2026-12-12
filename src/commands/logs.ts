import { existsSync } from "fs";
import { loadConfig } from "../core/config";
import { serviceLogPath } from "../core/process";
import { resolveWorkspaceDir, WORKSPACE_FLAGS } from "../core/resolve";
import { parseArgs } from "../core/args";
import { withJsonErrors } from "../core/cli-json";
import { primaryCheckout } from "../core/layout";
import { followLog, plainLine } from "../core/service-logs";
import { readServiceLog, serviceLogs, sinceOf, DEFAULT_LOG_LINES, DEFAULT_SINCE_LINES } from "../core/services";
import { formatWhen } from "../core/when";
import { locateWorkspace } from "../core/workspaces";
import { DevhqError, dim, info, bold } from "../ui";

const USAGE = `Usage: devhq service logs <service> [--since <time>] [-f] [--lines <n>] [-w <branch> [--project <name>]] [--json]

  The service's last lines (${DEFAULT_LOG_LINES}, or ${DEFAULT_SINCE_LINES} with --since).

  --since    only lines written since: 10m, 2h, 14:05 (today), 2026-11-25 14:05
  -f         keep following as it grows, on a terminal only: piped, or in an
             agent's shell, it prints and exits, since a follow there never ends
  --lines    how many of the last lines
  --json     one line: {"ok", "name", "logFile", "since", "lines", "truncated", "omitted", "sinceUnknown"}

  On a terminal the lines keep the service's own colours; piped, they are
  plain text.`;

export async function run(args: string[]) {
  const { flags, positionals } = parseArgs(
    args,
    { ...WORKSPACE_FLAGS, follow: { kind: "boolean", alias: "f" }, since: "string", lines: "string", json: "boolean" },
    USAGE,
    1,
  );
  const json = flags.json === true;
  await withJsonErrors(json, async () => {
    const wsDir = resolveWorkspaceDir(flags);
    const service = positionals[0];
    const lines = flags.lines === undefined ? undefined : linesOf(flags.lines);

    if (!service) {
      if (json) throw new DevhqError(`Name the service whose log to read.\n\n${USAGE}`, "USAGE");
      listLogs(wsDir);
      return;
    }
    if (json && flags.follow) throw new DevhqError(`-f follows on a terminal; --json prints one line.\n\n${USAGE}`, "USAGE");

    if (json) {
      console.log(JSON.stringify(serviceLogs(wsDir, service, { since: flags.since, lines })));
      return;
    }

    const now = Date.now();
    const sinceMs = flags.since === undefined ? null : sinceOf(flags.since, now);
    const { logFile, read } = readServiceLog(wsDir, service, { sinceMs, lines });
    // Colour, and following, only for a terminal: piped, this is text for a program or an agent.
    const terminal = process.stdout.isTTY === true;
    const note = (line: string) => console.error(terminal ? dim(line) : line);

    if (read.sinceUnknown) note(`${service}'s log has no line times (it was started before devhq kept them), so this is its end, not since ${flags.since}.`);
    else if (read.omitted) note(`${read.omitted} earlier line${read.omitted === 1 ? "" : "s"} since ${formatWhen(sinceMs!, now)} not shown: --lines shows more.`);
    for (const line of read.lines) console.log(terminal ? line : plainLine(line));

    if (!flags.follow) return;
    if (!terminal) {
      note(
        `Not following: stdout isn't a terminal, and a follow there never ends. ` +
          `devhq svc wait ${service} waits for it to be healthy; --since reads what came after a moment.`,
      );
      return;
    }
    const stop = new AbortController();
    process.once("SIGINT", () => stop.abort());
    await followLog(logFile, read, {
      write: (chunk) => process.stdout.write(chunk),
      onRestart: () => process.stdout.write(`\n${dim(`── ${service} restarted: its log begins again ──`)}\n`),
      signal: stop.signal,
    });
  });
}

function linesOf(value: string): number {
  const n = /^\d+$/.test(value) ? Number(value) : NaN;
  if (!(n >= 1)) throw new DevhqError(`--lines takes a whole number of lines, not "${value}".\n\n${USAGE}`, "USAGE");
  return n;
}

/** Each service and where its log is, for `svc logs` with no service named. */
function listLogs(wsDir: string): void {
  const { config } = loadConfig(primaryCheckout(locateWorkspace(wsDir)));
  info("Available logs:");
  for (const name of Object.keys(config.services)) {
    const logFile = serviceLogPath(wsDir, name);
    console.log(`  ${bold(name)} ${existsSync(logFile) ? dim(logFile) : dim("(no logs yet)")}`);
  }
  console.log();
  console.log(dim(USAGE.split("\n")[0]));
}
