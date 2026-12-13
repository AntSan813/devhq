# Architecture

`devhq` is a local-first workspace manager and web Deck for solo developers running parallel coding agents. Every durable record lives in one SQLite database (`~/.devhq/devhq.db`), the web Deck renders server-side HTML (HyperText Markup Language) with Server-Sent Events (SSE) live patching and zero frontend frameworks, and each coding agent runs in an isolated git worktree with dedicated ports and Chrome Canvas integration.

![devhq system architecture](assets/architecture.svg)

## 1. Core Data Model (5 Primitives, 1 Database)

All persistent state sits in `~/.devhq/devhq.db` (managed through 21 numbered SQL (Structured Query Language) migrations under `src/db/migrations/`):

1. **Project (`projects`)** — A registered git repository with its `devhq.yaml` service configuration and optional per-project Orchestrator session.
2. **Ticket (`tickets`)** — A feature, bug, or epic owned by a Project (`inbox → refined → in_progress → blocked → in_review → done → archived`). Supports dependency edges (`ticket_dependencies`), drag-rank ordering, inline fields, attached images copied into workspaces, and agent-filed inbox items.
3. **Task & Task Messages (`tasks`, `task_messages`, `task_attachments`)** — A unit of work *under* a Ticket. Tasks unify two workflows into a single ledger table:
   - **Human Tasks (`source = 'human'`)**: Visual Chrome Canvas pins (with page Uniform Resource Locator (URL), element selector, spatial coordinates, and cropped screenshots) plus CLI (Command Line Interface) / UI (User Interface) tasks.
   - **Agent Tasks (`source = 'agent'`)**: Self-managed dev-loop checklists logged by the Workspace Agent via `devhq task` or the Model Context Protocol (MCP) server (`devhq mcp`).
   - UI ordering always puts human pins and open human tasks first, with the agent's plan folded cleanly underneath so bookkeeping never buries visual feedback.
4. **Workspace (`workspaces`, `workspace_repos`)** — An isolated git worktree (single-repo or multi-repo folder layout), allocated ports (`30000..30999`), `.env` overlay, chained git hooks, and running dev services.
5. **Runs & Event Ledger (`runs`, `events`)** — Every agent launch, state change, PR (Pull Request) sync, and service lifecycle transition is appended to the event ledger, powering the Deck's Logbook and one-click `devhq undo <event>` rollback.

## 2. Database Migration Safety

`devhq` never runs silent schema migrations on startup. When a newer checkout includes pending SQL migrations, commands refuse to mutate the ledger until you run the explicit three-step upgrade:

```bash
devhq db backup     # snapshot ~/.devhq/devhq.db safely
devhq db rehearse   # apply pending migrations to a live VACUUM INTO copy and verify integrity
devhq db migrate    # back up, then apply pending migrations
```

## 3. Worktree, Port & Process Orchestration

- **Atomic workspace creation (`src/core/workspace-create.ts`):** Creates the git worktree, allocates non-overlapping ports from `30000..30999`, copies configured `sync_files` (such as `.env.local`), generates `.env` overlays without clobbering hand-edited comments, and installs chained git hooks.
- **Process lifecycle (`src/core/services.ts`, `src/core/process.ts`):** Starts services in topological `depends_on` order inside their own process sessions (`setsid`) so `devhq svc stop` tears down every child process cleanly. Supports `install`, `setup`, `pre_start`, `start`, `post_start`, `pre_stop`, `stop`, and `post_stop` hooks plus HTTP/TCP health checks (`svc wait`, `svc why`, `svc logs -f`).
- **Memory safety gate (`src/core/memory-gate.ts`):** On Linux, checks `/proc/meminfo` (`MemAvailable`) against `min_free_memory_mb` (default `1024` MB) before spawning additional services or agents.
- **Chained git hooks (`src/core/githooks.ts`):** Installs per-worktree `pre-commit` (TruffleHog secret scan when present) and `commit-msg` (agent `Co-Authored-By` trailer) hooks that chain cleanly to existing repository hooks (Husky, git-lfs, custom `core.hooksPath`).

## 4. Terminal Backends & Multi-Harness Agents

`devhq` treats coding-agent CLIs as guests — it never edits your global `~/.claude/` or `~/.codex/` config files:

- **Workspace-scoped wiring (`src/core/agents/harness/`):**
  - **Claude Code:** Passes workspace-scoped `--settings` and `--mcp-config` files inside `<workspace>/.devhq/` with a `SessionStart` identity hook and Remote Control naming.
  - **Codex:** Passes per-session `-c key=<TOML>` overrides (`mcp_servers.devhq`, workspace trust, `hooks.SessionStart`).
  - **Antigravity (`agy`) & `pi`:** Launches interactively with parent-session environment variables scrubbed (`PARENT_SESSION_VARS`) so nested agent runs stay isolated.
- **Terminal backends (`src/core/agents/terminal-hc.ts`, `terminal-tmux.ts`):**
  - **Herdr Core (`hc`)** is preferred when installed on `PATH`, unlocking live blocked-prompt detection, multi-machine SSH (Secure Shell) agents, and interactive WebSocket `xterm.js` streaming in the web Deck and Chrome Side Panel.
  - **`tmux` fallback** activates automatically on the local machine whenever `hc` is absent, creating managed `devhq-<session>` tmux sessions with `remain-on-exit`, full process-tree teardown on `devhq stop`, and `tmux attach-session` output.

## 5. Server-Rendered Web Deck (`devhq serve`)

`devhq serve` binds `127.0.0.1:8558` by default and combines four components in one Bun process:

1. **Web UI (`src/web/`):** Deck (`/`), Chart (`/chart`), Ticket View (`/t/:slug`), Peek (`/run/:target`), Fleet (`/fleet`), Command Palette (`/palette`), and Settings (`/settings/*`). Zero client-side framework; only 5 runtime npm dependencies across the entire repository.
2. **Live Region SSE (`src/server/live.ts`):** Watches the SQLite ledger, terminal backends, and background supervisor, patching changed HTML regions in place without full page reloads.
3. **Background Supervisor (`src/daemon/supervisor.ts`):** Polls live agent runs, service PIDs (Process IDs), and GitHub PR reviews/checks (`gh`).
4. **Chrome Extension Bridge (`src/core/chrome-bridge.ts`, `src/server/chrome.ts`):** Authenticated HTTP + WebSocket hub connecting the Manifest Version 3 (MV3) Chrome extension to workspace URLs, Tasks, `xterm.js` terminals, read-only file previews, and Chrome DevTools Protocol (CDP) browser automation.

## 6. Annotation Routing & Browser Tab Auto-Binding

Where a Chrome Canvas pin lands depends on the URL of the active browser tab:

- **Workspace tab** (matches a workspace's allocated port, `*.dev.localhost` route, or preview URL) → creates a **Task (`source = 'human'`)** under that workspace's Ticket and delivers it straight to the Workspace Agent.
- **Main / Orchestrator tab** (matches a project's main dev URL) → defaults to filing a new **Ticket** (or attaching to an existing open Ticket) and routes it to the Project Orchestrator.
- Clicking **Open workspace in Chrome** on `/t/:slug` focuses or opens the workspace tab and automatically opens and binds the Chrome Side Panel to that workspace's Ticket, Tasks, and live terminal.

## 7. Security Posture

- Strict Content Security Policy (CSP) with zero third-party network requests (fonts and scripts are self-hosted).
- `Host` and `Origin` / `Sec-Fetch-Site` Cross-Site Request Forgery (CSRF) guards on every mutating route (`src/server/guard.ts`).
- Signed 10-second double-press confirmation tokens for destructive web actions.
- Security-sensitive settings (`serve_host`, `require_pairing`, `previews`, `preview_domains`, `preview_roots`) can only be edited directly in `~/.devhq/config.yaml` on disk.

See [SECURITY.md](../SECURITY.md) for the complete threat model.
