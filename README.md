<div align="center">

# devhq

**Command a fleet of parallel coding agents from one local nautical deck.**  
*Isolated git worktrees and ports per ticket, an attention-first live Deck (`devhq serve`), and a Chrome extension that turns live UI pins directly into agent tasks.*

[![License: MIT](https://img.shields.io/badge/License-MIT-0f766e.svg?style=flat-square)](LICENSE)
[![Bun >= 1.4.3](https://img.shields.io/badge/Bun-%3E%3D1.4.3-0c0c0c.svg?style=flat-square)](https://bun.sh)
[![Platform: Linux & macOS](https://img.shields.io/badge/Platform-Linux%20%7C%20macOS-2350b8.svg?style=flat-square)](#quickstart)
[![Runtime Dependencies: 5](https://img.shields.io/badge/Runtime%20Deps-5-a3238e.svg?style=flat-square)](package.json)

[Why This Workflow](#why-this-workflow) · [Chrome Canvas](#chrome-canvas--pin-live-ui-straight-to-the-agent) · [Quickstart](#quickstart) · [Deck, Chart & Fleet](#the-deck-chart--fleet) · [Docs](#documentation)

</div>

<p align="center">
  <img src="docs/assets/deck-hero.png" alt="devhq Deck showing the Status Rail, Harness Fuel gauges, inline blocked-prompt approval, active sailing agents, and project route cards" width="100%" />
</p>

---

## Why This Workflow

Running three or four coding agents at once breaks down in predictable ways: branches collide in a single checkout, dev servers fight over ports `:3000` and `:4000`, terminals stall silently on permission prompts, and describing a 14px layout shift in terminal prose wastes multiple turns.

`devhq` is built around one cohesive workflow — born from running parallel agents every day to build real applications (including `devhq` itself) — where every piece of state sits in a single local SQLite ledger (`~/.devhq/devhq.db`) and every part of the loop removes a specific failure mode:

<p align="center">
  <img src="docs/assets/loop-diagram.svg" alt="The 5-step devhq workflow loop: Chart the ticket, isolate worktree and ports, launch parallel agent, pin live UI in Chrome, review and tidy" width="100%" />
</p>

### Five decisions behind the loop

1. **One ticket, one isolated berth.** Every ticket spawns its own git worktree, deterministic non-overlapping ports (`30000..30999`), `.env` overlay, and process-group teardown (`setsid`). Parallel agents never stomp on each other's files, ports, or orphan dev servers.
2. **Pin what you see instead of writing paragraphs.** Clicking a broken component on the running app in Chrome captures a cropped screenshot, DOM selector, URL, and passive console/network errors, routing the Task straight to the agent sailing that workspace.
3. **Human feedback never gets buried under agent bookkeeping.** Your Chrome pins and the agent's self-managed checklist live in one unified `tasks` table, but your pins and open threads always stay on top while the agent's plan folds cleanly underneath.
4. **Blocked agents come to the front; pins queue safely.** When an agent pauses on a permission prompt or question, the Deck surfaces it immediately with inline approval buttons. If you drop a Chrome pin while that agent is blocked, `devhq` queues the note cleanly instead of colliding mid-prompt.
5. **Treat coding-agent CLIs as guests.** Claude Code, Codex, Antigravity, and `pi` launch via per-session flags and workspace-local `.devhq/` wiring — never mutating `~/.claude/` or `~/.codex/`. Zero frontend frameworks, one SQLite database, and explicit `backup → rehearse → migrate` upgrades keep it reliable enough to leave running 24/7.

---

## Chrome Canvas — Pin Live UI Straight to the Agent

The bundled Manifest V3 Chrome extension (`extension/`) is a core part of the `devhq` workflow, closing the visual feedback loop between your running branch and the agent coding on it:

<p align="center">
  <img src="docs/assets/chrome-canvas.png" alt="Chrome Canvas visual pinning on a live workspace tab next to the bound devhq Side Panel showing the Tasks thread, cropped pin screenshot, Claude reply, and folded agent plan" width="100%" />
</p>

- **Visual UI Pinning (`Alt+Shift+P`):** Click any element, `Shift+Click` a multi-element group, or drag a freeform region inside a closed Shadow DOM overlay. `devhq` crops a screenshot thumbnail, attaches passive console/network errors from the page, and files a **Task** under that workspace's Ticket.
- **Automatic URL → Workspace → Agent Binding (`Alt+Shift+D`):** Opening any workspace URL automatically binds Chrome's Side Panel to that branch's **Tasks**, live **`xterm.js` Terminal** (with clickable read-only **File Drawer**), and **Sea** fleet overview — including inline blocked-prompt approval without leaving your app tab.
- **Guarded CDP Browser Driving:** Agents can inspect accessibility trees (`e1..eN`), click and type with `isTrusted` input events, and read console/network diagnostics via `devhq mcp` or `devhq chrome`. Non-local websites require explicit per-tab opt-in, payment fields are unconditionally refused, and pressing **`Esc`** detaches `chrome.debugger` immediately.

See [docs/chrome-extension.md](docs/chrome-extension.md) for the security boundary diagram, remote LAN setup, and deterministic extension-ID details.

---

## Quickstart

### Prerequisites

| Requirement | Level | Purpose |
| --- | --- | --- |
| **Linux or macOS** | Required | Isolated worktrees, service process groups, and local Deck server |
| **Git** `>= 2.30` | Required | Per-ticket worktrees and chained git hooks |
| **[Bun](https://bun.sh)** `>= 1.4.3` | Required | Runtime for CLI, SQLite ledger, web Deck, and tests |
| **Chrome / Chromium** | Core (for web apps) | Visual UI pinning, Side Panel terminal/tasks, and CDP browser driving *(not needed for CLI/API-only repos)* |
| **`tmux`** or **Herdr Core (`hc`)** | Optional | Agent terminals — `devhq start` uses `hc` when installed and falls back automatically to local `tmux` |
| **[Caddy](https://caddyserver.com)** | Optional | Automatic `https://<service>.<workspace>.dev.localhost` URLs & LAN previews |
| **GitHub CLI (`gh`)** | Optional | PR review/check status on the Deck and `devhq pr attach` media uploads |

### 1. Install, Initialize & Launch

```bash
# 1. Clone and install (symlinks ~/.local/bin/devhq, builds the Chrome extension, wires shell cd wrapper)
git clone https://github.com/AntSan813/devhq.git
cd devhq
./install.sh

# 2. Reload your shell and verify your environment
exec $SHELL
devhq doctor

# 3. Bootstrap any git repository (auto-detects services and writes devhq.yaml)
cd /path/to/your-project
devhq init

# 4. Plot a ticket, spawn an isolated worktree + ports + agent, and open the Deck
devhq ticket new "Sticky checkout summary" --status refined
devhq start --next          # launches in Herdr Core (or falls back cleanly to local tmux)
devhq serve                 # opens the Deck at http://127.0.0.1:8558
```

> **Note:** On Linux with `systemd --user`, `./install.sh` can also enable `devhq.service` automatically. On macOS, run `devhq serve` in a terminal or configure a `launchd` user agent.

### 2. Connect the Chrome Canvas Extension (60 Seconds)

1. Open `http://127.0.0.1:8558/settings/chrome` and click **Download Extension (.zip)** (or load `extension/dist/` directly after `bun run ext:build`).
2. Unzip into a stable folder, open `chrome://extensions`, enable **Developer mode**, and click **Load unpacked**.
3. Open the **devhq** Side Panel (`Alt+Shift+D`), paste your Host (`127.0.0.1`) and token (`devhq chrome token`), and click **Save & Connect**.
4. Open any workspace URL (or click **Open workspace in Chrome** on a Ticket page) and press `Alt+Shift+P` to drop your first pin.

---

## The Deck, Chart & Fleet

`devhq serve` renders plain server-side HTML on a warm nautical chart palette with Server-Sent Events (SSE) live region patching, zero client-side frameworks, zero external font/script requests, and full progressive enhancement (every form works with JavaScript disabled).

### Deck (`/`) — Attention First, At Sea Below
Shown at the top of this page:
- **Status Rail & Fuel:** Live waiting count, sailing count, `+N shipped today`, and compact harness **Fuel** gauges read strictly from local CLI caches (zero external API calls).
- **Waiting Watch:** Blocked permission prompts and questions with **inline approval buttons**, crashed services, PR reviews, and finished runs — plus a quiet **Tidy** fold for merged worktrees and agent-filed inbox items.
- **At Sea & Harbor:** Live sailing boats (each showing harness, turn count, and active ticket) and per-project route progress cards with numbered boats on every stage.

### Chart (`/chart`) — Plot the Work
<p align="center">
  <img src="docs/assets/chart-board.png" alt="devhq Chart Kanban board showing project filters, saved views, PR badges, task counts, and active sailing indicators" width="100%" />
</p>

URL-addressable filters, sorts, and groupings with saved views, inline title edits, drag ranking, dependency badges (`waits on acme-107`), PR links, and live sailing indicators.

### Ticket View (`/t/:slug`) — Live Terminal + Unified Task Board
<p align="center">
  <img src="docs/assets/ticket-control-room.png" alt="devhq Ticket page showing inline status controls, live embedded terminal, human Chrome pins, and service actions" width="100%" />
</p>

Every ticket gets a dedicated bridge page combining inline fields (with optimistic concurrency checks), an auto-connected embedded **`xterm.js`** terminal, a unified **Task Board** (human Chrome pins and screenshots always first; the agent's plan folded cleanly underneath), one-click **Start/Stop Services**, and **Open workspace in Chrome**.

### Fleet (`/fleet`) — Harness Fuel, Memory Gate & Piers
<p align="center">
  <img src="docs/assets/fleet-settings.png" alt="devhq Fleet view showing Claude and Codex fuel windows, host memory capacity, agent launcher, and piers" width="100%" />
</p>

Compare 5-hour and 7-day harness fuel windows side by side, monitor host free-memory headroom (`min_free_memory_mb`), launch agents against the ready queue, and browse connected piers by machine.

---

## Workspaces, Multi-Harness Agents & Architecture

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

<p align="center">
  <img src="docs/assets/architecture.svg" alt="devhq system architecture showing SQLite ledger, devhq serve Deck, Caddy reverse proxy, git worktrees, multi-harness agents, and Chrome MV3 Canvas extension" width="100%" />
</p>

### Multi-Harness Support & 25+ Agent Tools

| Harness | Launch (`hc` / `tmux`) | Workspace MCP Tools | Session Resume | Local Fuel Gauge | Transcript Reader |
| --- | :---: | :---: | :---: | :---: | :---: |
| **Claude Code** (`claude`) | Yes | Yes (`--mcp-config`) | Yes (`SessionStart` hook) | Yes (`~/.claude.json`) | Yes (+ Remote Control) |
| **Codex CLI** (`codex`) | Yes | Yes (`-c mcp_servers`) | Yes (`SessionStart` hook) | Yes (`~/.codex/sessions`) | Yes |
| **Antigravity** (`agy`) | Yes | Via `devhq` CLI parity | Yes (`--conversation`) | Yes (`agy usage --json`) | — |
| **pi** (`pi`) | Yes | Via `devhq` CLI parity | Yes (`--session`) | — | — |

`devhq mcp <workspace-dir>` exposes four tool groups over stdio (with 1:1 `devhq` CLI parity for harnesses without MCP): **Tickets** (`ticket_*`), **Tasks** (`task_*`), **Services** (`service_*`), and **Browser** (`browser_*` CDP & Canvas actions). Bundled workflow skills in `skills/` add cross-model adversarial review (`review`), pre-PR self-review (`self-review`), and automated PR screenshot/GIF attachment (`pr-media`).

---

## Local-First Security

- **No cloud account, no telemetry:** All state lives in `~/.devhq/devhq.db`.
- **Zero silent migrations:** Explicit `devhq db backup` → `devhq db rehearse` → `devhq db migrate`.
- **Loopback by default:** Binds `127.0.0.1:8558` unless you explicitly edit `serve_host` in `~/.devhq/config.yaml` on disk, with optional QR device pairing (`devhq pair`).
- **Hardened HTTP & Extension bridge:** Strict Content Security Policy (CSP), `Host` + `Origin` CSRF guards, `chmod 0600` bearer token, pinned extension origin, confined read-only file previews (`preview_roots: []` by default, unconditional `403` on `.env`/keys/`.ssh`), and signed 10-second double-press confirmation tokens for destructive actions.

Read [SECURITY.md](SECURITY.md) for the full threat model.

---

## Documentation

| Guide | What it covers |
| --- | --- |
| [docs/architecture.md](docs/architecture.md) | 5-primitive SQLite schema, worktree/port lifecycle, terminal backends, Deck design |
| [docs/chrome-extension.md](docs/chrome-extension.md) | Extension install, visual pinning, Side Panel, CDP safety model, and security boundary |
| [docs/cli-reference.md](docs/cli-reference.md) | Complete CLI command groups and MCP tool index |
| [docs/previews.md](docs/previews.md) | Caddy `*.dev.localhost`, `sslip.io` & Cloudflare wildcard TLS previews, QR pairing |
| [docs/testing.md](docs/testing.md) | Isolated test harness, deterministic stand-ins, and seeding a scratch demo Deck |
| [docs/examples/](docs/examples/) | Ready-to-copy `config.yaml.example` and `caddy.env.example` templates |
| [CONTRIBUTING.md](CONTRIBUTING.md) | Local dev setup, verification checks, and PR guidelines |
| [SECURITY.md](SECURITY.md) | Threat model, security boundaries, and vulnerability reporting |

---

## License

MIT — see [LICENSE](LICENSE).
