import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";

setDefaultTimeout(20_000);
import { cleanupTmpDirs } from "./helpers";
import { makeRepoFixture, MINIMAL_YAML, setupE2E, stripAnsi } from "./e2e-helpers";

afterEach(() => cleanupTmpDirs());

/**
 * v1's `devhq ticket new|edit|status|dep` as he reads them: every line each
 * prints, its status follow-ups among them, and its refusals. The text was
 * recorded from the commands as they were before they ran on the verb table
 * (S4-B), so the move to it changes none of it.
 */
function transcript(): string {
  const e = setupE2E();
  const repo = makeRepoFixture(e.home, "myapp", { yaml: MINIMAL_YAML });
  const out: string[] = [];
  const step = (args: string[], env: Record<string, string> = {}) => {
    const r = e.run(args, { cwd: repo, env, input: "" });
    out.push(`$ devhq ${args.join(" ")}`, `[exit ${r.status}]`, stripAnsi(r.stdout).trimEnd(), "[stderr]", stripAnsi(r.stderr).trimEnd(), "");
  };
  step(["ticket", "new", "auth flow"]);
  step(["ticket", "new", "write the docs", "--description", "the overview"]);
  for (const status of ["refined", "in_progress", "blocked", "in_review", "done", "archived", "inbox"]) step(["ticket", "status", "devhq-1", status]);
  step(["ticket", "status", "devhq-1", "inbox"]);
  step(["ticket", "status", "devhq-1", "bogus"]);
  step(["ticket", "status", "devhq-99", "done"]);
  step(["ticket", "edit", "devhq-1"], { EDITOR: "perl -pi -e s/auth/login/", VISUAL: "" });
  step(["ticket", "edit", "devhq-1"], { EDITOR: "true", VISUAL: "" });
  step(["ticket", "dep", "add", "devhq-1", "--on", "devhq-2"]);
  step(["ticket", "dep", "add", "devhq-2", "--on", "devhq-1"]);
  step(["ticket", "dep", "add", "devhq-1", "--on", "devhq-1"]);
  step(["ticket", "dep", "rm", "devhq-1", "--on", "devhq-2"]);
  step(["ticket", "deps", "add", "devhq-2", "--on", "devhq-1"]);
  step(["ticket", "dep", "remove", "devhq-2", "--on", "devhq-1"]);
  step(["ticket", "dep", "list", "devhq-1"]);
  return out.join("\n");
}

const BEFORE = `$ devhq ticket new auth flow
[exit 0]
✓ Created devhq-1 — auth flow
  project: e2e-app
  status:  inbox

What's next:
  devhq-1 sits in the inbox. Refine it (description, links, scope) or
  jump straight into building. Claude is happy to draft refinement
  notes if you give it a slug to work from.

Try it:
  # refine details
  devhq ticket edit devhq-1

  # build it now
  devhq workspace create <branch> --ticket devhq-1

  # have Claude scope or build
  devhq claude <branch>

  # see it with the others
  devhq ticket list
[stderr]


$ devhq ticket new write the docs --description the overview
[exit 0]
✓ Created devhq-2 — write the docs
  project: e2e-app
  status:  inbox

What's next:
  devhq-2 sits in the inbox. Refine it (description, links, scope) or
  jump straight into building. Claude is happy to draft refinement
  notes if you give it a slug to work from.

Try it:
  # refine details
  devhq ticket edit devhq-2

  # build it now
  devhq workspace create <branch> --ticket devhq-2

  # have Claude scope or build
  devhq claude <branch>

  # see it with the others
  devhq ticket list
[stderr]


$ devhq ticket status devhq-1 refined
[exit 0]
✓ devhq-1: inbox → refined

What's next:
  devhq-1 is refined and ready to pick up. Spawn a workspace when you
  start work.

Try it:
  # spawn a workspace
  devhq workspace create <branch> --ticket devhq-1

  # review the scope
  devhq ticket view devhq-1
[stderr]


$ devhq ticket status devhq-1 in_progress
[exit 0]
✓ devhq-1: refined → in_progress

What's next:
  devhq-1 is now in progress. If you haven't already, spawn a
  workspace for it so the work is isolated and trackable.

Try it:
  # spawn a workspace
  devhq workspace create <branch> --ticket devhq-1

  # start building
  devhq claude <branch>
[stderr]


$ devhq ticket status devhq-1 blocked
[exit 0]
✓ devhq-1: in_progress → blocked

What's next:
  devhq-1 is blocked. Note the blocker in the description, then pick
  up something unblocked while you wait.

Try it:
  # record the blocker
  devhq ticket edit devhq-1

  # find unblocked tickets
  devhq ticket list --status refined
[stderr]


$ devhq ticket status devhq-1 in_review
[exit 0]
✓ devhq-1: blocked → in_review

What's next:
  devhq-1 is in review. Share the workspace URL or open a PR; flip to
  done once it lands.

Try it:
  # grab a shareable URL
  devhq svc urls

  # mark done after merge
  devhq ticket status devhq-1 done
[stderr]


$ devhq ticket status devhq-1 done
[exit 0]
✓ devhq-1: in_review → done

What's next:
  devhq-1 is done. Retire its workspace when you're ready, then
  archive the ticket to clear it from the Chart.

Try it:
  # retire the workspace
  devhq workspace cleanup <branch>

  # archive the ticket
  devhq ticket status devhq-1 archived
[stderr]


$ devhq ticket status devhq-1 archived
[exit 0]
✓ devhq-1: done → archived

What's next:
  devhq-1 is archived. It's out of the active flow but still
  searchable; restore it via status if you need to.

Try it:
  # see archived tickets
  devhq ticket list --status archived

  # restore to active flow
  devhq ticket status devhq-1 refined
[stderr]


$ devhq ticket status devhq-1 inbox
[exit 0]
✓ devhq-1: archived → inbox

What's next:
  devhq-1 is back in the inbox. Re-scope it (or hand to Claude) when
  you're ready to refine again.

Try it:
  # edit description
  devhq ticket edit devhq-1

  # see it with the others
  devhq ticket list
[stderr]


$ devhq ticket status devhq-1 inbox
[exit 0]
→ devhq-1 is already inbox
[stderr]


$ devhq ticket status devhq-1 bogus
[exit 1]

  Status is the ticket's place on its route; only the seven canonical
  values are accepted.

  → Valid statuses: inbox, refined, in_progress, blocked, in_review, done, archived.
[stderr]
✗ Invalid status: bogus.

$ devhq ticket status devhq-99 done
[exit 1]

  → Run 'devhq ticket list' to see available slugs (use --all to span all projects).
[stderr]
✗ No ticket with slug "devhq-99".

$ devhq ticket edit devhq-1
[exit 0]
✓ Updated devhq-1

What's next:
  devhq-1 is updated. Move it forward when you're ready, or jump
  straight into building.

Try it:
  # review changes
  devhq ticket view devhq-1

  # transition status
  devhq ticket status devhq-1 <status>

  # spawn a workspace
  devhq workspace create <branch> --ticket devhq-1
[stderr]


$ devhq ticket edit devhq-1
[exit 0]
→ No changes.
[stderr]


$ devhq ticket dep add devhq-1 --on devhq-2
[exit 0]
✓ devhq-1 now depends on devhq-2

What's next:
  Dependencies feed epic rollups and board grouping (not tmux layout).

Try it:
  # review the dependency graph
  devhq ticket dep list devhq-1
[stderr]


$ devhq ticket dep add devhq-2 --on devhq-1
[exit 1]

[stderr]
✗ Adding this dependency would create a cycle (#1 already depends on #2).

$ devhq ticket dep add devhq-1 --on devhq-1
[exit 1]

[stderr]
✗ A ticket can't depend on itself.

$ devhq ticket dep rm devhq-1 --on devhq-2
[exit 0]
✓ devhq-1 no longer depends on devhq-2
[stderr]


$ devhq ticket deps add devhq-2 --on devhq-1
[exit 0]
✓ devhq-2 now depends on devhq-1

What's next:
  Dependencies feed epic rollups and board grouping (not tmux layout).

Try it:
  # review the dependency graph
  devhq ticket dep list devhq-2
[stderr]


$ devhq ticket dep remove devhq-2 --on devhq-1
[exit 0]
✓ devhq-2 no longer depends on devhq-1
[stderr]


$ devhq ticket dep list devhq-1
[exit 0]

→ devhq-1 — login flow


Depends on (prerequisites)
  (none)

Blocks (tickets that depend on this)
  (none)
[stderr]

`;

describe("v1's ticket commands keep their text (S4-B)", () => {
  test("new, status (every follow-up), edit, dep add and rm, and their refusals", () => {
    expect(transcript()).toBe(BEFORE);
  });
});
