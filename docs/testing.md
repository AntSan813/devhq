# Testing & Local Development

`devhq` ships with a fast, fully isolated test suite built on `bun:test`. Every test runs against disposable temporary directories and deterministic stand-in executables — running the suite never touches your real `~/.devhq/devhq.db`, `~/.gitconfig`, Caddy daemon, GitHub account, or live coding agents.

## Running Checks

```bash
bun run typecheck       # TypeScript strict check across src/ and extension/src/
bun run ext:typecheck   # TypeScript strict check for extension/src/ only
bun run ext:build       # Bundle Chrome MV3 extension + licenses into extension/dist/
bun run test            # Full isolated test suite (bun test --timeout 20000)
bun test tests/launch.test.ts   # Run a single test file
bun test --watch        # Watch mode
```

`bun run test` passes `--timeout 20000` (alongside `bunfig.toml`'s `timeout = 20000`) so multi-subprocess git worktree and CLI (Command Line Interface) integration tests do not flake under CI (Continuous Integration) load.

## Test Isolation Architecture

Before any test file imports application code, `bunfig.toml` preloads three guard modules:

1. **`tests/home.ts`** — Redirects `HOME`, `DEVHQ_HOME`, and git global config to a fresh `/tmp/devhq-test-home-*` directory so no module can read or mutate your personal environment.
2. **`tests/setup.ts`** — Registers clean teardown hooks and wires stand-in paths.
3. **`tests/stall-guard.ts`** — Fails loudly if a subprocess test hangs unexpectedly.

Database tests additionally use `setDbPath()` / `resetDbPath()` and `setUserConfigPath()` / `resetUserConfigPath()` seams to guarantee per-test isolation.

## Deterministic Stand-Ins (`tests/standins/`)

Instead of mocking internal functions with brittle spies, integration tests run real CLI code against lightweight stand-in binaries placed first on `PATH`:

- `tests/standins/hc.ts` — Stateful fake Herdr Core (`hc`) server supporting terminals, labels, screens, machines, and event logs.
- `tests/standins/gh.ts` — Fake GitHub CLI (`gh`) and local HTTP (HyperText Transfer Protocol) attachment upload server.
- `tests/standins/` — Stand-ins for `claude`, `codex`, `pi`, `agy`, `tmux`, and `trufflehog` that record exact invoked arguments and environment variables.

## Seeding a Live Demo Deck

To inspect the web Deck visually in a real browser on Linux or macOS against realistic synthetic data (projects `roastery-web`, `ledger-api`, `docs-kit`, org `acme`, synthetic git worktrees, Tasks, and usage gauges) without touching your personal `~/.devhq` (prepend `tests/standins/bin` to `PATH` so stand-in `hc`/`gh` executables are used instead of real tools on your machine):

```bash
SCRATCH=$(mktemp -d)
PATH="$PWD/tests/standins/bin:$PATH" \
  HOME="$SCRATCH" DEVHQ_HOME="$SCRATCH" DEVHQ_STANDIN_DIR="$SCRATCH/standins" \
  bun scripts/seed-deck.ts busy

# Start the Deck against that scratch home on a separate port
PATH="$PWD/tests/standins/bin:$PATH" \
  HOME="$SCRATCH" DEVHQ_HOME="$SCRATCH" DEVHQ_STANDIN_DIR="$SCRATCH/standins" \
  bun run src/index.ts ui --port 18558
```

Available presets: `busy` (all Waiting card types, active boats, tasks, Tidy items), `clear` (calm-sea lighthouse), `quiet` (empty recent logbook), and `first` (fresh empty install).
