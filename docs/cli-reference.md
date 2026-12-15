# CLI & MCP Reference

Every action in the web Deck has a matching Command Line Interface (CLI) command, and core ticket, task, service, and browser operations are also exposed over stdio via the Model Context Protocol (MCP) server (`devhq mcp`). Most verbs accept `--json` for structured output.

## Daily Loop & Agents

| Command | Description |
| --- | --- |
| `devhq [--range <r>]` | Show waiting items, active agents, and the recent logbook |
| `devhq start <ticket> [--harness <h>] [--trust ask\|auto] [--no-kickoff] [--take]` | Start an agent on a ticket (creates workspace if needed; uses Herdr Core or falls back to `tmux`) |
| `devhq start --next [--project <p>]` | Claim and start the oldest ready ticket (lowest ID with status `refined`, settled dependencies, and no live agent) |
| `devhq stop <target>` | Stop an agent and tear down its terminal process tree |
| `devhq resume <ticket> [--take]` | Resume the ticket's last harness session ID in its workspace |
| `devhq open <target>` | Print or open the agent's Remote Control link or terminal attach target |
| `devhq peek <target> [--lines <n>]` | Read the agent's current terminal buffer without sending input |
| `devhq fleet` | Show running agents, harness fuel gauges, and machine capacity |
| `devhq adopt <terminal> <ticket>` | Attach a manually started terminal session to a ticket |
| `devhq seen <ticket> [--run <id>]` | Acknowledge a finished run and clear it from the Waiting list |
| `devhq run forget <run> --yes` | Mark an unreachable run as lost without killing any process |
| `devhq orchestrator start\|list\|stop [<project>]` | Manage per-project orchestrator agents (`--harness`, `--model`) |

`<target>` accepts a ticket slug (`acme-42`), a run ID (`12`), or a terminal address (`t3`, `workstation/t3`).

## Tickets & Views

| Command | Description |
| --- | --- |
| `devhq ticket new "<title>" [--project <p>] [--status <s>]` | Create a ticket (`inbox`, `refined`, `in_progress`, `blocked`, `in_review`, `done`; use `ticket archive` to archive) |
| `devhq ticket list [--all]` | List tickets in the current project or across all projects |
| `devhq ticket view <slug> [--json]` | Show ticket details, dependencies, PR (Pull Request) reviews, and images |
| `devhq ticket edit <slug> [--field <f> --value <v>]` | Edit a ticket in `$EDITOR` or update a single field |
| `devhq ticket status <slug> <status>` | Transition ticket status |
| `devhq ticket dep add\|rm <slug> --on <other>` | Add or remove ticket dependencies |
| `devhq ticket rank <slug> --before\|--after <other>` | Reorder ticket ranking |
| `devhq ticket ready [--project <p>]` | List refined tickets with all dependencies settled and no live agent |
| `devhq ticket archive <slug> [--reason "<why>"]` | Soft-archive a ticket |
| `devhq ticket image add\|rm\|list <slug> [<file>]` | Attach images that copy automatically into the ticket's workspace |
| `devhq ticket file "<title>" --reason "<why>"` | File an out-of-scope follow-up into the inbox (agent-friendly) |
| `devhq ticket note "<text>"` | Append a technical note to the current ticket |
| `devhq ticket export <dir>` | Export tickets to standalone Markdown files |
| `devhq view list\|save\|rm\|move` | Manage saved Chart views |
| `devhq undo <event-id>` | Undo a ticket or view change recorded in the event ledger |

## Tasks (Human Pins & Agent Plan)

| Command | Description |
| --- | --- |
| `devhq task add "<title>" [--ticket <slug>] [--body "<text>"] [--agent]` | Add a task under the workspace's ticket (or `--ticket`) |
| `devhq task list [--ticket <slug>\|--all] [--source human\|agent] [--status open\|all\|<s>]` | List tasks (`human` pins/tasks first, then `agent` plan) |
| `devhq task view <id>` | View full task metadata, pin selector/URL, and message thread |
| `devhq task start\|done\|resolve\|reopen <id>` | Move task state (`done --note "<text>"`) |
| `devhq task block <id> "<reason>"` / `devhq task unblock <id>` | Mark or clear a blocked task |
| `devhq task reply <id> "<message>" [--agent]` | Append to the task conversation thread |
| `devhq task rm <id>` | Delete a task and its messages |

## Workspaces & Services

| Command | Description |
| --- | --- |
| `devhq workspace create <branch> [--project <p>]` | Create an isolated git worktree, allocate ports, and seed `.env` |
| `devhq workspace cd <branch>` | Change into workspace directory (via shell completion wrapper) |
| `devhq workspace list` / `workspace status` | List workspaces or view cross-workspace git/service health |
| `devhq workspace sync` | Pull latest base branch across workspaces |
| `devhq workspace sync-files` | Copy `sync_files` from the main checkout into the workspace |
| `devhq workspace convert <branch> [--back]` | Convert between single worktree and multi-repo folder workspace |
| `devhq workspace add-repo <branch> <project>` | Add a second project's worktree to a folder workspace |
| `devhq workspace cleanup <branch> \| --stale` | Stop services and remove a workspace (checks for unmerged/untracked work) |
| `devhq svc start\|stop\|restart [svc...]` | Manage workspace services (`svc` is an alias for `service`; `--wait` waits for health) |
| `devhq svc ps` / `svc wait <svc>` / `svc why <svc>` | Check health, block until healthy, or diagnose failures |
| `devhq svc logs <svc> [-f]` | Tail service logs (`--since 10m`) |
| `devhq svc env` / `svc urls` / `svc open <svc>` | Regenerate `.env`, print Caddy URLs, or open a service in the browser |

## Web Deck, Chrome, GitHub & System

| Command | Description |
| --- | --- |
| `devhq init [--yes]` | Auto-detect services (`addressable: true` for web/app services), scaffold `devhq.yaml` + `CLAUDE.md`, and register the project |
| `devhq serve [--port <n>] [--host <h>]` | Run the web Deck, SSE live updates, Chrome bridge, and watcher (`127.0.0.1:8558`) |
| `devhq serve install\|status\|uninstall` | Manage the Linux `systemd --user` unit for `devhq serve` |
| `devhq ui [--port <n>] [--host <h>]` | Run the web UI without the background watcher |
| `devhq daemon start\|stop\|status\|reload` | Manage the Caddy reverse proxy for `*.dev.localhost` and previews |
| `devhq chrome token [--rotate]` | Print or rotate the `~/.devhq/chrome-token` bearer secret |
| `devhq chrome status\|tabs\|connect\|snapshot\|threads\|reply\|resolve\|done` | Inspect/drive Chrome tabs and manage Canvas threads from any shell |
| `devhq pr sync\|list\|reviews\|ack` | Sync and inspect GitHub pull requests, reviews, and check failures via `gh` |
| `devhq pr attach <pr> --body-file <f> --attach <path>[#alt]` | Upload screenshots/GIFs to GitHub user-attachments and patch the PR body |
| `devhq pair [--name <device>] \| --list \| --revoke <id>` | Pair/revoke remote LAN (Local Area Network) devices via QR code |
| `devhq config show` / `config set --<key> <val>` | View or update `~/.devhq/config.yaml` settings |
| `devhq projects add\|list\|rm\|edit\|rename` | Manage registered repositories |
| `devhq db backup\|rehearse\|migrate` | Safe backup, dry-run rehearsal, and migration of `~/.devhq/devhq.db` |
| `devhq doctor [--json]` | Run read-only diagnostics with copy-paste fixes |
| `devhq upgrade` | Pull latest commits from `origin` and rebuild dependencies/extension |
| `devhq completion zsh\|bash` | Print shell wrapper and tab completions |

## MCP Server Tools (`devhq mcp <workspace-dir>`)

Wired automatically into Claude Code and Codex sessions (and mirrored 1:1 as CLI commands above):

- **Ticket tools:** `ticket_view`, `ticket_list`, `ticket_file`, `ticket_note`
- **Task tools:** `task_add`, `task_list`, `task_view`, `task_start`, `task_done`, `task_block`, `task_unblock`, `task_reply`
- **Service tools:** `service_status`, `service_wait`, `service_why`, `service_logs`
- **Browser tools:** `browser_tabs`, `browser_connect`, `browser_snapshot`, `browser_click`, `browser_type`, `browser_scroll`, `browser_hover`, `browser_press`, `browser_console`, `browser_network`, `browser_threads`, `browser_thread_create`, `browser_reply`
