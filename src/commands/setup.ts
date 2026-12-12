import { DEFAULT_WAIT_MS, narratorFor, setupServices, type SetupResult } from "../core/services";
import { resolveWorkspaceDir, WORKSPACE_FLAGS } from "../core/resolve";
import { parseArgs } from "../core/args";
import { withJsonErrors } from "../core/cli-json";
import { failureLines, timeoutMs, workspaceLabel } from "./service-text";
import { header, info, log, success, warn, DevhqError } from "../ui";

const USAGE = `Usage: devhq service setup [<service>...] [--reinstall] [--timeout <duration>] [-w <branch> [--project <name>]] [--json]

  The setup pass: for each service (every one that declares install: or
  setup: in devhq.yaml, by default), its install when the files it reads
  changed since the last one that succeeded here, then, if it is running,
  its setup again (migrations, a seed), once it is healthy; after a failed
  install, setup isn't run and stays pending. svc start runs
  install the same way, and setup on a service's first start. Each run is
  recorded in .devhq/setup.json and its output in .devhq/logs/<service>.setup.log.

  --reinstall  run install even if its inputs haven't changed
  --timeout    how long to wait for a service to be healthy before its setup (default 120s)
  --json       one line: {"ok", "steps", "skipped", "restartNeeded"}`;

export async function run(args: string[]) {
  const { flags, positionals } = parseArgs(
    args,
    { ...WORKSPACE_FLAGS, reinstall: "boolean", timeout: "string", json: "boolean" },
    USAGE,
  );
  const json = flags.json === true;
  let result!: SetupResult;
  await withJsonErrors(json, async () => {
    const wsDir = resolveWorkspaceDir(flags);
    const timeout = timeoutMs(flags.timeout, DEFAULT_WAIT_MS, USAGE);
    if (!json) header(`Setting up services in ${workspaceLabel(wsDir)}`);
    result = await setupServices(wsDir, positionals.length > 0 ? positionals : undefined, {
      reinstall: flags.reinstall === true,
      timeoutMs: timeout,
      say: narratorFor(json),
    });
  });

  const failed = result.steps.filter((s) => !s.ok);
  if (json) {
    console.log(JSON.stringify({ ok: failed.length === 0, ...result }));
  } else {
    log();
    for (const s of result.skipped) info(`${s.name}: ${s.reason}`);
    if (failed.length === 0) {
      success(result.steps.length === 0 ? "Nothing to set up" : `${result.steps.length} step${result.steps.length === 1 ? "" : "s"} ran`);
    } else {
      warn(`${failed.length} of ${result.steps.length} failed`);
      for (const s of failed) {
        for (const line of failureLines({ name: s.name, reason: `${s.step} ${s.reason ?? (s.code === null ? "killed" : `exited ${s.code}`)}`, logTail: s.logTail })) log(line);
      }
    }
  }
  if (failed.length > 0) throw new DevhqError(`${failed.map((s) => `${s.name}'s ${s.step}`).join(", ")} failed.`, "SETUP_FAILED");
}
