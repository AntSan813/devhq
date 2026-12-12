import { getDb } from "./db";

export type StatsRange = "7d" | "30d" | "90d" | "all";

export interface StatsInput {
  range: StatsRange;
  project?: string;
  /** Override "now" for deterministic testing. Defaults to Date.now(). */
  now?: number;
}

export interface TimeInStateRow {
  status: string;
  p50_ms: number;
  p90_ms: number;
  count: number;
}

export interface StatusMixRow {
  status: string;
  count: number;
}

export interface StatsResponse {
  range: { from: number; to: number };
  totals: {
    tickets_created: number;
    tickets_done: number;
    workspaces_created: number;
    workspaces_cleaned: number;
    projects_added: number;
  };
  time_in_state: TimeInStateRow[];
  current_status_mix: StatusMixRow[];
}

const DAY_MS = 86_400_000;

function rangeBounds(range: StatsRange, now: number): { from: number; to: number } {
  if (range === "all") return { from: 0, to: now };
  const days = range === "7d" ? 7 : range === "30d" ? 30 : 90;
  const to = now;
  const from = now - (days - 1) * DAY_MS;
  const fromDay = new Date(from);
  fromDay.setUTCHours(0, 0, 0, 0);
  return { from: fromDay.getTime(), to };
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  if (sorted.length === 1) return sorted[0];
  const idx =
    p === 0.5
      ? Math.floor(p * sorted.length)
      : Math.max(0, Math.ceil(p * sorted.length) - 1);
  return sorted[Math.min(idx, sorted.length - 1)];
}

export function buildStats(input: StatsInput): StatsResponse {
  const now = input.now ?? Date.now();
  const { from, to } = rangeBounds(input.range, now);
  const projectFilter = input.project;
  const db = getDb();

  // ── totals ─────────────────────────────────────────────────────────────
  const ticketsCreated = (
    db
      .prepare(
        `SELECT COUNT(*) AS n FROM ticket_status_transitions tst
           JOIN tickets t ON t.id = tst.ticket_id
          WHERE tst.from_status IS NULL
            AND tst.at BETWEEN $from AND $to
            AND ($project IS NULL OR t.project = $project)`,
      )
      .get({ $from: from, $to: to, $project: projectFilter ?? null }) as { n: number }
  ).n;

  const ticketsDone = (
    db
      .prepare(
        `SELECT COUNT(*) AS n FROM ticket_status_transitions tst
           JOIN tickets t ON t.id = tst.ticket_id
          WHERE tst.to_status = 'done'
            AND tst.at BETWEEN $from AND $to
            AND ($project IS NULL OR t.project = $project)`,
      )
      .get({ $from: from, $to: to, $project: projectFilter ?? null }) as { n: number }
  ).n;

  const eventCount = (kind: string) =>
    (
      db
        .prepare(
          `SELECT COUNT(*) AS n FROM events
            WHERE kind = $kind
              AND at BETWEEN $from AND $to
              AND ($project IS NULL OR project = $project)`,
        )
        .get({
          $kind: kind,
          $from: from,
          $to: to,
          $project: projectFilter ?? null,
        }) as { n: number }
    ).n;

  const totals = {
    tickets_created: ticketsCreated,
    tickets_done: ticketsDone,
    workspaces_created: eventCount("workspace_created"),
    workspaces_cleaned: eventCount("workspace_cleaned"),
    projects_added: eventCount("project_added"),
  };

  // ── time_in_state ──────────────────────────────────────────────────────
  const ACTIVE_STATUSES = ["inbox", "refined", "in_progress", "blocked", "in_review"];
  const tisRows = db
    .prepare(
      `WITH ranked AS (
         SELECT tst.ticket_id, tst.to_status, tst.at,
                LEAD(tst.at) OVER (PARTITION BY tst.ticket_id ORDER BY tst.at) AS next_at
           FROM ticket_status_transitions tst
           JOIN tickets t ON t.id = tst.ticket_id
          WHERE ($project IS NULL OR t.project = $project)
       )
       SELECT to_status AS status,
              (COALESCE(next_at, $now) - at) AS duration_ms
         FROM ranked
        WHERE to_status IN ('inbox','refined','in_progress','blocked','in_review')`,
    )
    .all({ $project: projectFilter ?? null, $now: now }) as {
    status: string;
    duration_ms: number;
  }[];

  const byStatus = new Map<string, number[]>();
  for (const status of ACTIVE_STATUSES) byStatus.set(status, []);
  for (const r of tisRows) byStatus.get(r.status)!.push(r.duration_ms);
  const time_in_state: TimeInStateRow[] = [];
  for (const status of ACTIVE_STATUSES) {
    const arr = byStatus.get(status)!.slice().sort((a, b) => a - b);
    if (arr.length === 0) continue;
    time_in_state.push({
      status,
      p50_ms: percentile(arr, 0.5),
      p90_ms: percentile(arr, 0.9),
      count: arr.length,
    });
  }

  // ── current_status_mix ─────────────────────────────────────────────────
  const current_status_mix = db
    .prepare(`SELECT status, COUNT(*) AS count FROM tickets GROUP BY status`)
    .all() as StatusMixRow[];

  return {
    range: { from, to },
    totals,
    time_in_state,
    current_status_mix,
  };
}
