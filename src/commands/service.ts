import { DevhqError, log } from "../ui";

const SUB_USAGE = `Usage: devhq service <subcommand> [args]

  start [services...] [--wait]   Start all or specific services (--wait: until healthy)
  stop [services...]             Stop all or specific services
  restart [services...]          Restart services
  ps                             Each service's health (current workspace)
  wait <service>                 Return once it is healthy, or say why it isn't
  why <service>                  Why it isn't running or healthy: the likely cause, the fix
  setup [services...]            Run install (if its inputs changed) and setup again
  logs <service> [--since t] [-f] Its last lines; -f follows on a terminal
  env                            Regenerate service .env files from devhq.yaml
  urls                           Print Caddy URLs for the current workspace
  open [<branch>] <svc>          Open a workspace's addressable service in the browser

  Run from inside a workspace dir, or pass -w <branch> to target one from
  anywhere. Add --project <name> to disambiguate when the same branch
  exists in multiple registered projects. start, stop, restart, ps, wait,
  why, setup and logs take --json.

Aliases: ls = ps   up = start   down = stop`;

const SUBS: Record<string, () => Promise<{ run: (args: string[]) => Promise<void> }>> = {
  start:   () => import("./start"),
  stop:    () => import("./stop"),
  restart: () => import("./restart"),
  ps:      () => import("./ps"),
  wait:    () => import("./wait"),
  why:     () => import("./why"),
  setup:   () => import("./setup"),
  logs:    () => import("./logs"),
  env:     () => import("./env"),
  urls:    () => import("./urls"),
  open:    () => import("./open"),
};

const SUB_ALIASES: Record<string, string> = {
  ls: "ps",
  up: "start",
  down: "stop",
};

export async function run(args: string[]): Promise<void> {
  const sub = args[0];
  if (!sub || sub === "-h" || sub === "--help") {
    log(SUB_USAGE);
    return;
  }
  const resolved = SUB_ALIASES[sub] ?? sub;
  const loader = SUBS[resolved];
  if (!loader) {
    throw new DevhqError(`Unknown subcommand: ${sub}\n\n${SUB_USAGE}`, "USAGE");
  }
  const mod = await loader();
  await mod.run(args.slice(1));
}
