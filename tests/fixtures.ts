import { Database } from "bun:sqlite";
import { join } from "path";
import { applyMigrations } from "./db-test-helpers";

/**
 * A database as v1 (schema 0009) leaves it after a few weeks of real use:
 * several projects (one archived), workspaces with ports and linked tickets,
 * tickets with transition history and dependencies, PRs with reviews, and
 * agents in every state. Built with plain SQL against the v1 schema, so it
 * holds exactly what v1 writes and nothing v2 adds.
 */

export const V1_SCHEMA = 9;

export interface V1Fixture {
  path: string;
  /** Root the fixture's repo and workspace paths live under (nothing is created there). */
  root: string;
  workspaces: { dir: string; project: string; branch: string; repo: string }[];
  /** Expected row counts, by table. */
  counts: Record<string, number>;
}

const DAY = 86_400_000;
const T0 = Date.UTC(2026, 9, 1); // 2026-10-01, the fixture's "first day"

const PROJECTS = [
  { name: "devhq", archived: false },
  { name: "hearth", archived: false },
  { name: "storefront", archived: false },
  { name: "quant-lab", archived: false },
  { name: "old-blog", archived: true },
];

const WORKSPACES = [
  { project: "devhq", branch: "cli-improvements", ticket: 1, ports: { ui: 30001 } },
  { project: "devhq", branch: "agent-status", ticket: 3, ports: { ui: 30002 } },
  { project: "hearth", branch: "meal-planner-dnd", ticket: 6, ports: { web: 30010, api: 30011 } },
  { project: "hearth", branch: "fix-recurring-tz", ticket: null, ports: { web: 30012, api: 30013 } },
  { project: "storefront", branch: "subscription-checkout", ticket: 11, ports: null },
  { project: "quant-lab", branch: "polars-port", ticket: 15, ports: null },
];

// [project, title, status path]: every ticket walks its path from inbox.
const TICKETS: [string, string, string[]][] = [
  ["devhq", "Strict flag parsing", ["inbox", "refined", "in_progress"]],
  ["devhq", "Port bug across workspaces", ["inbox", "in_progress", "in_review", "done"]],
  ["devhq", "Agent status follows hooks", ["inbox", "in_progress", "blocked", "in_progress"]],
  ["devhq", "Doctor command", ["inbox"]],
  ["devhq", "Old dashboard theme", ["inbox", "archived"]],
  ["hearth", "Drag and drop meal planner", ["inbox", "refined", "in_progress"]],
  ["hearth", "Recurring events across DST", ["inbox", "in_progress", "in_review"]],
  ["hearth", "Push notifications", ["inbox", "in_progress", "done"]],
  ["hearth", "Shopping list export", ["inbox", "refined"]],
  ["storefront", "Gift cards", ["inbox"]],
  ["storefront", "Subscription checkout", ["inbox", "refined", "in_progress", "in_review"]],
  ["storefront", "Roast date badge", ["inbox", "in_progress", "done"]],
  ["storefront", "Tax by region", ["inbox", "blocked"]],
  ["quant-lab", "Backtest cache", ["inbox", "done"]],
  ["quant-lab", "Port pandas pipeline to polars", ["inbox", "in_progress"]],
  ["old-blog", "Migrate to static site", ["inbox", "archived"]],
];

// [ticket, depends on]
const DEPENDENCIES: [number, number][] = [
  [1, 4],
  [3, 2],
  [6, 9],
  [11, 13],
];

const PRS = [
  { project: "devhq", number: 41, branch: "port-bug", state: "MERGED", ticket: 2 },
  { project: "devhq", number: 44, branch: "agent-status", state: "OPEN", ticket: 3 },
  { project: "hearth", number: 7, branch: "fix-recurring-tz", state: "OPEN", ticket: 7 },
  { project: "storefront", number: 19, branch: "subscription-checkout", state: "OPEN", ticket: 11 },
  { project: "storefront", number: 12, branch: "roast-date-badge", state: "CLOSED", ticket: null },
];

// [pr index, author, state, acknowledged]
// [pr index, author, state, acked, id as v1 stored it]. v1 stored gh's node
// id (a string, kept as TEXT in the INTEGER column), or 0 when gh gave none.
const REVIEWS: [number, string, string, boolean, string | 0][] = [
  [0, "reviewer-a", "APPROVED", true, "PRR_kwDOFixture000001"],
  [1, "reviewer-a", "CHANGES_REQUESTED", true, "PRR_kwDOFixture000002"],
  [1, "reviewer-b", "COMMENTED", false, "PRR_kwDOFixture000003"],
  [2, "reviewer-b", "COMMENTED", false, "PRR_kwDOFixture000004"],
  [3, "reviewer-a", "APPROVED", false, "PRR_kwDOFixture000005"],
  [3, "copilot", "COMMENTED", true, 0],
];

// [ticket, project, branch, status, runner, ended]. v1 (c0ad0dd) set ended_at
// on needs_attention too, though the agent was still up; and an agent's
// workspace may have been cleaned up since (hearth/push-notifs).
const AGENTS: [number, string, string, string, string, boolean][] = [
  [1, "devhq", "cli-improvements", "completed", "claude", true],
  [3, "devhq", "agent-status", "running", "claude", false],
  [6, "hearth", "meal-planner-dnd", "needs_attention", "codex", false],
  [11, "storefront", "subscription-checkout", "running", "claude", false],
  [15, "quant-lab", "polars-port", "stopped", "codex", true],
  [8, "hearth", "push-notifs", "failed", "claude", true],
  [7, "hearth", "fix-recurring-tz", "needs_attention", "claude", true],
];

/**
 * Build the fixture at `path` (a new file). The database is left in WAL mode,
 * as v1 leaves it, and closed cleanly.
 */
export function buildV1Database(path: string, root = "/fixture"): V1Fixture {
  applyMigrations(path, V1_SCHEMA);
  const db = new Database(path);
  db.exec("PRAGMA foreign_keys = ON");
  db.exec("PRAGMA journal_mode = WAL");

  const repoOf = (project: string) => join(root, "projects", project);
  const dirOf = (project: string, branch: string) => join(root, "workspaces", project, branch);
  let transitions = 0;
  let events = 0;
  const event = (kind: string, at: number, project: string | null, ref: string | null) => {
    db.run("INSERT INTO events (kind, at, project, ref) VALUES (?, ?, ?, ?)", [kind, at, project, ref]);
    events++;
  };

  db.transaction(() => {
    PROJECTS.forEach((p, i) => {
      const at = T0 + i * DAY;
      db.run("INSERT INTO projects (name, repo, created_at, archived_at) VALUES (?, ?, ?, ?)", [
        p.name,
        repoOf(p.name),
        at,
        p.archived ? at + 20 * DAY : null,
      ]);
      event("project_added", at, p.name, null);
      if (p.archived) event("project_archived", at + 20 * DAY, p.name, null);
    });

    TICKETS.forEach(([project, title, path], i) => {
      const id = i + 1;
      const createdAt = T0 + (i + 2) * DAY;
      const steps = path.map((status, s) => ({ status, at: createdAt + s * DAY / 2 }));
      const last = steps[steps.length - 1];
      db.run(
        `INSERT INTO tickets (id, slug, project, title, description, status, blocked_reason,
           created_at, updated_at, technical_details, requirements, story, assignee, is_epic)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          id,
          `${project}-${id}`,
          project,
          title,
          `Overview of ${title.toLowerCase()}.`,
          last.status,
          last.status === "blocked" ? "Waiting on an upstream fix" : null,
          createdAt,
          last.at,
          id % 3 === 0 ? "Touches src/core and the API." : "",
          id % 2 === 0 ? "- works offline\n- has tests" : "",
          "",
          id % 4 === 0 ? "acme" : null,
          0,
        ],
      );
      steps.forEach((step, s) => {
        db.run(
          "INSERT INTO ticket_status_transitions (ticket_id, from_status, to_status, at) VALUES (?, ?, ?, ?)",
          [id, s === 0 ? null : steps[s - 1].status, step.status, step.at],
        );
        transitions++;
      });
    });

    for (const [ticket, dependsOn] of DEPENDENCIES) {
      db.run("INSERT INTO ticket_dependencies (ticket_id, depends_on_id, created_at) VALUES (?, ?, ?)", [
        ticket,
        dependsOn,
        T0 + 20 * DAY,
      ]);
    }

    WORKSPACES.forEach((w, i) => {
      const at = T0 + (10 + i) * DAY;
      const dir = dirOf(w.project, w.branch);
      db.run(
        `INSERT INTO workspaces (dir, project, branch, idx, created_at, ticket_id, slug, ports_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          dir,
          w.project,
          w.branch,
          WORKSPACES.slice(0, i).filter((o) => o.project === w.project).length + 1,
          new Date(at).toISOString(),
          w.ticket,
          w.branch,
          w.ports ? JSON.stringify(w.ports) : null,
        ],
      );
      event("workspace_created", at, w.project, dir);
    });
    // A workspace that was created and cleaned up: its events stay, its row is gone.
    event("workspace_created", T0 + 5 * DAY, "hearth", dirOf("hearth", "push-notifs"));
    event("workspace_cleaned", T0 + 9 * DAY, "hearth", dirOf("hearth", "push-notifs"));

    PRS.forEach((pr, i) => {
      db.run(
        `INSERT INTO pull_requests (id, project, number, head_branch, title, state, is_draft, url, ticket_id, last_synced_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          i + 1,
          pr.project,
          pr.number,
          pr.branch,
          `PR ${pr.number}`,
          pr.state,
          0,
          `https://github.com/example/${pr.project}/pull/${pr.number}`,
          pr.ticket,
          T0 + 30 * DAY,
        ],
      );
    });

    REVIEWS.forEach(([pr, author, state, acked, ghId], i) => {
      const at = T0 + (25 + i) * DAY;
      db.run(
        `INSERT INTO pr_reviews (pull_request_id, gh_review_id, author, state, body, submitted_at, acknowledged_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [pr + 1, ghId, author, state, `${state.toLowerCase()} from ${author}`, at, acked ? at + DAY : null],
      );
    });

    AGENTS.forEach(([ticket, project, branch, status, runner, ended], i) => {
      const at = T0 + (26 + i) * DAY;
      db.run(
        `INSERT INTO agents (ticket_id, workspace_dir, project, tmux_session, tmux_window, claude_session,
           status, started_at, ended_at, last_event_at, last_event_kind, last_event_text, runner)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          ticket,
          dirOf(project, branch),
          project,
          `devhq-${project}`,
          `${project}-${ticket}`,
          `00000000-0000-4000-8000-00000000000${i}`,
          status,
          at,
          ended ? at + DAY / 4 : null,
          at + DAY / 8,
          "stop",
          "Finished a step",
          runner,
        ],
      );
    });
  })();
  db.close();

  return {
    path,
    root,
    workspaces: WORKSPACES.map((w) => ({
      dir: dirOf(w.project, w.branch),
      project: w.project,
      branch: w.branch,
      repo: repoOf(w.project),
    })),
    counts: {
      projects: PROJECTS.length,
      workspaces: WORKSPACES.length,
      tickets: TICKETS.length,
      ticket_status_transitions: transitions,
      ticket_dependencies: DEPENDENCIES.length,
      events,
      pull_requests: PRS.length,
      pr_reviews: REVIEWS.length,
      agents: AGENTS.length,
    },
  };
}
