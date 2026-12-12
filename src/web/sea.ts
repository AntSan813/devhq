/**
 * At sea: the Deck's live chart in three tight tiers.
 * Which session sits in which tier is core's
 * (sea-snapshot.ts seaTiers), shared with the Chrome Side Panel's Sea tab;
 * this draws it:
 *   1. LIVE — each sailing or attention session a waiting card doesn't
 *      already show, as a boat under way, with its context, machine and project.
 *   2. PROJECTS — a card per route: a nautical route line through its five
 *      stages, boats marking where agents sail, its active tickets.
 *   3. HARBOR  — the idle chats on no ticket, anchored; the last day's open,
 *      older ones folded.
 * Every session and buoy still opens its full popover card without JS; a
 * chat on no ticket can be mapped to a project from its row in one change.
 * Pure: data in, markup out.
 */
import { basename } from "path";
import type { BlockedView } from "../core/agents/harness";
import { machineIconKind, machineTitle, MACHINE_ICON_PATHS } from "../core/machine-icon";
import { stripMarkdownInline } from "../core/markdown";
import type { Boat, Buoy, Card, MachineState, Route, RouteTicket } from "../core/needs";
import { stoppedRunning } from "../core/needs";
import {
  boatLabel,
  compactAge,
  isAttentionBoat,
  orderedEntries,
  projectChartHref,
  routeBoatEntries,
  seaTiers,
  type BoatEntry,
  type RouteThreadCounts,
} from "../core/sea-snapshot";
import { WORDS } from "../core/state-words";
import type { TicketStatus } from "../core/tickets";
import { formatDuration } from "../core/when";
import { cls, html, type Html } from "./html";
import { lookOf, marksOf, vesselClass, vesselInner, type VesselParts } from "./marks";
import { moveName } from "./moves";
import { blockedView, idOf, moveRow, peekHref, quote, sessionMove, tasksHref, threadsBadge, ticketHref, ticketLink, tilde, when, WORD_MEANING } from "./parts";

const MAX_INLINE_TICKETS = 3;

const capital = (s: string) => `${s[0].toUpperCase()}${s.slice(1)}`;
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const normKey = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "");

/** `s` on one line, clipped to `max` characters with an ellipsis. */
function clip(s: string, max: number): string {
  const clean = s.replace(/\s+/g, " ").trim();
  return clean.length <= max ? clean : `${clean.slice(0, max - 1).trimEnd()}…`;
}

/** An agent's message as a one-line clipped preview: its markdown read, not shown. A command or a title is clipped as written. */
const clipPreview = (message: string, max: number): string => clip(stripMarkdownInline(message), max);

export interface SeaInput {
  sea: Route[];
  /** Every card, shown or behind "more": a buoy's card says what is waiting. */
  cards: Card[];
  machines: MachineState[];
  now: number;
  /** Active Chrome annotation thread counts per route key, when available. */
  routeThreads?: Readonly<Record<string, RouteThreadCounts>>;
  /** The projects a chat may be mapped to; with none, or when this device can't change things, no picker is drawn. */
  projects?: readonly string[];
  canChange?: boolean;
  /** "?range=…" when the logbook's range isn't the default: the picker's post carries it back. */
  query?: string;
}

const cardId = (b: Boat) => `bc-${idOf(b.session.key)}`;
const buoyId = (b: Pick<Buoy, "ticket">) => `bc-buoy-${idOf(b.ticket)}`;

/** Accessible name for a session button: slug/role, harness, machine, state, and stop. */
function boatName(b: Boat, at: string | null): string {
  const who = `${b.session.harness} on ${b.session.machine}`;
  const far = b.session.reach === "out-of-reach" ? ", its machine out of reach" : "";
  if (b.ticket) return `${b.ticket}, ${who}, ${WORDS[b.word].text}${far}${at ? `, ${at}` : ""}`;
  if (b.role === "orchestrator") {
    const label = b.project ? `${b.project} orchestrator` : "orchestrator";
    return `${label}, ${who} in ${tilde(b.session.folder)}, ${WORDS[b.word].text}${far}`;
  }
  return `${who} in ${tilde(b.session.folder)}, ${WORDS[b.word].text}${far}, not on a ticket`;
}

const vesselOf = (b: Boat): VesselParts => ({ look: lookOf(b.word, b.session.reach), letter: b.letter });

const boatMarks = (b: Boat): string => marksOf(vesselOf(b)).join(" ");

/** The boat itself, as the map key draws it: under sail while it works (bobbing, unless motion is reduced), anchored otherwise. */
const vessel = (b: Boat, size: "live" | "harbor"): Html => {
  const v = vesselOf(b);
  return html`<span class="${cls("sea-boat", `is-${size}`, vesselClass(v))}" aria-hidden="true">${vesselInner(v)}</span>`;
};

function dotTone(b: Boat): string {
  if (b.session.reach === "out-of-reach") return "far";
  switch (b.word) {
    case "sailing":
      return "sailing";
    case "blocked":
    case "error":
    case "lost":
      return "attn";
    case "finished":
      return "done";
    case "quiet":
      return "quiet";
    case "anchored":
      return "anchored";
    case "no-report":
      return "none";
  }
}

function pillTone(b: Boat): string {
  if (b.session.reach === "out-of-reach") return "is-far";
  if (b.word === "sailing") return "is-sailing";
  if (isAttentionBoat(b)) return "is-attn";
  if (b.word === "finished") return "is-done";
  if (b.word === "quiet") return "is-quiet";
  return "";
}

function agentTail(b: Boat, now: number): string | null {
  if (b.session.reach === "out-of-reach") return "out of reach";
  if (b.word === "blocked") return "blocked";
  if (b.word === "error" || b.word === "lost") return "died";
  if (b.word === "finished") return "finished";
  if (b.word === "quiet") return b.since !== null ? `quiet · ${compactAge(now - b.since)}` : "quiet";
  if (b.word === "no-report") return "no report";
  return b.since !== null ? compactAge(now - b.since) : null;
}

// ── Machines and projects ───────────────────────────────────────────────────

/**
 * A machine as a small icon, its full name on hover or focus (a CSS
 * tooltip, and its accessible name). Inside a button it takes no focus of
 * its own: the button's name already says the machine.
 */
function machineIcon(b: Boat, o: { focusable: boolean }): Html {
  const { machine, home } = b.session;
  const kind = machineIconKind(machine, home);
  const tip = machineTitle(machine, home);
  return html`<span class="${cls("mico", `mico-${kind}`, home && "is-home")}" role="img" aria-label="${tip}" data-tip="${tip}" data-machine="${machine}"${o.focusable ? html` tabindex="0"` : null}><svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" focusable="false"><path d="${MACHINE_ICON_PATHS[kind]}"/></svg></span>`;
}

/** The project a session shows under: its own, else its route's (never the loose route's name). */
const shownProject = (e: BoatEntry): string | null => e.boat.project ?? (e.route.kind !== "loose" ? e.route.name : null);

/**
 * The project picker on a chat on no ticket: one change maps it (the
 * script posts it at once; with scripts off, Map posts it). A chat that
 * can't be mapped, or a device that can't change things, shows its project
 * as a quiet chip instead.
 */
function projectPicker(e: BoatEntry, i: SeaInput, where: string): Html | null {
  const b = e.boat;
  const projects = i.projects ?? [];
  if (!b.mappable || !i.canChange || projects.length === 0 || !b.session.terminal) {
    const p = shownProject(e);
    return p && normKey(p) !== normKey(boatLabel(b)) ? html`<span class="pchip">${p}</span>` : null;
  }
  const current = b.project ?? null;
  const id = `pm-${where}-${idOf(b.session.key)}`;
  const options = current !== null && !projects.includes(current) ? [current, ...projects] : projects;
  return html`<form class="${cls("pmap", current === null && "is-none")}" method="post" action="/sessions/${encodeURIComponent(b.session.terminal)}/project${i.query ?? ""}" data-pmap><label class="sr" for="${id}">Project for ${boatLabel(b)}</label><select id="${id}" name="project" class="pmap-sel" title="${current === null ? "Map this chat to a project" : `Mapped to ${current}: change it`}"><option value=""${current === null ? html` selected` : null}>No project</option>${options.map(
    (p) => html`<option value="${p}"${p === current ? html` selected` : null}>${p}</option>`,
  )}</select><button type="submit" class="pmap-go">Map</button></form>`;
}

// ── Blocked text ────────────────────────────────────────────────────────────

/** Plain-text blocked summary for hover tooltips (never leaks raw "approve Bash: …"). */
function blockedTooltipText(view: BlockedView | null, message: string | null): string | null {
  switch (view?.says) {
    case "asks":
      return `Asks you: ${clipPreview(view.text, 80)}`;
    case "wants-to-run":
      return `Wants to run: ${clip(view.text, 80)}`;
    case "wants-to-use":
      return `Wants to use ${view.tool ?? "a tool"}: ${clip(view.text, 80)}`;
    default:
      return message ? clipPreview(message, 80) : null;
  }
}

/** Concise one-line blocked summary for Live Now (never leaks raw "approve Bash: …"). */
function blockedContextLine(view: BlockedView | null, message: string | null): Html | null {
  switch (view?.says) {
    case "asks":
      return html`<span class="ctx-attn">Asks you:</span> ${clipPreview(view.text, 92)}`;
    case "wants-to-run":
      return html`<span class="ctx-attn">Wants to run:</span> <code class="ctx-cmd">${clip(view.text, 80)}</code>`;
    case "wants-to-use":
      return html`<span class="ctx-attn">Wants to use ${view.tool ?? "a tool"}:</span> <code class="ctx-cmd">${clip(view.text, 80)}</code>`;
    default:
      return message ? html`${clipPreview(message, 100)}` : null;
  }
}

// ── Tier 1: LIVE NOW ────────────────────────────────────────────────────────

function liveContext(entry: BoatEntry): Html {
  const { boat: b, route: r, stopLabel } = entry;
  if (b.word === "blocked") {
    const line = blockedContextLine(b.view, b.message);
    if (b.ticket && line) {
      return html`<a class="ctx-ticket typed" href="${ticketHref(b.ticket)}">${b.ticket}</a> · ${line}`;
    }
    if (line) return line;
  }
  if (b.ticket) {
    const preview = b.message ? html` · <span class="ctx-msg">${clipPreview(b.message, 78)}</span>` : null;
    return html`<a class="ctx-ticket typed" href="${ticketHref(b.ticket)}">${b.ticket}</a>${stopLabel && html` · ${stopLabel}`}${preview}`;
  }
  // A project or orchestrator session: its project's moving tickets, inline.
  const active = r.activeTickets.filter((t) => t.status === "in_progress" || t.status === "blocked").slice(0, 2);
  if (active.length > 0) {
    return html`<span class="ctx-k">Active:</span> ${active.map(
      (t, idx) => html`${idx > 0 && " · "}<a class="ctx-ticket" href="${ticketHref(t.slug)}" title="${t.slug} · ${t.title}">${clip(t.title, 48)}</a>`,
    )}`;
  }
  if (b.message) return html`<span class="ctx-msg">${clipPreview(b.message, 108)}</span>`;
  return html`<span class="ctx-folder">${b.session.harness} in <span class="typed">${tilde(b.session.folder)}</span></span>`;
}

function liveCard(entry: BoatEntry, i: SeaInput): Html {
  const { boat: b, stopLabel } = entry;
  const label = boatLabel(b);
  const peek = b.session.terminal ? peekHref(b.session) : null;
  const elapsed = b.since !== null ? formatDuration(i.now - b.since) : null;
  const metaTail = [b.turn !== null ? `turn ${b.turn}` : null, elapsed].filter(Boolean).join(" · ");
  return html`<article class="live-card" data-state="${b.word}">
  ${vessel(b, "live")}
  <div class="live-body">
    <div class="live-top">${b.role === "orchestrator" && html`<span class="pill-orch">ORCH</span>`}<button type="button" class="mk live-btn" popovertarget="${cardId(b)}" data-mk-key="live:${b.session.key}" data-marks="${boatMarks(b)}" title="${label}"><span class="sr">${boatName(b, stopLabel)}</span><span class="live-title">${label}</span></button>
      <span class="live-chips">${projectPicker(entry, i, "live")}${machineIcon(b, { focusable: true })}${peek && html`<a class="live-peek" href="${peek}">${moveName("agent.peek")}</a>`}</span>
    </div>
    <div class="live-ctx">
      <p class="live-ctx-main">${liveContext(entry)}</p>
      <span class="${cls("live-state", isAttentionBoat(b) && "attn")}"><b>${capital(WORDS[b.word].text)}</b>${metaTail && html` · <span class="tnum">${metaTail}</span>`}</span>
    </div>
  </div>
</article>`;
}

/**
 * The live boats a waiting card doesn't already show: a session whose card
 * says it is blocked, died or finished is that card, above, and isn't drawn
 * again. One still under way keeps its boat, whatever card it has.
 */
export function liveBoats(live: readonly BoatEntry[], cards: readonly Card[]): BoatEntry[] {
  const carded = new Set(cards.flatMap((c) => (c.kind !== "review" && c.session ? [c.session.key] : [])));
  return live.filter((e) => !(carded.has(e.boat.session.key) && e.boat.word !== "sailing" && e.boat.word !== "quiet"));
}

/** The rail counts them; here a quiet kicker alone names the strip. */
function liveTier(entries: readonly BoatEntry[], i: SeaInput): Html | null {
  if (entries.length === 0) return null;
  const hasSailing = entries.some((e) => e.boat.word === "sailing");
  return html`<div class="sea-tier sea-live" aria-label="Live now">
  <div class="sea-tier-h">
    <span class="${cls("sea-beacon", hasSailing ? "is-sailing" : "is-attn")}" aria-hidden="true"></span>
    <h3 class="label">Live</h3>
  </div>
  <div class="${cls("live-grid", entries.length === 1 && "single")}">${entries.map((e) => liveCard(e, i))}</div>
</div>`;
}

// ── Tier 2: PROJECTS ────────────────────────────────────────────────────────

const stageChartHref = (r: Route, status: TicketStatus): string => `${projectChartHref(r.name)}&status=${status}`;
const activeChartHref = (r: Route): string => `${projectChartHref(r.name)}&status=blocked,in_progress,in_review`;

const STATUS_WORD: Readonly<Partial<Record<TicketStatus, string>>> = {
  inbox: "To do",
  refined: "Ready",
  blocked: "Blocked",
  in_progress: "In progress",
  in_review: "In review",
  done: "Shipped",
};

type RouteStage = "todo" | "ready" | "blocked" | "in_progress" | "in_review" | "done";

interface StageStop {
  stage: RouteStage;
  label: string;
  /** The word shown instead when the card is too narrow for the label (a phone), so no stop is cut off. */
  short?: string;
  count: number;
  status: TicketStatus;
}

/** The route's stops, left to right; the blocked stop between Ready and In progress only while something is marked blocked. */
function stageStops(r: Route): StageStop[] {
  const c = r.counts;
  return [
    { stage: "todo", label: "To do", count: c.todo, status: "inbox" },
    { stage: "ready", label: "Ready", count: c.ready, status: "refined" },
    ...(c.blocked > 0 ? [{ stage: "blocked" as const, label: "Blocked", count: c.blocked, status: "blocked" as const }] : []),
    { stage: "in_progress", label: "In progress", short: "Doing", count: c.in_progress, status: "in_progress" },
    { stage: "in_review", label: "In review", short: "Review", count: c.in_review, status: "in_review" },
    { stage: "done", label: "Done today", short: "Done", count: c.doneToday, status: "done" },
  ];
}

/** A stop's label; with a short word, both, the CSS showing the one that fits and a reader always hearing the full one. */
const stageLabel = (s: StageStop): Html =>
  s.short ? html`<span class="rl"><span class="rl-full">${s.label}</span><span class="rl-short" aria-hidden="true">${s.short}</span></span>` : html`<span class="rl">${s.label}</span>`;

/** A small boat sailing above a stop: the live agents on tickets there. */
function stopBoats(entries: readonly BoatEntry[]): Html | null {
  if (entries.length === 0) return null;
  const sailing = entries.some((e) => e.boat.word === "sailing");
  const attn = entries.some((e) => isAttentionBoat(e.boat));
  const tip = entries.map((e) => `${boatLabel(e.boat)} · ${WORDS[e.boat.word].text}`).join("\n");
  return html`<span class="${cls("rboat", sailing && "sail", attn && "attn")}" title="${tip}"><svg aria-hidden="true" focusable="false"><use href="#b-sail"/></svg>${entries.length > 1 && html`<b class="rboat-n tnum">${entries.length}</b>`}</span>`;
}

/**
 * The nautical route bar: the stages as stops on one sea track, each a link
 * to its tickets on the Chart, its label and count set on one centre line,
 * a boat above the stops where agents sail now.
 */
function routeBar(r: Route, live: readonly BoatEntry[]): Html {
  const stops = stageStops(r);
  const reached = stops.reduce((last, s, idx) => (s.count > 0 ? idx : last), -1);
  return html`<nav class="${cls("route-bar", stops.length > 5 && "has-blocked")}" aria-label="${r.name} stages"><ol class="route-line" style="--stops:${stops.length}">${stops.map(
    (s, idx) => html`<li class="${cls("rstop", `st-${s.stage}`, s.count === 0 && "is-zero", idx <= reached && "is-passed")}">${stopBoats(live.filter((e) => e.stage === s.stage))}<a class="rnode" href="${stageChartHref(r, s.status)}" title="${s.label}: ${plural(s.count, "ticket")}"><span class="rmark" aria-hidden="true"></span><span class="rlab">${stageLabel(s)}<b class="rn tnum">${s.count}</b></span></a></li>`,
  )}</ol></nav>`;
}

/** Option 1: a status dot and the ticket's title, its slug and status in its hover text; a buoy when something waits on it with no agent. */
function projectTicketRow(t: RouteTicket): Html {
  const status = STATUS_WORD[t.status] ?? t.status;
  const buoyBtn =
    t.waiting > 0
      ? html`<button type="button" class="mk ptix-buoy" popovertarget="${buoyId({ ticket: t.slug })}" data-mk-key="buoy:${t.slug}" data-marks="buoy" title="${plural(t.waiting, "thing")} waiting"><span class="sr">${t.slug}, no agent, ${t.waiting} waiting</span>${t.waiting} waiting</button>`
      : null;
  return html`<li class="ptix" data-status="${t.status}"><span class="${cls("tdot", `st-${t.status}`)}" aria-hidden="true"></span><a class="ptix-link" href="${ticketHref(t.slug)}" title="${t.slug} · ${status} · ${t.title}"><span class="sr">${status}: </span><span class="ptix-title">${t.title}</span></a>${buoyBtn}</li>`;
}

function projectAgentPill(entry: BoatEntry, now: number): Html {
  const { boat: b, route: r, stopLabel } = entry;
  const label = boatLabel(b);
  const tail = agentTail(b, now);
  const note = b.word === "blocked" ? blockedTooltipText(b.view, b.message) : b.message ? clipPreview(b.message, 80) : null;
  const tip = [label, `${b.session.harness} on ${b.session.machine}`, WORDS[b.word].text, note].filter(Boolean).join(" · ");
  return html`<button type="button" class="${cls("mk", "agent-pill", pillTone(b))}" popovertarget="${cardId(b)}" data-mk-key="proj:${r.key}:${b.session.key}" data-marks="${boatMarks(b)}" title="${tip}"><span class="sr">${boatName(b, stopLabel)}</span><span class="${cls("sdot", dotTone(b))}" aria-hidden="true"></span><span class="hbadge" aria-hidden="true">${b.letter}</span>${
    b.role === "orchestrator" && html`<span class="pill-orch">ORCH</span>`
  }<span class="ag-name">${label}</span>${machineIcon(b, { focusable: false })}${tail && html`<span class="ag-age">${tail}</span>`}</button>`;
}

function projectCard(r: Route, i: SeaInput): Html {
  const entries = orderedEntries(routeBoatEntries(r));
  const live = entries.filter((e) => e.boat.session.reach !== "out-of-reach" && (e.boat.word === "sailing" || e.boat.word === "quiet" || isAttentionBoat(e.boat)));
  const hasAttn = entries.some((e) => isAttentionBoat(e.boat)) || r.counts.blocked > 0;
  const hasLive = entries.some((e) => e.boat.session.reach !== "out-of-reach" && e.boat.word === "sailing");
  const chartHref = projectChartHref(r.name);
  const threads = i.routeThreads?.[r.key];
  const threadsTo = threads?.sampleTicket ? tasksHref(threads.sampleTicket) : chartHref;
  const shippedTip =
    r.shippedToday.length > 0
      ? `Shipped today: ${r.shippedToday
          .slice(0, 5)
          .map((t) => `${t.slug} ${t.title}`)
          .join(" · ")}${r.shippedToday.length > 5 ? ` · +${r.shippedToday.length - 5} more` : ""}`
      : "";
  const shownTickets = r.activeTickets.slice(0, MAX_INLINE_TICKETS);
  const shownSlugs = new Set(shownTickets.map((t) => t.slug));
  const extraBuoys = [...(r.rock?.buoys ?? []), ...r.stops.flatMap((s) => s.buoys)].filter((buoy) => !shownSlugs.has(buoy.ticket));
  const extraTickets = r.activeTickets.length - shownTickets.length;
  const queuedCount = r.counts.todo + r.counts.ready;

  const ticketBody =
    shownTickets.length > 0
      ? html`<ul class="ptix-list">${shownTickets.map(projectTicketRow)}</ul>${extraTickets > 0 && html`<a class="ptix-more" href="${activeChartHref(r)}">+${extraTickets} more</a>`}`
      : r.shippedToday.length > 0
        ? html`<ul class="ptix-list">${r.shippedToday
            .slice(0, 2)
            .map(
              (t) =>
                html`<li class="ptix is-shipped" data-status="done"><span class="tdot st-done" aria-hidden="true"></span><a class="ptix-link" href="${ticketHref(t.slug)}" title="${t.slug} · Shipped · ${t.title}"><span class="sr">Shipped: </span><span class="ptix-title">${t.title}</span></a></li>`,
            )}</ul>`
        : html`<p class="ptix-empty">No active tickets${queuedCount > 0 && html` · <a href="${chartHref}">${plural(queuedCount, "queued ticket")}</a>`}</p>`;

  return html`<article class="${cls("proj-card", hasAttn ? "has-attn" : hasLive && "has-live")}" data-route-key="${r.key}">
  <header class="proj-h">
    <div class="proj-id"><a class="proj-name" href="${chartHref}">${r.name}</a></div>
    <div class="proj-badges">${
      r.counts.doneToday > 0 && html`<a class="badge-shipped" href="${stageChartHref(r, "done")}" title="${shippedTip}">+${r.counts.doneToday} shipped today</a>`
    }${threads && threads.total > 0 && threadsBadge(threads, threadsTo)}</div>
  </header>
  ${routeBar(r, live)}
  <div class="proj-tickets">${ticketBody}</div>${
    (entries.length > 0 || extraBuoys.length > 0) &&
    html`
  <div class="proj-agents" aria-label="${r.name} agents">${entries.map((e) => projectAgentPill(e, i.now))}${extraBuoys.map(
      (buoy) =>
        html`<button type="button" class="mk agent-pill is-attn" popovertarget="${buoyId(buoy)}" data-mk-key="buoy:${buoy.ticket}" data-marks="buoy"><span class="sr">${buoy.ticket}, no agent, ${buoy.count} waiting</span><span class="sdot attn" aria-hidden="true"></span><span class="ag-name typed">${buoy.ticket}</span><span class="ag-age">${buoy.count} waiting</span></button>`,
    )}</div>`
  }
</article>`;
}

function projectsTier(routes: readonly Route[], i: SeaInput): Html | null {
  if (routes.length === 0) return null;
  return html`<div class="sea-tier sea-projects" aria-label="Projects">
  <div class="sea-tier-h">
    <h3 class="label">Projects</h3>
  </div>
  <div class="proj-grid">${routes.map((r) => projectCard(r, i))}</div>
</div>`;
}

// ── Tier 3: HARBOR ──────────────────────────────────────────────────────────

const ANCHOR_ICON = html`<svg class="harbor-ico" viewBox="0 0 16 16" width="13" height="13" aria-hidden="true"><circle cx="8" cy="3.2" r="1.7" fill="none" stroke="currentColor" stroke-width="1.4"/><path d="M8 5v8.5M5 7h6M3.2 10.2a4.8 4.8 0 0 0 9.6 0" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>`;

/** A chat heard from within this long stays open in the Harbor; an older one, or one with no time, folds away. */
const HARBOR_RECENT_MS = 86_400_000;

/** A terminal's own id, without its machine: "t2h" of "workstation/t2h". */
const terminalId = (terminal: string): string => terminal.slice(terminal.lastIndexOf("/") + 1);

/**
 * A short word that tells apart Harbor chats sharing one title: the
 * folder's name when that differs between them, else the terminal's id.
 * A chat whose title is its own gets none.
 */
function harborHints(entries: readonly BoatEntry[]): ReadonlyMap<string, string> {
  const byTitle = Map.groupBy(entries, (e) => normKey(boatLabel(e.boat)));
  const hints = new Map<string, string>();
  for (const same of byTitle.values()) {
    if (same.length < 2) continue;
    const folders = same.map((e) => basename(e.boat.session.folder));
    const byFolder = new Set(folders).size === same.length;
    same.forEach((e, idx) => {
      const hint = byFolder ? folders[idx] : e.boat.session.terminal && terminalId(e.boat.session.terminal);
      if (hint) hints.set(e.boat.session.key, hint);
    });
  }
  return hints;
}

function harborRow(entry: BoatEntry, i: SeaInput, hint: string | undefined): Html {
  const b = entry.boat;
  const label = boatLabel(b);
  const tail = agentTail(b, i.now);
  const note = b.word === "blocked" ? blockedTooltipText(b.view, b.message) : b.message ? clipPreview(b.message, 80) : null;
  const tip = [label, `${b.session.harness} on ${b.session.machine}`, WORDS[b.word].text, note].filter(Boolean).join(" · ");
  return html`<div class="${cls("harbor-row", pillTone(b))}"><button type="button" class="mk harbor-chip" popovertarget="${cardId(b)}" data-mk-key="harbor:${b.session.key}" data-marks="${boatMarks(b)}" title="${tip}"><span class="sr">${boatName(b, null)}</span>${vessel(b, "harbor")}${
    b.role === "orchestrator" && html`<span class="pill-orch">ORCH</span>`
  }<span class="hb-title">${label}</span>${hint && html`<span class="hb-hint typed" aria-hidden="true">${hint}</span>`}${tail && html`<span class="hb-age">${tail}</span>`}</button><span class="hb-meta">${projectPicker(entry, i, "harbor")}${machineIcon(b, { focusable: true })}</span></div>`;
}

/**
 * The chats at anchor: those heard from in the last day in the open, the
 * rest folded beneath, so a harbor of stale chats takes one line. Titles
 * shared by two chats get a word apiece to tell them apart.
 */
function harborTier(entries: readonly BoatEntry[], i: SeaInput): Html | null {
  if (entries.length === 0) return null;
  const hints = harborHints(entries);
  const grid = (list: readonly BoatEntry[]) => html`<div class="harbor-grid">${list.map((e) => harborRow(e, i, hints.get(e.boat.session.key)))}</div>`;
  const recent = entries.filter((e) => e.boat.since !== null && i.now - e.boat.since < HARBOR_RECENT_MS);
  const older = entries.filter((e) => !recent.includes(e));
  const head = recent.length > 0;
  const fold =
    older.length > 0 &&
    html`<details class="fold harbor-older" data-key="harbor-older"><summary>${head ? null : html`<b>Harbor</b> `}<span>${head ? "" : "· "}${plural(older.length, "older anchored chat")}</span></summary>${grid(older)}${
      !head && html`<a class="harbor-link" href="/fleet#piers">Fleet piers →</a>`
    }</details>`;
  return html`<div class="sea-tier sea-harbor" aria-label="Harbor">
  ${
    head &&
    html`<div class="sea-tier-h">
    ${ANCHOR_ICON}
    <h3 class="label">Harbor</h3>
    <span class="sea-tier-meta">${plural(recent.length, "anchored chat")}</span>
    <a class="harbor-link" href="/fleet#piers">Fleet piers →</a>
  </div>
  ${grid(recent)}`
  }
  ${fold}
</div>`;
}

// ── Popover detail cards (W26) ──────────────────────────────────────────────

const closer = (id: string) => html`<button type="button" class="btn ghost flat" popovertarget="${id}" popovertargetaction="hide" autofocus>Close</button>`;

function boatCard(e: BoatEntry, i: SeaInput): Html {
  const b = e.boat;
  const id = cardId(b);
  const s = b.session;
  const title = b.title ?? tilde(s.folder);
  const word = WORDS[b.word].text;
  const turnPart = b.turn !== null ? html` · turn ${b.turn}` : null;
  const howLong =
    b.since === null ? null : b.word === "finished" ? html` ${when(b.since, i.now)}` : html` · ${formatDuration(i.now - b.since)}`;
  const far = s.reach === "out-of-reach" ? i.machines.find((m) => m.name === s.machine) : null;
  const to = sessionMove(s);
  // P9: a session on no ticket can be put on one, from Peek's fold (orchestrators are intentionally project-scoped).
  const track = !b.ticket && b.role !== "orchestrator" && s.terminal && peekHref(s);
  const picker = b.mappable ? projectPicker(e, i, "card") : null;
  return html`<div popover id="${id}" role="dialog" aria-labelledby="${id}-t" class="sheet-dialog boatcard">
  <div class="hd"><b id="${id}-t">${b.ticket ? ticketLink({ slug: b.ticket, title }) : title}</b>${closer(id)}</div>
  <div class="bd">
    <p class="who">${s.harness} on ${s.machine}${b.ticket ? html` · <span class="typed">${b.ticket}</span>` : html`${b.title !== null && ` in ${tilde(s.folder)}`} · ${b.role === "orchestrator" ? "project orchestrator" : "not on a ticket"}`}</p>
    <p class="state"><b>${capital(word)}</b>${turnPart}${howLong}</p>
    <p class="means">${WORD_MEANING[b.word]}</p>
    ${far && html`<p class="means">${s.machine} is out of reach. This is its last known place.</p>`}
    ${b.word === "blocked" ? blockedView(b.view, b.message) : b.message !== null && quote(b.message)}
    ${picker && html`<div class="card-pmap"><span class="label">Project</span>${picker}</div>`}
    ${moveRow(to.control, [to.beside, track && html`<a class="lnk" href="${track}?track=1#track">track it</a>`], to.line)}
  </div>
</div>`;
}

/** A short line for what waits on a buoy's ticket. */
function waitingFact(c: Card): string {
  switch (c.kind) {
    case "review":
      return `Review: ${c.reviewer} on PR ${c.pr.number}${c.count > 1 ? `, ${c.count} comments` : ""}.`;
    case "finished":
      return "Finished: not looked at yet.";
    case "died":
      return c.what.cause === "service" ? `Died: ${stoppedRunning(c.what.service)}.` : c.what.cause === "lost" ? "Died: its terminal is gone." : "Died: Herdr reports an error.";
    case "blocked":
      return "Blocked: waiting on you.";
  }
}

function buoyCard(b: Buoy, i: SeaInput): Html {
  const id = buoyId(b);
  const cards = i.cards.filter((c) => c.ticket?.slug === b.ticket);
  const title = cards[0]?.ticket?.title ?? b.ticket;
  return html`<div popover id="${id}" role="dialog" aria-labelledby="${id}-t" class="sheet-dialog boatcard">
  <div class="hd"><b id="${id}-t">${ticketLink({ slug: b.ticket, title })}</b>${closer(id)}</div>
  <div class="bd">
    <p class="who">No agent · <span class="typed">${b.ticket}</span></p>
    <p class="state"><b>${plural(b.count, "thing")} waiting</b></p>
    <ul class="facts">${cards.map((c) => html`<li>${waitingFact(c)}</li>`)}</ul>
    <p class="dest">No chat to open: no agent is on this ticket.</p>
  </div>
</div>`;
}

/** One popover dialog per unique session and per unique buoy across the whole sea. */
function allPopovers(sea: readonly Route[], i: SeaInput): Html[] {
  const seenBoats = new Set<string>();
  const seenBuoys = new Set<string>();
  const out: Html[] = [];
  for (const r of sea) {
    for (const entry of routeBoatEntries(r)) {
      if (seenBoats.has(entry.boat.session.key)) continue;
      seenBoats.add(entry.boat.session.key);
      out.push(boatCard(entry, i));
    }
    for (const buoy of [...(r.rock?.buoys ?? []), ...r.stops.flatMap((s) => s.buoys)]) {
      if (seenBuoys.has(buoy.ticket)) continue;
      seenBuoys.add(buoy.ticket);
      out.push(buoyCard(buoy, i));
    }
  }
  return out;
}

// ── The region ──────────────────────────────────────────────────────────────

/** V8: each machine Herdr can't reach, named once, in a line closing the chart. */
function farLine(machines: readonly MachineState[]): Html | null {
  const far = machines.filter((m) => m.reach === "out-of-reach");
  return far.length > 0 ? html`<p class="far-line">${far.map((m) => `${m.name} out of reach.`).join(" ")}</p>` : null;
}

/**
 * The sea beneath the waiting cards, on the same water, with no band of
 * its own: the rail above counts what sails and the Key names the marks.
 * With nothing at sea and nothing waiting, the first-run line above says
 * it all, so the sea says nothing but the machines out of reach.
 */
export function seaRegion(i: SeaInput): Html {
  const tiers = seaTiers(i.sea);
  const far = farLine(i.machines);
  const chart =
    i.sea.length === 0
      ? i.cards.length === 0
        ? far && html`<div class="empty">${far}</div>`
        : html`<div class="empty"><p>Nothing at sea. A project appears once it has an open ticket or a live agent.</p>${far}</div>`
      : html`<div class="chart">
  ${liveTier(liveBoats(tiers.live, i.cards), i)}
  ${projectsTier(tiers.projects, i)}
  ${harborTier(tiers.harbor, i)}
  ${far}
</div>`;
  return html`<section class="sea" id="sea" data-region="deck.sea" aria-labelledby="h-sea">
  <h2 id="h-sea" class="sr">At sea</h2>
  ${chart}
  ${allPopovers(i.sea, i)}
</section>`;
}
