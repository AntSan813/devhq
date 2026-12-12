import { existsSync } from "fs";
import { isatty } from "tty";
import { error, log, bold, dim, DevhqError, renderDevhqError } from "./ui";
import { withJsonErrors } from "./core/cli-json";
import { dbPath, getDb, LEDGER_BEHIND } from "./core/db";
import { printMergedNudge } from "./core/stale";
import { logError, logInfo, toErrorPayload } from "./core/logger";
import { verbCommand } from "./cli/verbs";
import { setGitAtTerminal } from "./core/git";

// ── Command registry (lazy-loaded) ──────────────────────────────────────────
//
// v2's verbs come first, from the verb table (src/core/verbs.ts, projected by
// src/cli/verbs.ts): bare `devhq`, start, stop, resume, open, peek, adopt,
// seen, fleet, view, undo, `ticket new|edit|status|rank|archive`,
// `ticket dep add|rm`, `ticket ready`, `ticket file` and `ticket note`,
// `project link-memory`, and `projects edit|rename`. What follows is v1's commands, until a slice moves
// them into the table; a v1 command keeps every word of its group the table
// doesn't name (`ticket list`).
//
// Top-level commands are gated by domain: `workspace` for worktree/branch
// operations, `service` for process operations, `ticket` for kanban,
// `projects` for the registry. There are no top-level shortcuts for those
// verbs — you say `devhq workspace cd`, never `devhq cd`. The short alias
// `svc` keeps the daily service loop terse; the older `ws` alias has been
// retired in favor of always saying `workspace` (one canonical form, no
// search-the-docs friction).

const COMMANDS: Record<string, () => Promise<{ run: (args: string[]) => Promise<void> }>> = {
  init:      () => import("./commands/init"),
  workspace: () => import("./commands/workspace"),
  service:   () => import("./commands/service"),
  ticket:    () => import("./commands/ticket"),
  projects:  () => import("./commands/projects"),
  template:  () => import("./commands/template"),
  claude:    () => import("./commands/claude"),
  agent:     () => import("./commands/agent"),
  pr:        () => import("./commands/pr"),
  daemon:    () => import("./commands/daemon"),
  ui:        () => import("./commands/ui"),
  serve:     () => import("./commands/serve"),
  pair:      () => import("./commands/pair"),
  upgrade:   () => import("./commands/upgrade"),
  db:        () => import("./commands/db"),
  doctor:    () => import("./commands/doctor"),
  skills:    () => import("./commands/skills"),
  watch:     () => import("./commands/watch"),
  mcp:       () => import("./commands/mcp"),
  chrome:    () => import("./commands/chrome"),
  orchestrator: () => import("./commands/orchestrator"),
  completion: () => import("./commands/completion"),
};

const ALIASES: Record<string, string> = {
  svc: "service",
};

/**
 * Commands that run on a database with migrations pending. `db` and doctor
 * read the file without getDb's connection (they're how he upgrades it);
 * completion prints shell code at every shell start, where a refusal's text
 * would be run as code; and mcp's stdout carries only the protocol, so it
 * starts anyway and each tool that reads the ledger says it is behind.
 */
const RUN_WITH_PENDING_MIGRATIONS = new Set(["db", "doctor", "completion", "mcp"]);

// ── Help ─────────────────────────────────────────────────────────────────────

function printHelp() {
  log(`
${bold("devhq")} — personal development headquarters

${bold("Usage:")} devhq <command> [args]

${bold("Agents:")}
  ${bold("devhq")} [--range <r>]     What is waiting on you, what every agent is doing, and the logbook
  ${bold("start")} <ticket> [--harness h] [--trust ask|auto] [--no-kickoff] [--take]
                           Start an agent on a ticket in its workspace (made if it has none)
  ${bold("start --next")} [--project p]  Start the first ticket in the ready queue (devhq ticket ready)
  ${bold("stop")} <target>           Stop an agent: kill its terminal and its whole process tree
  ${bold("resume")} <ticket> [--take]  Carry on its last conversation, as a new run in its workspace
  ${bold("run forget")} <run> --yes  End a run Herdr can never answer about as lost; it stops nothing
  ${bold("open")} <target>           Where an agent's chat is: its Remote Control link, or its place in Herdr
  ${bold("review open")} <ticket> <pr>  Take a pull request's reviews off the list: its agent's chat, else the pull request
  ${bold("peek")} <target> [--lines n]  Read an agent's screen, without touching it
  ${bold("fleet")}                 What is running where, and whether there is room for more
  ${bold("adopt")} <terminal> <ticket>  Make a session you started by hand a run on a ticket (--title, --project: a new one)
  ${bold("seen")} <ticket> [--run id]  Mark a ticket's finished run seen (its latest, or the one named)
  ${bold("orchestrator")} start|list|stop [<project>]  Manage per-project orchestrator agents
  ${bold("mcp")} <workspace folder>  The agent tools' MCP server over stdio (a harness starts it)
  ${dim("<target> is a ticket (devhq-42), a run (12) or a terminal (t3, dev-server/t3). Each takes --json.")}

${bold("Setup:")}
  ${bold("init")}                  Initialize devhq.yaml and CLAUDE.md in current repo
  ${bold("upgrade")}               Pull the latest devhq from origin and reinstall deps
  ${bold("doctor")} [--json]       Check this machine's devhq setup; prints fixes, changes nothing

${bold("Database:")}
  ${bold("db backup")}             Back up ~/.devhq/devhq.db now (no migration) and print the path
  ${bold("db rehearse")} [<file>]  Apply pending migrations to a copy and check nothing was lost
  ${bold("db migrate")}            Back up ~/.devhq/devhq.db, then apply pending migrations (no other command does)
  ${bold("db import-chrome-threads")} [--from <path>]  Copy chrome-threads.db's threads into devhq.db's tasks

${bold("Settings:")}
  ${bold("config show")}           ~/.devhq/config.yaml's settings, as they are in effect
  ${bold("config set")} --<setting> <value>  Change some, each checked first (require_pairing only in the file)

${bold("Projects:")}
  ${bold("projects add")} <url|path>   Clone or register a repo into the registry
  ${bold("projects list")}             List registered projects
  ${bold("projects rm")} <name>        Remove project (cascades workspaces; --purge deletes repo dir)
  ${bold("projects edit")} <name>      Rename it (--name) or point it at its repo's new folder (--repo)
  ${bold("projects rename")} <name> <new>  Rename it across its tickets, workspaces, views and devhq.yaml
  ${bold("project link-memory")} <name>  Map its folders in ~/.agents/memory/projects.json (shows the change; --dry-run writes nothing)
  ${bold("skills link")} [--check]     Link devhq's skills (review, self-review, pr-media) into ~/.agents/skills

${bold("Workspace")}:
  ${bold("workspace create")} <branch>     Create a new workspace
  ${bold("workspace cd")} <branch>         Print workspace path (use with shell function)
  ${bold("workspace list")}                List all workspaces
  ${bold("workspace status")}              Cross-workspace health dashboard
  ${bold("workspace sync")}                Pull latest base branch into all workspaces
  ${bold("workspace cleanup")} <branch>    Stop services and remove workspace (kept if it holds work, unless --force)
  ${bold("workspace cleanup --stale")}     Remove workspaces whose branches are merged
  ${bold("workspace convert")} <branch>    Make a lone worktree a folder workspace (--back: the reverse)
  ${bold("workspace add-repo")} <b> <proj> Add another project's worktree to a workspace
  ${bold("workspace sync-files")}          Copy devhq.yaml's sync_files from the main checkout
  ${dim("All workspace commands accept --project <name> to scope from outside a project dir.")}

${bold("Service")} ${dim("(alias: svc)")}:
  ${bold("service start")} [svc...]   Start all or specific services (--wait: until healthy)
  ${bold("service stop")} [svc...]    Stop all or specific services
  ${bold("service restart")} [svc...] Restart services
  ${bold("service ps")}               Each service's health (current workspace)
  ${bold("service wait")} <svc>       Return once it is healthy, or say why it isn't
  ${bold("service why")} <svc>        Why it isn't running or healthy: the likely cause, the fix
  ${bold("service setup")} [svc...]   Install (if its inputs changed) and setup again
  ${bold("service logs")} <svc> [-f]  Its last lines (--since 10m); -f follows on a terminal
  ${bold("service env")}              Regenerate service .env files from devhq.yaml
  ${bold("service urls")}             Print Caddy URLs for the current workspace
  ${bold("service open")} [<branch>] <svc>  Open an addressable service in the browser

${bold("Tickets:")}
  ${bold("ticket new")} "<title>"  Create a new ticket in the current project (--project, --status)
  ${bold("ticket list")}           List tickets (current project; --all for all projects)
  ${bold("ticket view")} <slug>    The whole ticket, live (--json for one object)
  ${bold("ticket edit")} <slug>    Open \$EDITOR on a markdown buffer of the ticket (--field f --value v: one field)
  ${bold("ticket status")} <slug> <new>  Transition ticket status
  ${bold("ticket dep add")}|${bold("rm")} <slug> --on <slug>  Make it depend on another, or stop
  ${bold("ticket rank")} <slug> --before|--after <slug>  Put it next to another, in the order you drag them
  ${bold("ticket archive")} <slug> [--reason "<why>"]  Put it away
  ${bold("ticket ready")} [--project <name>]  Tickets ready to start: refined, dependencies settled, no agent on them
  ${bold("ticket rm")} <slug>      Hard delete (use 'status archived' for soft-archive)
  ${bold("ticket export")} <dir>   Write one .md per ticket (cheap backup)
  ${bold("ticket image")} add|rm|list <slug> [<file>]  A ticket's images, copied into its workspace for its agent
  ${bold("ticket file")} "<title>" --reason "<why>"  For an agent: file what isn't its ticket into the inbox
  ${bold("ticket note")} "<text>"  For an agent: add a note to its ticket's technical details

${bold("Tasks:")} ${dim("(a ticket's: your pins and tasks first, then its agent's plan; each takes --json)")}
  ${bold("task add")} "<title>" [--ticket <slug>] [--body "<text>"] [--agent]  Add one (this workspace's ticket by default)
  ${bold("task list")} [--ticket <slug>|--all] [--source human|agent] [--status open|all|<status>]  Done ones only with --status
  ${bold("task view")} <id>        One in full: status, page and pin, and its conversation
  ${bold("task start|done|resolve|reopen")} <id>  Move it: done --note "<text>"; the agent's done puts your pin in review
  ${bold("task block")} <id> "<reason>" / ${bold("task unblock")} <id>  Say what it waits on, or clear that
  ${bold("task reply")} <id> "<message>" [--agent]  Add to its conversation
  ${bold("task rm")} <id>          Delete it and its conversation

${bold("Views:")} ${dim("(the Chart's saved views)")}
  ${bold("view list")}                        Each view, its address and how many tickets it holds
  ${bold("view save")} "<name>" --query "<address>"  Save the view an address names (--view: over that one)
  ${bold("view rm")} <view>                   Remove a view
  ${bold("view move")} <view> <place>         Put it at a place in the list (1 is first)
  ${bold("undo")} <event>                     Take back a change: every ticket and view change prints its event

${bold("Templates:")}
  ${bold("template list")}         List available templates (project + user + bundled)
  ${bold("template show")} <name>  Show the file structure of a template

${bold("AI:")}
  ${bold("claude")} [<branch>]            Launch Claude Code in the workspace, pointed at its ticket
  ${bold("agent list")}                   The agents devhq v1 started in tmux
  ${bold("agent status")} <ticket-slug>   Detail a v1 agent
  ${bold("agent attach")} <ticket-slug>   tmux-attach to a v1 agent's window
  ${bold("agent logs")}   <ticket-slug>   Capture the visible buffer of a v1 agent's pane
  ${bold("agent stop")}   <ticket-slug>   Kill a v1 agent's tmux session

${bold("GitHub:")}
  ${bold("pr sync")} [--project <name>]    Ask GitHub now for each workspace's PRs, reviews and failed checks
  ${bold("pr list")} [--project <name>]    List stored PRs and their linked tickets
  ${bold("pr reviews")} <ticket-slug>      Show reviews and failed checks on a ticket's PR
  ${bold("pr ack")} <ticket-slug> [--review <id>]  Mark review(s) read; nothing is sent to the agent
  ${bold("pr attach")} <pr> --body-file <f> --attach <path>[#alt]  Upload media as you and patch it into the PR's description

${bold("Watcher:")}
  ${bold("watch")} [--json]               Record what happens to tracked runs, their services and the PRs, until Ctrl-C
  ${bold("watch --once")} [--json]        Check every live run, its services and the PRs once, print what it wrote
  ${bold("watch install")} [--json]       Write the devhq user unit (runs devhq watch); prints the systemctl line
  ${bold("watch uninstall")} [--json]     Remove that unit file (refused while systemd has it enabled)
  ${bold("watch status")} [--json]        Whether the unit is installed, current and enabled, and when a watcher last heard Herdr

${bold("Dashboard:")}
  ${bold("serve")} [--port <n>] [--host <h>]  The devhq service: the Deck, Chrome bridge, live, and the watcher (default 127.0.0.1:8558)
  ${bold("serve install|status|uninstall")}  Manage the systemd user service that runs \`devhq serve\` automatically
  ${bold("ui")} [--port <n>] [--host <h>]  Serve the pages alone, with no watcher: a second copy beside serve
  ${bold("chrome token")} [--rotate]     Print (or rotate) the localhost bearer token for the devhq Chrome extension
  ${bold("chrome status")} [--json]      Show live Chrome extension connection, localhost tabs, and session bindings
  ${bold("chrome tabs|connect|snapshot")} Inspect or bind localhost Chrome tabs from any harness without MCP tools
  ${bold("pair")} [--name <device>]        Pair a phone or browser by QR (needed only with require_pairing)
  ${bold("pair")} --list | --revoke <id>   List or revoke paired devices

${bold("Caddy daemon:")}
  ${bold("daemon start")}          Spawn Caddy with the generated Caddyfile
  ${bold("daemon stop")}           Kill the running Caddy process
  ${bold("daemon status")}         Show Caddy install + currently-served routes
  ${bold("daemon reload")}         Regenerate Caddyfile from registry, reload Caddy

${bold("Aliases:")} svc=${dim("service")}
${dim("Inside groups:")} ${bold("workspace")} ls/rm   ${bold("svc")} ls/up/down

${bold("Shell wrapper")} ${dim("(makes 'devhq workspace cd' actually cd — add to .zshrc / .bashrc):")}
  eval "$(devhq completion zsh)"

${bold("Config:")} Place ${dim("devhq.yaml")} in your project root. See README for schema.
`.trim());
}

// ── Main ─────────────────────────────────────────────────────────────────────

/** The commands that run the watcher or serve (pages, the agents' tools): what they ask of git never waits on a person. */
const SERVES = new Set(["watch", "serve", "ui", "mcp"]);

async function main() {
  const args = process.argv.slice(2);
  const commandName = args[0];

  if (commandName === "help" || commandName === "--help" || commandName === "-h") {
    printHelp();
    // Soft nudge so users see merged workspaces ready to clean. Cheap, TTY-gated, env-mutable.
    // It reads the ledger, which help must not need: with migrations pending there's no nudge.
    await printMergedNudge().catch((err) => {
      if (!(err instanceof DevhqError && err.code === "DB_NEEDS_MIGRATION")) throw err;
    });
    process.exit(0);
  }

  const verb = verbCommand(args, { v1Owns: (word) => Object.hasOwn(COMMANDS, word) });
  const resolved = verb?.name ?? (ALIASES[commandName] || commandName);
  const loader = verb ? () => Promise.resolve({ run: () => verb.run() }) : COMMANDS[resolved];

  if (!loader) {
    error(`Unknown command: ${commandName}`);
    log(dim("Run devhq help for usage"));
    logError("cli", "unknown_command", { command: commandName, args: args.slice(1) });
    process.exit(1);
  }

  // A command he runs at a terminal waits on git and lets it ask him there; the watcher, the pages and the agents'
  // MCP server keep every git call bounded (core/git.ts). isatty(0), not process.stdin.isTTY: under bun, touching
  // process.stdin this early loses a hook's payload on stdin before `devhq agent hook` reads it (harness-wire.test.ts).
  if (isatty(0) && !SERVES.has(resolved)) setGitAtTerminal(true);

  const startedAt = Date.now();
  logInfo("cli", "command_start", {
    command: resolved,
    sub: args[1] ?? null,
    args: args.slice(1),
    cwd: process.cwd(),
  });

  try {
    // No command migrates a database that holds data, and none runs on a
    // schema it wasn't written for (core/db.ts getDb): with migrations
    // pending, it refuses here, before it has done anything.
    const help = args.includes("--help") || args.includes("-h");
    if (!help && !RUN_WITH_PENDING_MIGRATIONS.has(resolved) && existsSync(dbPath())) {
      await withJsonErrors(args.includes("--json"), () => {
        try {
          getDb();
        } catch (err) {
          // The service says what the pages' banner says of it (ui-spec 1.4), the details beneath.
          if (resolved === "serve" && err instanceof DevhqError && err.code === "DB_NEEDS_MIGRATION") {
            throw new DevhqError(LEDGER_BEHIND.said, err.code, { why: err.message, hint: LEDGER_BEHIND.fix });
          }
          throw err;
        }
      });
    }

    const mod = await loader();
    await mod.run(args.slice(1));
    logInfo("cli", "command_end", {
      command: resolved,
      durationMs: Date.now() - startedAt,
      ok: true,
    });
  } catch (err) {
    logError("cli", "command_error", {
      command: resolved,
      durationMs: Date.now() - startedAt,
      ...toErrorPayload(err),
    });
    if (err instanceof DevhqError) {
      renderDevhqError(err);
      process.exit(1);
    }
    throw err;
  }
}

main();
