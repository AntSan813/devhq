/**
 * The Chart (ui-spec 2.2): every ticket's row, and a view of them (views.ts)
 * in groups, with his saved views and how many tickets each holds now.
 * Worked out from Facts and three more reads, pull requests, dependencies
 * and the Chrome threads the page hands in (pure, like needs.ts);
 * `readChartLedger` is the edge.
 *
 * A row carries what the old board could not (C1): the agent's state in
 * words, where it runs, or the workspace its work is under way in when no
 * agent shows, its threads, its pull request, why it is blocked, what it waits
 * on (C4), what is waiting on him about it, and which agent filed it
 * (tickets.filed_by). There is no risk grade (decision #35).
 */
import type { AnnotationThread } from "./chrome-protocol";
import { listDependencyEdges } from "./dependencies";
import type { Facts, TicketFact } from "./facts";
import { filingRun, isFiledByAgent } from "./filed-by";
import { lineStands } from "./merged";
import { ticketRef, waitingList, wordsOf, sessionRef, type Card, type SessionRef, type TicketRef } from "./needs";
import { getStoredPRs, isPullRequestUrl } from "./pr-sync";
import { emptyTally, tallyThread, type ThreadTally } from "./sea-snapshot";
import { workspaceTicket, type Session } from "./sessions";
import type { StateWord } from "./state-words";
import type { TicketStatus } from "./tickets";
import { applyView, countView, sameView, type View, type ViewGroupOf, type ViewSpec } from "./views";

export interface ChartPr {
  number: number;
  /** GitHub's address for it, only when it is one: a row's address came from a sync, and a page never sends him elsewhere. */
  url: string | null;
  /** GitHub's word: OPEN, MERGED, CLOSED. */
  state: string;
  draft: boolean;
}

/** What the Chart reads beyond Facts. */
export interface ChartLedger {
  /** Pull requests linked to a ticket. */
  prs: (Omit<ChartPr, "url"> & { url: string; ticket_id: number })[];
  /** "ticket_id depends on depends_on_id". */
  deps: { ticket_id: number; depends_on_id: number }[];
  /** Chrome annotation threads that aren't resolved (the bridge's thread store); absent where none were read (the CLI). */
  threads?: Pick<AnnotationThread, "ticketSlug" | "status">[];
}

export interface ChartRow {
  ticket: TicketRef;
  /** Where he dragged it (tickets.rank); null for one never moved. */
  rank: number | null;
  /** Why he marked it blocked, in his words, while it is. */
  blockedReason: string | null;
  /** Its prerequisites that aren't done (C4): shown, never acted on. */
  waitsOn: string[];
  /** The agent that filed it (C1): its run when known, and why, in its words. null for his. */
  filedBy: { run: number | null; reason: string | null } | null;
  /** The agent on it: a live run, or a session in its workspace. */
  agent: { session: SessionRef; word: StateWord } | null;
  /**
   * Its newest live workspace that isn't merged (sessions.ts
   * workspaceTicket): work under way with no agent devhq can see, such as
   * a subagent run outside Herdr. Shown only where `agent` is null.
   */
  workspace: { branch: string; dir: string; machine: string | null } | null;
  /** Its Chrome threads that aren't resolved; null for none. */
  threads: ThreadTally | null;
  pr: ChartPr | null;
  /** What waits on him about it (ui-spec 3). */
  cards: Card[];
  activityAt: number | null;
}

export interface ChartGroup {
  /** Stable across reads (views.ts): "status:in_review", "project:app", "all". */
  key: string;
  /** What the group is: its status or project; both null for a view grouped by nothing. */
  status: TicketStatus | null;
  project: string | null;
  /** The projects its tickets are in, by name. */
  projects: string[];
  rows: ChartRow[];
}

/** A saved view in the list, with how many tickets it holds now. */
export interface ListedView {
  view: View;
  count: number;
}

/** One project's quick-filter pill: how many tickets it holds under the view's other filters. */
export interface ProjectPill {
  project: string;
  count: number;
}

export interface Chart {
  /** The view drawn: its filters, grouping, sort, columns and kind. */
  spec: ViewSpec;
  /** The saved views, in his order. */
  views: ListedView[];
  /** Per-project counts under the view's other filters, for 1-click project pills: the most first. */
  projectPills: { total: number; items: ProjectPill[] };
  /** The saved view this is: the one its address named, else one with the same fields; null for a view not saved (C2). */
  saved: View | null;
  /** How many tickets the view holds. */
  count: number;
  /** Every ticket but the archived: none means there are no tickets yet. */
  total: number;
  /** The view's groups (C5): as it groups them in a table; a board is always by status, its columns in route order. */
  groups: ChartGroup[];
  /** His projects, by name: where a new ticket can go. */
  projects: string[];
  /** What every ticket's row holds, by name, for the filters to offer: their projects, their agents' machines. */
  held: { projects: string[]; machines: string[] };
}

/** What the Chart is asked to draw. */
export interface ChartAsk {
  spec: ViewSpec;
  /** Every saved view, in his order. */
  views: readonly View[];
  /** The saved view its address named (/chart/view/:id); its fields are `spec`. */
  savedId?: number | null;
  projects: readonly string[];
}

export function readChartLedger(threads?: ChartLedger["threads"]): ChartLedger {
  return {
    threads,
    prs: getStoredPRs()
      .filter((p) => p.ticket_id !== null)
      .map((p) => ({ ticket_id: p.ticket_id!, number: p.number, url: p.url, state: p.state, draft: p.is_draft })),
    deps: listDependencyEdges(),
  };
}

const latest = (values: readonly (number | null)[]): number | null =>
  values.reduce<number | null>((max, v) => (v === null ? max : max === null ? v : Math.max(max, v)), null);

/** Each ticket's threads that aren't resolved, tallied by its slug. */
function threadsBySlug(ledger: ChartLedger): Map<string, ThreadTally> {
  const out = new Map<string, ThreadTally>();
  for (const th of ledger.threads ?? []) {
    if (!th.ticketSlug || th.status === "resolved") continue;
    const tally = out.get(th.ticketSlug) ?? emptyTally();
    tallyThread(tally, th.status);
    out.set(th.ticketSlug, tally);
  }
  return out;
}

/** Each ticket's newest live workspace whose branch isn't merged (merged.ts lineStands) and whose folder isn't known gone, by ticket id. */
function workspacesByTicket(facts: Facts): Map<number, Facts["workspaces"][number]> {
  const out = new Map<number, Facts["workspaces"][number]>();
  const newestFirst = facts.workspaces.filter((w) => w.present !== false && !lineStands(w.readiness, w)).sort((a, b) => b.created_at.localeCompare(a.created_at));
  for (const ws of newestFirst) {
    const t = workspaceTicket(ws, facts.tickets);
    if (t && !out.has(t.id)) out.set(t.id, ws);
  }
  return out;
}

/** The pull request a row shows: an open one, else the newest. */
function prOf(ledger: ChartLedger, ticketId: number): ChartPr | null {
  const mine = ledger.prs.filter((p) => p.ticket_id === ticketId).sort((a, b) => b.number - a.number);
  const pick = mine.find((p) => p.state === "OPEN") ?? mine[0];
  return pick ? { number: pick.number, url: isPullRequestUrl(pick.url) ? pick.url : null, state: pick.state, draft: pick.draft } : null;
}

/**
 * The Chart's row for each of `tickets` (by default every ticket, the
 * archived among them): what a view filters, groups and sorts (views.ts).
 * Its last activity is its own change, its events and its agent's state;
 * where he dragged it is none, so a drag never makes a row the latest.
 */
export function chartRows(facts: Facts, sessions: readonly Session[], ledger: ChartLedger, tickets: readonly TicketFact[] = facts.tickets): ChartRow[] {
  const cards = waitingList(facts, sessions);
  const words = wordsOf(facts, sessions, cards);
  const byId = new Map(facts.tickets.map((t) => [t.id, t]));
  const threads = threadsBySlug(ledger);
  const workspaces = workspacesByTicket(facts);
  return tickets.map((t): ChartRow => {
    const ws = workspaces.get(t.id);
    const onTicket = sessions.filter((s) => s.ticket?.id === t.id);
    // As findTarget names a ticket's session: its run's, else one in its workspace.
    const s = onTicket.find((x) => x.run !== null) ?? onTicket[0] ?? null;
    return {
      ticket: ticketRef(t)!,
      rank: t.rank,
      blockedReason: t.status === "blocked" ? t.blocked_reason : null,
      waitsOn: ledger.deps
        .filter((d) => d.ticket_id === t.id)
        .flatMap((d) => {
          const dep = byId.get(d.depends_on_id);
          return dep && dep.status !== "done" && dep.status !== "archived" ? [dep.slug] : [];
        }),
      filedBy: isFiledByAgent(t.filed_by) ? { run: filingRun(t.filed_by), reason: t.filed_reason } : null,
      agent: s && { session: sessionRef(facts, s), word: words.get(s.key)! },
      workspace: ws ? { branch: ws.branch, dir: ws.dir, machine: ws.machine } : null,
      threads: threads.get(t.slug) ?? null,
      pr: prOf(ledger, t.id),
      cards: cards.filter((c) => c.ticket?.id === t.id),
      activityAt: latest([
        t.updated_at,
        ...facts.events.filter((e) => e.ticket_id === t.id && e.kind !== "ticket.ranked").map((e) => e.at),
        ...onTicket.map((x) => x.terminal?.statusAt ?? x.run?.started_at ?? null),
      ]),
    };
  });
}

/** A group of a view as the Chart draws it, with the projects its tickets are in. */
const drawn = (g: ViewGroupOf<ChartRow>): ChartGroup => ({ ...g, projects: [...new Set(g.rows.map((r) => r.ticket.project))].sort() });

/**
 * Each project's count under the view's filters other than project, so
 * choosing one pill keeps its siblings a click away; a project the view
 * names that holds none still has its pill, to unchoose it.
 */
function projectPills(spec: ViewSpec, rows: readonly ChartRow[]): Chart["projectPills"] {
  const others = Object.fromEntries(Object.entries(spec.filters).filter(([k]) => k !== "project" && k !== "not-project"));
  const byProject = applyView({ ...spec, filters: others, group: "project" }, rows);
  const counts = new Map(byProject.groups.map((g) => [g.project!, g.rows.length]));
  for (const chosen of spec.filters.project ?? []) if (!counts.has(chosen)) counts.set(chosen, 0);
  return {
    total: byProject.count,
    items: [...counts].map(([project, count]) => ({ project, count })).sort((a, b) => b.count - a.count || a.project.localeCompare(b.project)),
  };
}

/**
 * The Chart for a view: every ticket's row, filtered, grouped and sorted
 * as the view says, with the saved views and their counts. A board's
 * columns are the statuses the view can hold, in route order, empty ones
 * too, so a card always has a column to go to; a table's groups are as
 * the view groups them. Neither depends on any row's state (C5).
 */
export function chart(facts: Facts, sessions: readonly Session[], ledger: ChartLedger, ask: ChartAsk): Chart {
  const rows = chartRows(facts, sessions, ledger);
  const spec = ask.spec;
  const applied = applyView(spec.kind === "board" ? { ...spec, group: "status" } : spec, rows);
  const named = ask.savedId === undefined || ask.savedId === null ? null : (ask.views.find((v) => v.id === ask.savedId) ?? null);
  return {
    spec,
    views: ask.views.map((view) => ({ view, count: countView(view, rows) })),
    projectPills: projectPills(spec, rows),
    saved: named ?? ask.views.find((v) => sameView(v, spec)) ?? null,
    count: applied.count,
    total: facts.tickets.filter((t) => t.status !== "archived").length,
    groups: applied.groups.map(drawn),
    projects: [...ask.projects].sort(),
    held: {
      projects: [...new Set(rows.map((r) => r.ticket.project))].sort(),
      machines: [...new Set(rows.flatMap((r) => (r.agent ? [r.agent.session.machine] : [])))].sort(),
    },
  };
}
