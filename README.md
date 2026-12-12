<div align="center">

# devhq

**A local-first cockpit for solo developers running parallel coding agents.**  
*Git worktrees, isolated ports, a unified SQLite ticket & task ledger, a zero-framework live Control Room, and a Chrome extension that turns live UI pins into agent tasks.*

[![License: MIT](https://img.shields.io/badge/License-MIT-0f766e.svg?style=flat-square)](LICENSE)
[![Bun >= 1.4.3](https://img.shields.io/badge/Bun-%3E%3D1.4.3-0c0c0c.svg?style=flat-square)](https://bun.sh)
[![Platform: Linux & macOS](https://img.shields.io/badge/Platform-Linux%20%7C%20macOS-2350b8.svg?style=flat-square)](#5-minute-quickstart)
[![Runtime Dependencies: 5](https://img.shields.io/badge/Runtime%20Deps-5-a3238e.svg?style=flat-square)](package.json)

[Quickstart](#5-minute-quickstart) · [Control Room Tour](#the-control-room) · [Chrome Canvas](#chrome-canvas--cdp-browser-control) · [Architecture](docs/architecture.md) · [CLI & MCP Reference](docs/cli-reference.md)

</div>

<p align="center">
  <img src="docs/assets/deck-hero.png" alt="devhq Control Room Deck showing Status Rail, Harness Fuel gauges, inline blocked prompt approval, live sailing agents, and project cards" width="100%" />
</p>

---

## Why devhq?

Running three or four coding agents in parallel across feature branches breaks down fast: branches collide in one checkout, dev servers fight over ports `:3000` and `:4000`, terminals silently stall on permission prompts, and visual UI (User Interface) bugs turn into paragraphs of prose instead of a single click.

`devhq` gives every ticket its own isolated git worktree, port allocation, `.env` overlay, and coding agent session — unified under a single SQLite file (`~/.devhq/devhq.db`), a fast server-rendered web Control Room (`devhq serve`), and a Manifest Version 3 (MV3) Chrome extension that binds directly to each workspace's live app tab.

<p align="center">
  <img src="docs/assets/loop-diagram.svg" alt="The 5-step devhq loop: Ticket, Worktree and Ports, Parallel Agent, Chrome Pin and CDP, Review and Cleanup" width="100%" />
</p>

---

## 5-Minute Quickstart

### Prerequisites

| Requirement | Level | Purpose |
| --- | --- | --- |
| **Linux or macOS** | Required | Workspace orchestration, process sessions, and local web Control Room |
| **Git** `>= 2.30` | Required | Isolated per-ticket worktrees and chained git hooks |
| **[Bun](https://bun.sh)** `>= 1.4.3` | Required | Runtime for CLI (Command Line Interface), SQLite, Control Room, and tests |
| **`tmux`** or **Herdr Core (`hc`)** | Optional | Agent terminals — `devhq start` uses `hc` when present and falls back automatically to local `tmux` |
| **[Caddy](https://caddyserver.com)** | Optional | Automatic `https://<service>.<workspace>.dev.localhost` URLs (Uniform Resource Locators) & Local Area Network (LAN) previews |
| **GitHub CLI (`gh`)** | Optional | Pull Request (PR) status, review alerts, and `devhq pr attach` media uploads |
| **Chrome / Chromium** | Optional | Live UI visual pinning, Side Panel terminal, and browser driving |

### Install & Boot

```bash
# 1. Clone and install (symlinks ~/.local/bin/devhq, builds the Chrome extension, wires shell cd wrapper)
git clone https://github.com/AntSan813/devhq.git
cd devhq
./install.sh

# 2. Reload your shell and verify your setup
exec $SHELL
devhq doctor

# 3. Bootstrap any git repository (auto-detects services and writes devhq.yaml)
cd /path/to/your-project
devhq init

# 4. Create a ticket, spawn an isolated worktree + ports + agent, and open the Control Room
devhq ticket new "Sticky checkout summary" --status refined
devhq start --next          # launches in Herdr Core (or falls back cleanly to local tmux)
devhq serve                 # opens the Control Room at http://127.0.0.1:8558
```

> **Note:** On Linux with `systemd --user`, `./install.sh` can also install and enable `devhq.service` automatically. On macOS, run `devhq serve` in a terminal or configure a `launchd` user agent.

### Load the Chrome Canvas Extension (Optional, 60 Seconds)

1. Open `http://127.0.0.1:8558/settings/chrome` and click **Download Extension (.zip)** (or load `extension/dist/` directly after `bun run ext:build`).
2. Unzip into a fixed folder, open `chrome://extensions`, enable **Developer mode**, and click **Load unpacked**.
3. Open the **devhq** Side Panel (`Alt+Shift+D`), paste your Host (`127.0.0.1`) and bearer token (`devhq chrome token`), and click **Save & Connect**.

See [docs/chrome-extension.md](docs/chrome-extension.md) for full setup and remote LAN connection details.

---

## The Control Room

`devhq serve` renders plain server-side HTML (HyperText Markup Language) with Server-Sent Events (SSE) live region patching, zero client-side frameworks, zero external font/script requests, and progressive enhancement (every form works with JavaScript disabled).

### Deck (`/`) — Attention First, Fleet Below
Shown at the top of this page:
- **Single-line Status Rail:** Live waiting count, sailing count, `+N shipped today`, and compact harness **Fuel** gauges (read strictly from local CLI caches — zero external API calls).
- **Waiting Cards:** Blocked permission prompts and questions with **inline approval buttons**, crashed services, PR reviews, and finished runs — plus a quiet **Tidy** fold for merged worktrees and agent-filed inbox tickets.
- **At Sea:** Real-time sailing boats and per-project status cards with active task/thread counts.

### Chart (`/chart`) — Kanban Board & Saved Table Views

<p align="center">
  <img src="docs/assets/chart-board.png" alt="devhq Chart Kanban board showing project filters, saved views, PR badges, task counts, and active agent indicators" width="100%" />
</p>

URL-addressable filters, sorts, and groupings with one-click saved views, inline title editing, drag ranking, dependency badges (`waits on acme-107`), PR links, and live agent pills.

### Ticket Control Room (`/t/:slug`) — Live Terminal + Unified Task Board

<p align="center">
  <img src="docs/assets/ticket-control-room.png" alt="devhq Ticket Control Room showing inline status controls, live embedded terminal, human Chrome pins, and service actions" width="100%" />
</p>

Every ticket gets a dedicated workspace cockpit combining inline fields (with optimistic concurrency checks), an auto-connected embedded **`xterm.js`** terminal, a unified **Task Board** (human Chrome pins and screenshots always first; the agent's self-managed plan folded cleanly below), one-click **Start/Stop Services**, and **Open workspace in Chrome**.

### Fleet (`/fleet`) — Harness Fuel, Memory Gate & Launcher

<p align="center">
  <img src="docs/assets/fleet-settings.png" alt="devhq Fleet view showing Claude and Codex fuel windows, host memory capacity, agent launcher, and piers" width="100%" />
</p>

Inspect 5-hour and 7-day harness usage windows side by side, check host free-memory headroom (`min_free_memory_mb`), launch agents against the ready queue, and browse sessions grouped by machine.

---

## Chrome Canvas & CDP Browser Control

The bundled MV3 extension (`extension/`) closes the loop between your running app and the coding agent working on it:

- **Visual UI Pinning (`Alt+Shift+P`):** Click any element or drag a bounding region inside a closed Shadow DOM (Document Object Model) overlay. `devhq` captures a cropped screenshot thumbnail, attaches passive console/network errors from the page, and files a **Task** under that workspace's Ticket (queuing safely if the agent is currently blocked).
- **Automatic Workspace Binding:** Opening any workspace URL automatically binds Chrome's Side Panel (`Alt+Shift+D`) to that workspace's **Tasks**, live **`xterm.js` Terminal** (with clickable read-only **File Drawer**), and **Sea** fleet tab.
- **Chrome DevTools Protocol (CDP) Agent Driving:** Agents inspect accessibility trees (`e1..eN`), click/type with `isTrusted` input events, and read console/network diagnostics through `devhq mcp` or `devhq chrome`. Non-local websites require per-tab user opt-in, payment fields are unconditionally refused, and pressing **`Esc`** detaches `chrome.debugger` instantly.

<p align="center">
  <img src="docs/assets/chrome-bridge-flow.svg" alt="Chrome Canvas and CDP security boundary diagram showing browser sandbox, bearer token and pinned extension origin gate, and confined local devhq host" width="100%" />
</p>

---

## Workspaces, Ports & Previews

Drop a `devhq.yaml` file at your repo root (or generate one with `devhq init`; see [devhq.yaml.example](devhq.yaml.example)):

```yaml
project:
  name: roastery-web
  workspaces_dir: ~/workspaces/roastery-web
  base_branch: main
  sync_files: [.env.local]

services:
  api:
    path: ./api
    port: 4000
    addressable: true
    start: bun run dev --port {{port}}
    health:
      url: http://127.0.0.1:{{port}}/health

  web:
    path: ./web
    port: 3000
    addressable: true
    depends_on: [api]
    browser_env: [VITE_API_URL]
    start: bun run dev -- --port {{port}} --host 0.0.0.0
    env:
      VITE_API_URL: "http://127.0.0.1:{{api.port}}"
```

Each workspace receives its own non-overlapping ports from `30000..30999`, `.env` overlay preserving comments, `setsid` process-group teardown, chained `pre-commit` (TruffleHog) + `commit-msg` (`Co-Authored-By`) git hooks, optional `https://<service>.<workspace>.dev.localhost` Caddy routes, and optional LAN previews via `sslip.io` or Cloudflare wildcard Transport Layer Security (TLS).

<p align="center">
  <img src="docs/assets/architecture.svg" alt="devhq system architecture showing SQLite ledger, devhq serve Control Room, Caddy reverse proxy, git worktrees, multi-harness agents, and Chrome MV3 extension" width="100%" />
</p>

---

## Multi-Harness Agents, MCP Tools & Skills

`devhq` treats every coding-agent CLI as a guest — wiring workspaces via per-session flags and `<workspace>/.devhq/` files without mutating your global `~/.claude/` or `~/.codex/` config.

| Harness | Launch (`hc` / `tmux`) | Workspace MCP Tools | Session Resume | Local Fuel Gauge | Transcript Reader |
| --- | :---: | :---: | :---: | :---: | :---: |
| **Claude Code** (`claude`) | Yes | Yes (`--mcp-config`) | Yes (`SessionStart` hook) | Yes (`~/.claude.json`) | Yes (+ Remote Control) |
| **Codex CLI** (`codex`) | Yes | Yes (`-c mcp_servers`) | Yes (`SessionStart` hook) | Yes (`~/.codex/sessions`) | Yes |
| **Antigravity** (`agy`) | Yes | Via `devhq` CLI parity | Yes (`--conversation`) | Yes (`agy usage --json`) | — |
| **pi** (`pi`) | Yes | Via `devhq` CLI parity | Yes (`--session`) | — | — |

### 25+ Agent Tools (MCP + 1:1 CLI Parity)

`devhq mcp <workspace-dir>` exposes four tool groups over stdio (and every tool maps to a plain CLI command for harnesses without MCP):

- **Tickets:** `ticket_view`, `ticket_list`, `ticket_file`, `ticket_note`
- **Tasks:** `task_add`, `task_list`, `task_view`, `task_start`, `task_done`, `task_block`, `task_unblock`, `task_reply`
- **Services:** `service_status`, `service_wait`, `service_why`, `service_logs`
- **Browser (CDP & Canvas):** `browser_tabs`, `browser_connect`, `browser_snapshot`, `browser_click`, `browser_type`, `browser_scroll`, `browser_hover`, `browser_press`, `browser_console`, `browser_network`, `browser_threads`, `browser_thread_create`, `browser_reply`

### Bundled Workflow Skills (`skills/`)

- **`review`** — Adversarial cross-model read-only branch review with fresh random-nonce prompt-injection fences (max two rounds, findings reported directly in chat).
- **`self-review`** — Multi-repo base-diff generator (`review-context.sh`) and mechanical pre-PR polish checklist.
- **`pr-media`** — Automated visual showcase captures (stills, short captioned GIFs, before/after pairs) uploaded directly to GitHub PR descriptions via `devhq pr attach` without committing binaries to git.

---

## Security & Local-First Principles

- **No cloud account, no telemetry:** All state lives in one local SQLite file (`~/.devhq/devhq.db`).
- **Zero silent migrations:** Explicit `devhq db backup` → `devhq db rehearse` → `devhq db migrate`.
- **Loopback by default:** Binds `127.0.0.1:8558` unless you explicitly edit `serve_host` in `~/.devhq/config.yaml` on disk. Optional `require_pairing: true` enables QR device pairing (`devhq pair`).
- **Hardened HTTP & Extension bridge:** Strict Content Security Policy (CSP), `Host` + `Origin` Cross-Site Request Forgery (CSRF) guards, `chmod 0600` bearer token, pinned extension origin, confined read-only file previews (`preview_roots: []` by default, unconditional `403` on `.env`/keys/`.ssh`), and signed 10-second double-press confirmation tokens for destructive actions.

Read [SECURITY.md](SECURITY.md) for the complete threat model and reporting policy.

---

## Documentation

| Guide | What it covers |
| --- | --- |
| [docs/architecture.md](docs/architecture.md) | 5-primitive SQLite schema, worktree/port lifecycle, terminal backends, Control Room design |
| [docs/cli-reference.md](docs/cli-reference.md) | Complete CLI command groups and MCP tool index |
| [docs/chrome-extension.md](docs/chrome-extension.md) | Extension install, visual pinning, Side Panel, CDP safety model, and `manifest.json` public RSA key |
| [docs/previews.md](docs/previews.md) | Caddy `*.dev.localhost`, `sslip.io` & Cloudflare wildcard TLS previews, `browser_env`, QR pairing |
| [docs/testing.md](docs/testing.md) | Isolated test harness, deterministic stand-ins, and seeding a scratch demo Control Room |
| [docs/examples/](docs/examples/) | Ready-to-copy `config.yaml.example` and `caddy.env.example` templates |
| [CONTRIBUTING.md](CONTRIBUTING.md) | Local dev setup, verification checks, and PR guidelines |
| [SECURITY.md](SECURITY.md) | Threat model, security boundaries, and vulnerability reporting |

---

## License

MIT — see [LICENSE](LICENSE).
