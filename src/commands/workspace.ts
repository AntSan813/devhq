import { cliContext, runVerb } from "../cli/verbs";
import { verbNamed } from "../core/verbs";
import { DevhqError, log } from "../ui";

const SUB_USAGE = `Usage: devhq workspace <subcommand> [args]

  create <branch> [--project <name>]   Create a new workspace: a folder holding the
                                       project's worktree at <project>/, .devhq/, NOTES.md, shots/
  sync [--project <name>]              Pull latest base branch into a project's workspaces
  sync-files [<branch>]                Copy the files git ignores that devhq.yaml lists
                                       (project.sync_files) from the main checkout
  status [--project <name>] [--no-fetch]  Cross-workspace health dashboard
  list [--project <name>]              List workspaces (full inventory)
  cd <branch> [--project <name>]       Print workspace path (use with shell function)
  cleanup <branch> [--project <name>]  Stop services and remove workspace; refused, saying
                                       what it would lose, with work at risk unless --force
  cleanup --stale [--project <name>]   Remove workspaces whose branches are merged
  convert <branch> [--back]            Make a lone worktree a folder workspace (or back),
                                       at the same path; needs no live run, services stopped
  add-repo <branch> <project>          Add a worktree of another project's repo to the
                                       workspace, converting it first if it's a lone worktree

  --project <name> scopes the command to a registered project, letting you
  run any subcommand from outside the project's repo dir. create, list,
  status, cleanup, convert and add-repo take --json: exactly one JSON line
  on stdout, the human text on stderr.

Aliases: ls = list   rm = cleanup`;

const SUBS: Record<string, () => Promise<{ run: (args: string[]) => Promise<void> }>> = {
  sync:    () => import("./sync"),
  cd:      () => import("./cd"),
  "sync-files": () => import("./sync-files"),
};

/** The subcommands that are the verb table's (core/workspace-verbs.ts), each a verb named for it. */
const VERB_SUBS = new Set(["create", "list", "status", "cleanup", "convert", "add-repo"]);

const SUB_ALIASES: Record<string, string> = {
  ls: "list",
  rm: "cleanup",
};

export async function run(args: string[]): Promise<void> {
  const sub = args[0];
  if (!sub || sub === "-h" || sub === "--help") {
    log(SUB_USAGE);
    return;
  }
  const resolved = SUB_ALIASES[sub] ?? sub;
  // `workspace ls` and `rm` reach the verbs too; the words themselves are routed to them before this runs (index.ts).
  if (VERB_SUBS.has(resolved)) return runVerb(verbNamed(`workspace.${resolved}`), args.slice(1), cliContext());
  const loader = SUBS[resolved];
  if (!loader) {
    throw new DevhqError(`Unknown subcommand: ${sub}\n\n${SUB_USAGE}`, "USAGE");
  }
  const mod = await loader();
  await mod.run(args.slice(1));
}
