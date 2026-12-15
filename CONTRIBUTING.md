# Contributing to devhq

Thanks for helping make `devhq` sharper, faster, and more reliable.

## Prerequisites

- **OS:** Linux or macOS
- **Runtime:** [Bun](https://bun.sh) `>= 1.4.3` (older versions can stall subprocess calls)
- **Git:** `>= 2.30`
- **Perl:** Preinstalled on macOS and Debian/Ubuntu (required for the unbuffered service log writer in `src/core/process.ts`)
- **Optional:** [Herdr Core (`hc`)](https://github.com/herdrdev/herdr-core) or `tmux` (for launching local agents), `caddy` (for `*.dev.localhost` and LAN previews), Chrome/Chromium (for developing the Manifest Version 3 (MV3) extension)

## Local Setup

```bash
git clone https://github.com/AntSan813/devhq.git
cd devhq
bun install
bun run ext:build
```

## Verification Before Opening a Pull Request

Run all three checks locally before submitting changes:

```bash
bun run typecheck   # TypeScript strict check across src/ and extension/src/
bun run ext:build   # Bundle the Chrome MV3 extension + licenses into extension/dist/
bun run test        # Full isolated test suite (bun test --timeout 20000)
```

## Test Isolation & Stand-Ins

`bunfig.toml` preloads `tests/home.ts`, `tests/setup.ts`, and `tests/stall-guard.ts` before every test file:

- `HOME`, `DEVHQ_HOME`, and `.gitconfig` point at disposable `/tmp/devhq-test-home-*` directories so tests never touch your real `~/.devhq/devhq.db` or `~/.gitconfig`.
- External CLI (Command Line Interface) tools (`claude`, `codex`, `pi`, `agy`, `hc`, `gh`, `tmux`, `trufflehog`) are replaced with deterministic stand-in executables under `tests/standins/` — no live agent or network request leaves your machine.
- See [docs/testing.md](docs/testing.md) for details on writing new tests and running the scratch Control Room seeder (`scripts/seed-deck.ts`, works on both Linux and macOS).

## Architecture & Style Conventions

- **Zero frontend framework bloat:** The web Control Room (`src/web/`) renders server-side HTML (HyperText Markup Language) with Server-Sent Events (SSE) region patching and progressive enhancement — every form must work with JavaScript disabled.
- **CLI-first:** Every dashboard action maps to a verb in `src/core/verbs.ts` with a CLI equivalent and `--json` support.
- **No silent migrations:** Database schema changes go in numbered SQL (Structured Query Language) files under `src/db/migrations/` and are applied only through `devhq db migrate` (after `devhq db backup` and `devhq db rehearse`).
- **Keep dependencies minimal:** `devhq` ships with 5 runtime dependencies (`@xterm/xterm`, `@xterm/addon-fit`, `@xterm/addon-unicode11`, `js-yaml`, `uqr`). Justify any new runtime dependency clearly in your Pull Request (PR).
- **Zero external requests from the dashboard:** Fonts and scripts are self-hosted and enforced by a strict Content Security Policy (CSP).

## Pull Request Checklist

1. Keep PRs focused on one problem or feature.
2. Add or update unit/integration tests covering your changes.
3. Follow [docs/cli-output-style.md](docs/cli-output-style.md) for any new CLI commands or errors.
4. Run `bun run typecheck`, `bun run ext:build`, and `bun run test` and confirm all pass.
