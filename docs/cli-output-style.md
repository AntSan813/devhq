# CLI output style

This is the standard for what every devhq command's terminal output should
look like. Voice rules + visual layout + helper functions, all in one
place, so future commands stay consistent without re-litigating format.

## Two surface types, two patterns

devhq commands fall into two buckets:

1. **Mutating commands** — anything that changes state. `init`,
   `ws create`, `ws cleanup`, `svc start`, `svc stop`, `ticket new`,
   `ticket status`, `daemon start`, etc. These get four-block expanded
   output.
2. **Read-only commands** — pure data displays. `ws list`, `svc ps`,
   `ticket view`, `daemon status`, `svc logs`, `svc urls`, etc. These
   stay terse — the data is the output. They do *not* get a "What's
   next" footer (with one exception: `ws status`, see below).

**Errors** follow the same format regardless of which surface they came
from — every `DevhqError` thrown anywhere gets the three-block error
treatment if it has structured `detail`.

## Mutating success — four blocks

```
✓ <verb done>

  <key>     <value>
  <key>     <value>
  ...

What's next:
  <1–4 sentence narrative paragraph, second person, present tense.>

Try it:
  # <description>
  <command>

  # <description>
  <command>
```

### Block 1 — Headline (`success("verb done")`)

A single line. Past tense, short. "Workspace ready", "Initialized
my-app", "Services started", "Ticket devhq-2 deleted". Use the
existing `success()` helper from `src/ui.ts`.

### Block 2 — Facts (`keyValue([...])`)

Aligned key/value pairs of what just happened. Already-present
helper. Skip if there are no facts worth surfacing — most mutating
commands have at least 2–3 (branch, path, ports, slug, etc.).

### Block 3 — What's next (`whatsNext(narrative, commands)`)

A short paragraph (1–4 sentences) describing the natural next move.
This is the teaching block — it's what makes a new user understand
where they are in the loop instead of just unblocked.

### Block 4 — Try it (folded into `whatsNext()`)

Copy-pasteable commands. Each command appears as two lines:

```
  # description
  command
```

Descriptions live on a `#`-prefixed comment line above the command.
Commands have no `$` prefix — triple-click selects only the command.
A blank line separates groups so the reader can scan.

## Mutating errors — three blocks

```
✗ <terse what>

  <1–2 sentence why — explains the underlying constraint.>

  → <single concrete fix command or action.>
```

Render with `renderDevhqError(err)` (called automatically from
`src/index.ts`'s catch block). At every `throw new DevhqError(...)`
site, pass the `detail: { why, hint }` object. Don't hand-format
multi-line strings into the message field.

### Headline — terse what

The first line, prefixed with ✗ via `error(msg)`. Keep it short — a
fact, not a sentence. "No devhq.yaml in this directory.",
"Workspace not found: feature-x.", "Caddy is not installed."

### Why — one to two sentences

Explains the underlying constraint. Why does this rule exist?
Update the user's mental model so the same problem doesn't bite
again. Example:

> devhq.yaml tells devhq about your services, ports, and where
> workspaces live. Without one, there's nothing to manage.

Always present except for trivial usage errors ("Unknown subcommand:
foo"), where it would be noise.

### Fix — one concrete action

Always concrete. A command, a file path to edit, a flag to add.

> Run `devhq init` here to auto-detect services and scaffold one.
> Edit /home/me/proj/devhq.yaml and add a top-level project.name field.

Prefixed with `→` (handled automatically by `renderDevhqError`).

## Read-only commands

Print the data and stop. No narrative footer. Errors raised from
read-only commands still adopt the three-block error format.

### Exception: `ws status`

`ws status` is read-only but its purpose is "what needs attention",
so it may emit a single trailing **"Suggested actions:"** line when
there's something concrete to recommend (e.g. "3 workspaces have
conflicts → `devhq ws sync`"). Keep it to one line; if there's
nothing concrete, omit it entirely.

## Voice rules

- **Second person, present tense.** "Drop into the workspace…", not
  "The user should drop into the workspace…" or "I dropped you into
  the workspace…".
- **1–4 sentences** per narrative. No headers inside the narrative.
- **Don't restate the headline.** "✓ Workspace ready" → narrative
  doesn't say "the workspace was created."
- **Mention Claude as a scoping AND coding partner** where it's
  relevant. Claude can help draft tickets, refine descriptions, and
  pair on the code itself — surface all three uses, not just "pair
  to write code".
- **Commands use either user-fillable placeholders** (`<branch>`,
  `<title>`) or substituted runtime values (`{slug}`, the actual
  branch name) where deterministic.
- **Use `→` for the fix in errors. Use `#` (dimmed) for descriptions
  in `Try it:` blocks.** Never mix conventions.

## Helpers (in `src/ui.ts`)

| Helper | Purpose |
| --- | --- |
| `success(msg)` | Mutating-success headline. |
| `error(msg)` | Mutating-error headline (used internally by `renderDevhqError`). |
| `keyValue([[k, v], ...])` | The facts block. |
| `whatsNext(narrative, commands)` | What's-next + Try it (combined). |
| `wrap(text, { width, indent })` | Word-wrap a paragraph at fixed width with leading indent. Used by `whatsNext` and `renderDevhqError`. |
| `renderDevhqError(err)` | Format a `DevhqError` with `detail.why` and `detail.hint`. Called once from `src/index.ts`. |

Direct callers of `nextSteps()` exist for now; new code should use
`whatsNext()` instead. The audit's final ticket (T6) deletes
`nextSteps()` if it ends up with no remaining callers.

## Throwing errors with structured detail

```ts
throw new DevhqError(
  "No devhq.yaml in this directory or any parent.",
  "CONFIG_NOT_FOUND",
  {
    why:
      "devhq.yaml tells devhq about your services, ports, and where " +
      "workspaces live. Without one, there's nothing to manage.",
    hint:
      "Run `devhq init` here to auto-detect services and scaffold one.",
  },
);
```

`why` and `hint` are both optional. Trivial usage errors (e.g.
"Unknown subcommand: foo") may omit both. Most user-facing errors
benefit from at least a `hint`.

## Out of scope (deliberately not handled)

- `--json` / structured output — separate concern, separate audit.
- `--quiet` / `--verbose` flags — every mutating command expands by
  design. If verbosity becomes a problem in daily use, revisit.
- First-run state tracking — no `~/.devhq/seen.json`. Output is the
  same the 1st time and the 100th time.
- Theming / palette overrides beyond the existing `isTTY` color gate.
- Internationalization, telemetry.
- Read-only commands' success bodies.
- Pass-through commands (`claude`, `cd`, `completion <shell>`).
- Dashboard UI strings (separate surface in `src/server/static.ts`).
