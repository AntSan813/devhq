<div align="center">

# devhq

**Run parallel coding agents in isolated Git worktrees, track blocked runs in one local web Deck, and pin live UI bugs from Chrome straight to the agent.**

[![License: MIT](https://img.shields.io/badge/License-MIT-0f766e.svg?style=flat-square)](LICENSE)
[![Bun >= 1.4.3](https://img.shields.io/badge/Bun-%3E%3D1.4.3-0c0c0c.svg?style=flat-square)](https://bun.sh)
[![Platform: Linux & macOS](https://img.shields.io/badge/Platform-Linux%20%7C%20macOS-2350b8.svg?style=flat-square)](#quickstart)

[How It Works](#how-it-works) · [Chrome Canvas](#chrome-canvas--pin-live-ui-straight-to-the-agent) · [Quickstart](#quickstart) · [Deck, Chart & Fleet](#the-deck-chart--fleet) · [Docs](#documentation)

</div>

<p align="center">
  <img src="docs/assets/deck-hero.png" alt="devhq Deck showing the Status Rail, Harness Fuel gauges, inline blocked-prompt approval, active agent sessions, and project route cards" width="100%" />
</p>

---

## How It Works

Running three or four coding agents at once usually breaks down in the same places: branches collide in one checkout, dev servers fight over ports `:3000` and `:4000`, terminals stall silently on permission prompts, and describing a 14px layout bug in terminal prose wastes multiple turns.

`devhq` fixes each step of that loop with a local CLI, a local web dashboard (`devhq serve`), and a bundled Manifest V3 Chrome extension:

<p align="center">
  <img src="docs/assets/loop-diagram.svg" alt="The 5-step devhq workflow loop: create ticket, isolate worktree and ports, launch parallel agent, pin live UI in Chrome, review and clean up" width="100%" />
</p>

- **Isolated worktree and ports per ticket:** Every workspace gets its own Git worktree, a distinct allocated port per addressable service from `30000..30999` (avoiding collisions across registered workspaces), a generated `.env` overlay, and session-group service teardown (`setsid`).
- **Attention-first local Deck:** When an agent pauses on a permission prompt or question, the Deck brings it to the top with inline approval buttons. Active runs, crashed services, PR reviews, and finished branches stay visible in one place.
- **Visual UI pins from Chrome straight to the agent:** Clicking a broken component on the running branch captures a cropped screenshot, DOM selector, URL, and passive console/network errors, filing a **Task** under that ticket and delivering it to the bound workspace agent (human pins stay above the agent's own folded plan).
- **Non-invasive multi-harness launches:** Claude Code, Codex CLI, Antigravity (`agy`), and `pi` launch via per-session flags and workspace-local `.devhq/` files without editing your global `~/.claude/` or `~/.codex/` configs.

---

## Chrome Canvas — Pin Live UI Straight to the Agent

The bundled Manifest V3 Chrome extension (`extension/`) closes the visual feedback loop between your running branch and the agent editing it:

<p align="center">
  <img src="docs/assets/chrome-canvas.png" alt="Chrome Canvas visual pinning on a live workspace tab next to the bound devhq Side Panel showing the Tasks thread, cropped pin screenshot, Claude reply, and folded agent plan" width="100%" />
</p>

- **Visual UI Pinning (`Alt+Shift+P`):** Click any element, `Shift+Click` a group, or drag a freeform region inside a closed Shadow DOM overlay. `devhq` crops a screenshot thumbnail, attaches passive console/network errors from the page, and files a **Task** under that workspace's Ticket.
- **Automatic URL → Workspace → Agent Binding (`Alt+Shift+D`):** Opening a workspace URL binds Chrome's Side Panel to that branch's **Tasks**, live **`xterm.js` Terminal** (with a clickable read-only **File Drawer**), and **Sea** fleet overview. If the bound agent is blocked on a prompt, new pins queue safely; once you approve or answer the prompt, click **Send** to deliver queued notes.
- **Guarded CDP Browser Driving:** Agents can inspect accessibility trees (`e1..eN`), click, type, press keys, and read console/network diagnostics via `devhq mcp` or `devhq chrome`. Non-local websites require explicit per-tab opt-in, payment/card inputs are refused on both `browser_type` and `browser_press`, and pressing **`Esc`** detaches `chrome.debugger` immediately.

> **Herdr Core vs. `tmux`:** Live embedded `xterm.js` terminals, inline blocked-prompt approval, and Chrome Canvas pin-to-agent delivery require **[Herdr Core (`hc`)](https://github.com/herdrdev/herdr-core)**. Without `hc`, `devhq start` falls back to local `tmux` sessions cleanly, without live Deck terminal streaming or Chrome pin delivery.

See [docs/chrome-extension.md](docs/chrome-extension.md) for setup, remote LAN configuration, and the extension security boundary.

---

## Quickstart

### Prerequisites

| Requirement | Needed for | Notes |
| --- | --- | --- |
| **Linux or macOS** | Core | Isolated worktrees, service process groups, and local Deck server |
| **Git** `>= 2.30` | Core | Per-ticket worktrees; workspace creation expects a reachable `origin` remote and a pushed base branch |
| **[Bun](https://bun.sh)** `>= 1.4.3` | Core | Runtime for CLI, SQLite ledger, web Deck, and tests |
| **Perl** | Services (`devhq svc`) | Preinstalled on macOS and Debian/Ubuntu; powers the unbuffered service log writer |
| **Coding-agent CLI** | Launching agents | At least one installed & authenticated CLI (`claude` default, `codex`, `agy`, or `pi`) |
| **[Herdr Core (`hc`)](https://github.com/herdrdev/herdr-core)** or **`tmux`** | Launching agents | **`hc`** ([herdr.dev](https://herdr.dev)) enables live `xterm.js` terminals, blocked-prompt approvals, and Chrome pin delivery; **`tmux`** is the local fallback without live Deck streaming or Chrome pin delivery |
| **Chrome / Chromium** | Optional (web apps) | Visual UI pinning, Side Panel, and CDP browser driving |
| **[Caddy](https://caddyserver.com)** | Optional | Automatic `https://<service>.<workspace>.dev.localhost` URLs & LAN previews (without Caddy, services answer on `http://127.0.0.1:<allocated-port>`) |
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

# 3. Bootstrap a git repository that has an `origin` remote and pushed base branch
#    (devhq init auto-detects web services with addressable: true and registers the repo;
#     if your repo already commits devhq.yaml, run `devhq projects add .` instead)
cd /path/to/your-project
devhq init
git add devhq.yaml && git commit -m "Add devhq.yaml" && git push

# 4. Create a ticket, launch an agent (defaults to `claude`; pass `--harness codex` for Codex),
#    and start workspace services deterministically
devhq ticket new "Sticky checkout summary" --status refined
devhq start --next                   # or: devhq start --next --harness codex
devhq workspace cd <branch>          # switch into the new workspace
devhq svc start --wait               # start services on isolated ports and wait for health
devhq svc urls                       # prints Caddy HTTPS URL + direct 127.0.0.1:<port>
```

### 2. Open the Deck

- If you enabled `systemd --user` (`devhq.service`) during `./install.sh` on Linux, the Deck is **already running** — open `http://127.0.0.1:8558` in your browser (check status with `devhq serve status`).
- Otherwise (macOS, or if you declined the systemd unit), start it in a terminal and open `http://127.0.0.1:8558`:

```bash
devhq serve
```

### 3. Connect the Chrome Canvas Extension (60 Seconds)

Requires a running app (step 1 above) and **[Herdr Core (`hc`)](https://github.com/herdrdev/herdr-core)** for live Side Panel terminal streaming and pin delivery:

1. Open `http://127.0.0.1:8558/settings/chrome` and click **Download Extension (.zip)** (or load `extension/dist/` directly after `bun run ext:build`).
2. Unzip into a stable folder, open `chrome://extensions`, enable **Developer mode**, and click **Load unpacked**.
3. Open the **devhq** Side Panel (`Alt+Shift+D`), paste your Host (`127.0.0.1`) and token (`devhq chrome token`), and click **Save & Connect**.
4. Open your workspace's running URL (`devhq svc urls`, or click **Open workspace in Chrome** on the Ticket page) and press `Alt+Shift+P` to drop your first pin.

---

## The Deck, Chart & Fleet

`devhq serve` serves server-rendered HTML with Server-Sent Events (SSE) live region updates, self-hosted assets (zero external network fetches), and full progressive enhancement. The UI uses light nautical labels (`Deck`, `Chart`, `Fleet`, `Fuel`, `Tidy`) for quick scanning:

### Deck (`/`) — Attention First, Active Runs Below
Shown at the top of this page:
- **Status Rail & Fuel:** Live waiting count, active runs, `+N shipped today`, and compact harness **Fuel** usage gauges (read from local CLI caches for Claude Code and Codex, and `agy usage --json` for Antigravity).
- **Waiting Watch:** Blocked permission prompts and questions with **inline approval buttons** (when using `hc`), crashed services, PR reviews, and finished runs — plus a quiet **Tidy** fold for merged worktrees and agent-filed inbox items.
- **Active Runs & Projects:** Live agent cards (harness, turn count, active ticket) and per-project progress cards.

### Chart (`/chart`) — Ticket Board
<p align="center">
  <img src="docs/assets/chart-board.png" alt="devhq Chart Kanban board showing project filters, saved views, PR badges, task counts, and active run indicators" width="100%" />
</p>

URL-addressable filters, sorts, and groupings with saved views, inline title edits, drag ranking, dependency badges (`waits on acme-107`), PR links, and live run indicators.

### Ticket View (`/t/:slug`) — Live Terminal + Task Board
<p align="center">
  <img src="docs/assets/ticket-control-room.png" alt="devhq Ticket page showing inline status controls, live embedded terminal, human Chrome pins, and service actions" width="100%" />
</p>

Every ticket has a dedicated page combining inline fields (with optimistic concurrency checks), an auto-connected embedded **`xterm.js`** terminal (with `hc`), a **Task Board** (human Chrome pins and screenshots first; the agent's checklist folded underneath), **Start/Stop Services**, and **Open workspace in Chrome**.

### Fleet (`/fleet`) — Usage Windows, Memory Gate & Connected Machines
<p align="center">
  <img src="docs/assets/fleet-settings.png" alt="devhq Fleet view showing Claude and Codex usage windows, host memory capacity, agent launcher, and connected machines" width="100%" />
</p>

Compare 5-hour and 7-day harness usage windows side by side, monitor host free-memory headroom (`min_free_memory_mb`), launch agents against the ready queue, and browse connected Herdr machines.

---

## Configuration, Multi-Harness Support & Architecture

Place `devhq.yaml` at your repo root (generated by `devhq init`; see [devhq.yaml.example](devhq.yaml.example)):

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
      http: /health
      timeout: 15s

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

### Multi-Harness Support & Agent Tools

| Harness | Launch (`hc` / `tmux`) | Workspace MCP Tools | Session Resume | Usage Gauge | Transcript Reader |
| --- | :---: | :---: | :---: | :---: | :---: |
| **Claude Code** (`claude`) | Yes | Yes (`--mcp-config`) | Yes (`SessionStart` hook) | Yes (local `~/.claude.json`) | Yes (+ Remote Control) |
| **Codex CLI** (`codex`) | Yes | Yes (`-c mcp_servers`) | Yes (`SessionStart` hook) | Yes (local `~/.codex/sessions`) | Yes |
| **Antigravity** (`agy`) | Yes | Via `devhq` CLI parity | — | Yes (`agy usage --json`) | — |
| **pi** (`pi`) | Yes | Via `devhq` CLI parity | — | — | — |

`devhq mcp <workspace-dir>` exposes four tool groups over stdio (with 1:1 `devhq` CLI parity for harnesses without MCP): **Tickets** (`ticket_*`), **Tasks** (`task_*`), **Services** (`service_*`), and **Browser** (`browser_*` CDP & Canvas actions). Bundled workflow skills in `skills/` add cross-model adversarial review (`review`), pre-PR self-review (`self-review`), and automated PR screenshot/GIF attachment (`pr-media`).

---

## Local-First Security & Maintenance

- **Local storage, no telemetry:** Structured records live in `~/.devhq/devhq.db` alongside ticket images and Chrome capture attachments under `~/.devhq/`.
- **Zero silent migrations:** Upgrades require explicit `devhq db backup` → `devhq db rehearse` → `devhq db migrate`.
- **Loopback by default:** Binds `127.0.0.1:8558` unless you configure `serve_host` in `~/.devhq/config.yaml` (or pass `--host` on the CLI), with optional QR device pairing (`devhq pair`).
- **Hardened HTTP & Extension bridge:** Strict Content Security Policy (CSP), `Host` + `Origin` CSRF guards, `chmod 0600` bearer token, pinned extension origin, confined read-only file previews (`preview_roots: []` by default, canonicalized against `HOME`, unconditional `403` on `.env`/keys/`.ssh`), and signed 10-second double-press confirmation tokens for destructive actions. Read [SECURITY.md](SECURITY.md) for the full threat model.
- **Upgrades & Uninstall:** `./install.sh` symlinks `~/.local/bin/devhq` into your checkout; run `devhq upgrade` to pull and rebuild (pending DB migrations pause service restart until you run `db migrate`). After an extension update, overwrite your unpacked folder in place and click **Reload** in the Side Panel. Run `./uninstall.sh` to remove the symlink and shell wrapper while keeping `~/.devhq/` (pass `--purge` to delete data too).

---

## Documentation

| Guide | What it covers |
| --- | --- |
| [docs/architecture.md](docs/architecture.md) | 5-primitive SQLite schema, worktree/port lifecycle, terminal backends, Deck internals |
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
