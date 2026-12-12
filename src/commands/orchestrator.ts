/**
 * `devhq orchestrator`: manage per-project orchestrator agents.
 *
 *   devhq orchestrator start <project> [--harness <id>] [--model <id>] [--json]
 *   devhq orchestrator list [--json]
 *   devhq orchestrator stop <project> [--json]
 */
import { parseArgs } from "../core/args";
import { withJsonErrors } from "../core/cli-json";
import {
  listOrchestrators,
  ORCHESTRATOR_DEFAULT_HARNESS,
  startOrchestrator,
  stopOrchestrator,
} from "../core/orchestrator";
import { HARNESSES, type HarnessId } from "../core/harness-id";
import { bold, cyan, DevhqError, dim, info, keyValue, log, success } from "../ui";

const USAGE = `Usage: devhq orchestrator <subcommand> [options]

  Manage per-project orchestrator agents (default harness: ${ORCHESTRATOR_DEFAULT_HARNESS}; configure via orchestrator_harness / orchestrator_model in ~/.devhq/config.yaml).

Subcommands:
  start <project> [--harness <h>] [--model <id>] [--json]  Start (or reuse) a project's live orchestrator
  list [--json]                                            List live per-project orchestrators
  stop <project> [--json]                                  Stop a project's live orchestrator`;

export async function run(args: string[]): Promise<void> {
  const [sub, ...rest] = args;
  if (!sub || sub === "--help" || sub === "-h") {
    log(USAGE);
    return;
  }
  if (sub === "start") {
    await runStart(rest);
    return;
  }
  if (sub === "list" || sub === "ls") {
    await runList(rest);
    return;
  }
  if (sub === "stop") {
    await runStop(rest);
    return;
  }
  throw new DevhqError(`Unknown orchestrator subcommand: ${sub}`, "USAGE", { hint: USAGE });
}

async function runStart(args: string[]): Promise<void> {
  const jsonFlag = args.includes("--json");
  await withJsonErrors(jsonFlag, async () => {
    const { flags, positionals } = parseArgs(
      args,
      {
        harness: { kind: "string" },
        model: { kind: "string" },
        json: { kind: "boolean" },
        help: { kind: "boolean", alias: "h" },
      },
      USAGE,
      1,
    );
    if (flags.help) {
      log(USAGE);
      return;
    }
    const project = positionals[0]?.trim();
    if (!project) {
      throw new DevhqError("Usage: devhq orchestrator start <project> [--harness <h>] [--model <id>] [--json]", "USAGE", {
        field: "project",
      });
    }
    let harness: HarnessId | undefined;
    if (flags.harness !== undefined) {
      const candidate = flags.harness.trim().toLowerCase();
      if (!HARNESSES.includes(candidate as HarnessId)) {
        throw new DevhqError(`Unknown harness "${flags.harness}". Expected one of: ${HARNESSES.join(", ")}.`, "USAGE", {
          field: "harness",
        });
      }
      harness = candidate as HarnessId;
    }
    const res = await startOrchestrator({ project, harness, model: flags.model });
    if (flags.json) {
      log(
        JSON.stringify({
          ok: true,
          created: res.created,
          project: res.project,
          repoPath: res.repoPath,
          terminal: res.terminal,
          name: res.name,
          terminalName: res.terminalName,
          status: res.status,
          attach: res.attach,
        }),
      );
      return;
    }
    if (res.created) {
      success(`Started ${bold(res.name)} in ${cyan(res.terminal)}.`);
    } else {
      info(`${bold(res.name)} is already live in ${cyan(res.terminal)} (reused).`);
    }
    keyValue([
      ["Project", bold(res.project)],
      ["Repo", dim(res.repoPath)],
      ["Terminal", cyan(res.terminal)],
      ["Attach", dim(res.attach.join(" "))],
    ]);
  });
}

async function runList(args: string[]): Promise<void> {
  const jsonFlag = args.includes("--json");
  await withJsonErrors(jsonFlag, async () => {
    const { flags } = parseArgs(
      args,
      {
        json: { kind: "boolean" },
        help: { kind: "boolean", alias: "h" },
      },
      USAGE,
      0,
    );
    if (flags.help) {
      log(USAGE);
      return;
    }
    const items = await listOrchestrators();
    if (flags.json) {
      log(
        JSON.stringify({
          ok: true,
          orchestrators: items.map((o) => ({
            project: o.project,
            repoPath: o.repoPath,
            terminal: o.terminal,
            name: o.name,
            terminalName: o.terminalName,
            status: o.status,
            cwd: o.cwd,
            attach: o.attach,
          })),
        }),
      );
      return;
    }
    if (items.length === 0) {
      info("No live project orchestrators. Start one with `devhq orchestrator start <project>`.");
      return;
    }
    for (const o of items) {
      log(`  ${bold(o.project)}  ${cyan(o.terminal)}  [${o.status}]  ${dim(o.repoPath ?? o.cwd)}`);
    }
  });
}

async function runStop(args: string[]): Promise<void> {
  const jsonFlag = args.includes("--json");
  await withJsonErrors(jsonFlag, async () => {
    const { flags, positionals } = parseArgs(
      args,
      {
        json: { kind: "boolean" },
        help: { kind: "boolean", alias: "h" },
      },
      USAGE,
      1,
    );
    if (flags.help) {
      log(USAGE);
      return;
    }
    const project = positionals[0]?.trim();
    if (!project) {
      throw new DevhqError("Usage: devhq orchestrator stop <project> [--json]", "USAGE", {
        field: "project",
      });
    }
    const res = await stopOrchestrator({ project });
    if (flags.json) {
      log(JSON.stringify({ ok: true, ...res }));
      return;
    }
    if (res.stopped) {
      success(`Stopped ${bold(project)} Orchestrator (${res.killed.join(", ")}).`);
    } else {
      info(`No live orchestrator running for ${bold(project)}.`);
    }
  });
}
