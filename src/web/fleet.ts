/**
 * Fleet at /fleet, the harbour (ui-spec 2.3, plan ruling 13, round 9):
 * fuel, room for more, Launch and a pier per machine, in phone order,
 * which is document order (R9): Launch follows the check it depends on,
 * and no longer sits under every berth. Each region is a pure
 * function of a FleetView and is what GET /region/fleet.<part> returns, so
 * a live update fetches exactly what the page first drew; the live hub
 * watches them all.
 *
 * Room for more is the spawn check's own answer for home, the one machine
 * devhq starts on, never a count: nothing knows how many agents a machine
 * holds, so no berth is drawn empty. Launch is a form that posts to
 * agent.start and works with scripts off; its Start an agent is the page's
 * one solid button (FL2): a berth is a row whose chat is a quiet link,
 * since answering an agent is the Deck's job. What Launch will start (W27)
 * and its command follow the selects through the stylesheet alone (`:has`),
 * so they read true without the script too.
 */
import { basename } from "path";
import { MEMORY_WORD, NOT_WORKSPACES, type Berth, type Fleet, type FleetMachine, type HarnessChoice, type MachineChoice, type Pier } from "../core/fleet";
import type { Facts } from "../core/facts";
import { readFleet, type FleetRead } from "../core/fleet-read";
import { figuresOf, isHighPct, resetWords, tighterOf, type FuelFigure, type FuelGauge } from "../core/fuel";
import { mb, type MemoryGate } from "../core/memory-gate";
import { WORDS } from "../core/state-words";
import { formatWhen } from "../core/when";
import type { WebContext } from "./context";
import { cls, html, raw, type Html } from "./html";
import { lookOf, vesselClass, vesselInner, type VesselParts } from "./marks";
import { chatLink, idOf, peekHref, PENNANT, since, stateWord, terminalHref, ticketHref, tilde, WORD_MEANING } from "./parts";
import { moveName } from "./moves";
import type { SessionRef } from "../core/needs";
import { bannersRegion, page, signalAttrs } from "./shell";
import { flashOf, signalsOf, type Flash, type Frame } from "./view";

export interface FleetView {
  fleet: Fleet;
  frame: Frame;
  now: number;
  gen: number;
  /** What Launch did, from a redirect's query: started (the toast), or refused (the line beneath it). */
  flash: Flash | null;
  /** What a refused Launch sent, from its redirect, for the form to choose again (scripts off). */
  asked?: LaunchAsked | null;
}

/** What Launch posts: each is chosen again after a refusal, when it is still offered. */
export interface LaunchAsked {
  ticket?: string;
  harness?: string;
  on?: string;
}

export const LAUNCH_FIELDS = ["ticket", "harness", "on"] as const;

/** What a refused Launch's redirect brought back of what he sent; nothing after one that started. */
function askedOf(params: URLSearchParams): LaunchAsked | null {
  if (params.get("why") === null) return null;
  return Object.fromEntries(LAUNCH_FIELDS.flatMap((f) => (params.get(f) === null ? [] : [[f, params.get(f)!]])));
}

export const FLEET_REGIONS = ["fleet.banners", "fleet.fuel", "fleet.room", "fleet.launch", "fleet.piers"] as const;
export type FleetRegion = (typeof FLEET_REGIONS)[number];
export const isFleetRegion = (name: string): name is FleetRegion => (FLEET_REGIONS as readonly string[]).includes(name);

/** Where Launch posts: agent.start, with the ticket, harness and machine chosen. */
export const LAUNCH_PATH = "/fleet/launch";

/**
 * The harbour as read a moment ago. The hub reads afresh when it looks,
 * and a page then fetches its six regions at once: they share that read
 * instead of each asking hc again. The page itself always reads afresh, so
 * the one a Launch redirects to shows what it started.
 */
const RECENT_MS = 1_500;
const recent = new WeakMap<WebContext, { at: number; read: Promise<FleetRead> }>();

function keptFleet(web: WebContext, fresh: boolean, facts?: Promise<Facts>): Promise<FleetRead> {
  const hit = recent.get(web);
  const now = Date.now();
  if (!fresh && hit && now - hit.at < RECENT_MS) return hit.read;
  const entry = { at: now, read: readFleet(web.verbs, { facts }) };
  recent.set(web, entry);
  entry.read.catch(() => recent.get(web) === entry && recent.delete(web));
  return entry.read;
}

/** Something changed through this server: the next region fetch reads afresh (routes.ts changed). */
export function forgetFleet(web: WebContext): void {
  recent.delete(web);
}

/**
 * The page's view: read afresh, or the moment-old read for a region
 * (`fresh: false`), or from `facts` the live hub read for every page at
 * once. `params` is the request's query, for what a redirect said.
 */
export async function fleetView(
  web: WebContext,
  who: { canChange: boolean; machine: string },
  o: { params?: URLSearchParams; fresh: boolean; facts?: Promise<Facts> },
): Promise<FleetView> {
  const read = await keptFleet(web, o.fresh, o.facts);
  const params = o.params ?? null;
  return {
    fleet: read.fleet,
    frame: { service: web.service(), canChange: who.canChange, machine: who.machine, ...signalsOf(read.deck) },
    now: read.facts.now,
    gen: web.hub.gen(),
    flash: params ? flashOf(params) : null,
    asked: params ? askedOf(params) : null,
  };
}

const secHead = (id: string, title: string, aside: string) => html`<div class="sec-h"><h2 id="${id}">${title}</h2><p>${aside}</p></div>`;

// ── Fuel ────────────────────────────────────────────────────────────────────

/** One window as a Gauge (ui-spec 5): its track filled to its share, the share bold when high, and when it resets. */
function windowGauge(f: FuelFigure, now: number): Html {
  const high = isHighPct(f.pct);
  return html`<span class="${cls("gauge", high && "high")}" style="--v:${f.pct}%"><i aria-hidden="true"></i><span>${high ? html`<b>${f.pct}%</b>` : `${f.pct}%`}${resetWords(f, now)}</span></span>`;
}

/** A tank whose store can't answer, as a Gauge: hatched. */
const UNKNOWN_GAUGE = html`<span class="gauge unknown"><i aria-hidden="true"></i><span class="unknown">unknown</span></span>`;

const WINDOW_NAME: Record<FuelFigure["of"], string> = { "5 h": "5 hours", "the week": "Week" };

/**
 * A harness's tank: each window its store still measures, with its reset
 * time (07-reply M2: they go here). A window it doesn't is left out, not
 * drawn unknown beside one that is known: Claude's plan may have no 5-hour
 * window, and Codex's may have reset while its week stands.
 * Unknown, hatched, when neither is: its store can't answer or answered
 * too long ago to tell. Claude's store is only what its /usage screen last
 * fetched, so its tank says how to fill it again.
 */
function tank(g: FuelGauge, now: number): Html {
  const body = g.known
    ? html`<dl class="windows">${figuresOf(g).map((f) => html`<div><dt class="label">${WINDOW_NAME[f.of]}</dt><dd>${windowGauge(f, now)}</dd></div>`)}</dl>`
    : html`<p>${UNKNOWN_GAUGE}${g.readAt !== null && html` <span class="dest">Last read ${formatWhen(g.readAt, now)}. Unknown is not zero.</span>`}${
        g.harness === "claude" && html` <span class="dest">Run <span class="typed">/usage</span> in Claude to refresh.</span>`
      }</p>`;
  return html`<li class="tank"><h3>${g.harness}</h3>${body}</li>`;
}

export function fuelRegion(v: FleetView): Html {
  const gauges = v.fleet.fuel;
  // F9: a harness that keeps no usage store has no tank at all; with none that does, the region is empty.
  return html`<section class="fleet-fuel" id="fuel" data-region="fleet.fuel"${signalAttrs(v.frame)} aria-labelledby="h-fuel"${gauges.length === 0 ? raw(" hidden") : ""}>
  ${secHead("h-fuel", "Fuel", "Each plan's share used, as its own store last said.")}
  <ul class="tanks">${gauges.map((g) => tank(g, v.now))}</ul>
</section>`;
}

// ── Room for more ───────────────────────────────────────────────────────────

/** The memory gate's answer as a Gauge: the track filled to the share in use, the gate's word, hatched when unknown; high when low. */
function memoryGauge(g: MemoryGate): Html {
  const used = g.freeMb !== null && g.totalMb !== null && g.totalMb > 0 ? Math.round(((g.totalMb - g.freeMb) / g.totalMb) * 100) : null;
  const look = cls("gauge", used === null && "unknown", g.state === "low" && "high");
  const word = MEMORY_WORD[g.state];
  return html`<span class="${look}"${used === null ? "" : raw(` style="--v:${used}%"`)}><i aria-hidden="true"></i><span${g.state === "unknown" ? raw(' class="unknown"') : ""}>${g.state === "low" ? html`<b>${word}</b>` : word}</span></span>`;
}

export function roomRegion(v: FleetView): Html {
  const r = v.fleet.room;
  return html`<section class="room" id="room" data-region="fleet.room" aria-labelledby="h-room">
  ${secHead("h-room", "Room for more", "What the check before a start says now.")}
  <ul class="rooms">${r.machines.map(
    (m) => html`<li class="${cls(m.machine.reach === "out-of-reach" && "far")}"><div class="room-h"><b>${m.machine.name}</b>${memoryGauge(m.memory)}</div><p class="dest">${m.memory.why}</p>${
      m.memory.state === "low" &&
      m.memory.services.length > 0 &&
      html`<p class="dest">Holding the most: ${m.memory.services.map((s, i) => html`${i > 0 && ", "}${s.service} in <span class="typed">${basename(s.workspace)}</span> (${mb(s.rssMb)})`)}.</p>`
    }</li>`,
  )}</ul>
  <p class="dest pad-l">devhq starts agents on ${v.fleet.home} only.</p>
</section>`;
}

// ── Piers ───────────────────────────────────────────────────────────────────

/**
 * Where a berth's chat is (W21), as a quiet link, never a solid button
 * (FL2): its Remote Control link, "open the chat"; no link and a terminal
 * devhq can type into, "open its terminal", to Peek's pane, which never
 * takes the keyboard itself (T3); otherwise where it is, as text.
 */
function quietChat(s: SessionRef): { link: Html | null; text: Html | null } {
  if (s.chat.kind === "remote") return { link: html`<a class="lnk" href="${s.chat.url}" target="_blank" rel="noopener noreferrer">open the chat</a>`, text: null };
  const terminal = s.hold === "herdr" ? terminalHref(s) : null;
  if (terminal) return { link: html`<a class="lnk" href="${terminal}">open its terminal</a>`, text: null };
  return { link: null, text: chatLink(s.chat).line };
}

/**
 * A berth (Berth, 2.3): a row, not a card. The session's Vessel, as the
 * Deck draws it, its title linking to Peek, one line of harness (with its
 * folder, when its title is its session's own name), state word, how long
 * and slug, and its chat as W21's quiet link or as text.
 * One devhq didn't start says so, with the quiet "track it" to Peek's fold
 * when it is on no ticket (P9).
 */
/** Active berths shown prominently at the top of a pier before anchored/quiet sessions. */
const ACTIVE_BERTH_WORDS = new Set(["sailing", "blocked", "errored", "finished", "lost"]);
const SHOWN_ANCHORED_BERTHS = 3;

function berth(b: Berth, now: number): Html {
  const boat = b.boat;
  const s = boat.session;
  const far = s.reach === "out-of-reach";
  const v: VesselParts = { look: lookOf(boat.word, s.reach), letter: boat.letter };
  const peek = s.terminal ? peekHref(s) : null;
  const title = boat.title ?? tilde(s.folder);
  const p = PENNANT[boat.word];
  const word = stateWord({ id: `fl-${idOf(s.key)}`, word: `${WORDS[boat.word].text}${far ? ", its machine out of reach" : ""}`, meaning: WORD_MEANING[boat.word], attention: p.attention, plain: true, strong: boat.word === "sailing" });
  const chat = quietChat(s);
  const track = b.track && peek && html`<a class="lnk" href="${peek}?track=1#track">track it</a>`;
  const links = [chat.link, track].filter((x): x is Html => !!x);
  const activeAttr = !far && ACTIVE_BERTH_WORDS.has(boat.word) ? (p.attention ? "attn" : "1") : null;
  return html`<li class="${cls("berth", far && "far")}" data-key="b-${s.key}"${activeAttr ? html` data-active="${activeAttr}"` : ""}>
  <span class="${cls("v", vesselClass(v))}" aria-hidden="true">${vesselInner(v)}</span>
  <div class="berth-b">
    <div class="b-head"><p class="b-title">${peek ? html`<a href="${peek}">${title}</a>` : title}</p>${boat.ticket && html`<a class="b-ticket typed" href="${ticketHref(boat.ticket)}">${boat.ticket}</a>`}${b.byHand && html`<span class="b-tag" title="Started by hand, outside devhq.">by hand</span>`}</div>
    <p class="b-who">${s.harness}${!boat.ticket && boat.title !== null && ` in ${tilde(s.folder)}`} · ${word}${boat.since !== null && html` · ${since(boat.since, now)}`}</p>
    ${chat.text}
  </div>
  ${links.length > 0 && html`<div class="berth-acts">${links}</div>`}
</li>`;
}

/** What a pier says of its machine, beneath its name: out of reach (no banner, F10). */
function machineLines(m: FleetMachine): Html | null {
  if (m.reach !== "out-of-reach") return null;
  return html`<p class="pier-line">${m.name} out of reach. Its sessions read no report until it answers. See why with Herdr's command:</p><code class="cmd">hc machine ls</code>`;
}

/**
 * What every machine but home can't do, said once above the first of them
 * rather than beneath each: the same words on every pier read as noise.
 */
const awayNote = (home: string): Html =>
  html`<div class="pier-note"><p class="pier-line">Every machine but ${home} ${NOT_WORKSPACES}: devhq makes those on ${home}. Start one there in Herdr, then Track it here. Doctor checks Herdr's machines:</p><code class="cmd">devhq doctor</code></div>`;

function servicesPart(p: Pier): Html | null {
  if (p.services === null) return null;
  return html`<div class="svcs"><h4 class="label">Services</h4>${
    p.services.length === 0
      ? html`<p class="dest">No services running.</p>`
      : html`<ul>${p.services.map(
          (g) => html`<li><span class="typed">${g.workspace.ticket ?? g.workspace.branch}</span>${g.services.map(
            (s) => html` <span class="svc">${s.name} ${s.url ? html`<a class="typed" href="${s.url}" target="_blank" rel="noopener noreferrer">${s.url}</a>` : s.port !== null && html`<span class="typed">:${s.port}</span>`}</span>`,
          )}</li>`,
        )}</ul>`
  }</div>`;
}

function pierBerths(berths: readonly Berth[], now: number): Html {
  if (berths.length === 0) return html`<p class="dest pier-line">No agents here.</p>`;
  const active = berths.filter((b) => ACTIVE_BERTH_WORDS.has(b.boat.word));
  const idle = berths.filter((b) => !ACTIVE_BERTH_WORDS.has(b.boat.word));
  const shown = [...active, ...idle.slice(0, SHOWN_ANCHORED_BERTHS)];
  const folded = idle.slice(SHOWN_ANCHORED_BERTHS);
  return html`<ul class="berths">${shown.map((b) => berth(b, now))}</ul>${
    folded.length > 0 &&
    html`<details class="fold pier-more"><summary>${folded.length === 1 ? "1 older anchored session" : `${folded.length} older anchored sessions`}</summary><ul class="berths">${folded.map((b) => berth(b, now))}</ul></details>`
  }`;
}

function pier(p: Pier, now: number): Html {
  const m = p.machine;
  const id = `pier-${idOf(m.name)}`;
  const far = m.reach === "out-of-reach";
  return html`<section class="${cls("pier", far && "far", !m.home && !far && "away")}" aria-labelledby="${id}">
  <header><h3 id="${id}">${m.name}</h3><span>${m.home ? "home" : "another machine"}</span><span>${far ? "out of reach" : "in reach"}</span></header>
  ${machineLines(m)}
  ${pierBerths(p.berths, now)}
  ${servicesPart(p)}
</section>`;
}

export function piersRegion(v: FleetView): Html {
  const f = v.fleet;
  // Said while one of them is in reach: one out of reach has its own line, which is about reaching it.
  const firstAway = f.piers.find((p) => !p.machine.home);
  const noted = f.piers.some((p) => !p.machine.home && p.machine.reach !== "out-of-reach");
  return html`<section class="piers" id="piers" data-region="fleet.piers" aria-labelledby="h-piers">
  ${secHead("h-piers", "Piers", "Each machine, and the agents on it.")}
  ${f.piers.map((p) => html`${noted && p === firstAway && awayNote(f.home)}${pier(p, v.now)}`)}
  ${f.unanswered.length > 0 && html`<p class="silent">Herdr's other machines are unknown: devhq couldn't ask which are connected.</p>`}
</section>`;
}

// ── Launch ──────────────────────────────────────────────────────────────────

/**
 * A harness as its option says it: its fuel's tighter window (none for one
 * with no store, F9), and why it can't start, when it can't. Fuel never
 * stops a start: it is said so he can choose.
 */
function harnessOption(h: HarnessChoice, chosen: boolean): Html {
  const t = h.gauge && tighterOf(h.gauge);
  const fuel = h.gauge === null ? null : t ? `${t.pct}% of ${t.of}` : "fuel unknown";
  const text = [h.harness, fuel, h.refused && `can't start: ${h.refused}`].filter(Boolean).join(" · ");
  return html`<option value="${h.harness}"${chosen ? raw(" selected") : ""}${h.refused ? raw(" disabled") : ""}>${text}</option>`;
}

/** A machine as its option says it. Home is named too: a start there names no --on, and agent.start takes home's name for none. */
function machineOption(m: MachineChoice, chosen: boolean): Html {
  const text = [m.machine.name, m.machine.home && "home", m.refused].filter(Boolean).join(" · ");
  return html`<option value="${m.machine.name}"${chosen ? raw(" selected") : ""}${m.refused ? raw(" disabled") : ""}>${text}</option>`;
}

/** A select with nothing it can choose shows so, chosen, and posts nothing: no default he couldn't pick (agent.start's claude, home). */
const noneCan = html`<option value="" selected disabled>None can start now</option>`;

/** Safe in a CSS attribute selector as it is: a slug's letters, digits and dashes. */
const PLAIN = /^[A-Za-z0-9_-]+$/;

/**
 * The command for each ticket and harness, each part shown only while its
 * option is chosen. The harnesses' rules are the stylesheet's; the
 * tickets', which change, are this region's own.
 */
function choiceStyle(tickets: readonly string[]): Html {
  const rules = tickets
    .filter((t) => PLAIN.test(t))
    .map((t) => `.launch-form:has(#l-ticket option[value="${t}"]:checked) .for-t[data-t="${t}"]{display:inline}`);
  return rules.length > 0 ? html`<style>${raw(rules.join("\n"))}</style>` : html``;
}

/**
 * What the form chooses: after a refusal with scripts off, what he sent,
 * where it is still offered and can start; otherwise the model's own.
 */
function choicesOf(v: FleetView) {
  const l = v.fleet.launch;
  const a = v.asked ?? {};
  return {
    ticket: l.tickets.some((t) => t.slug === a.ticket) ? a.ticket! : l.chosen.ticket,
    harness: l.harnesses.some((h) => h.harness === a.harness && h.refused === null) ? a.harness! : l.chosen.harness,
    machine: l.machines.some((m) => m.machine.name === a.on && m.refused === null) ? a.on! : l.chosen.machine,
  };
}

export function launchRegion(v: FleetView): Html {
  const l = v.fleet.launch;
  const failed = v.flash?.kind === "failed" ? html`<p class="err" role="alert">${v.flash.why}</p>` : null;
  const head = secHead("h-launch", "Launch", "Start an agent on a ticket that is ready.");
  if (l.chosen.ticket === null) {
    // Its refusal is said though no ticket is ready now (the one he sent was claimed meanwhile, say).
    return html`<section class="launch" id="launch" data-region="fleet.launch" aria-labelledby="h-launch">
  ${head}
  ${failed && html`<div class="pad-l">${failed}</div>`}
  <p class="silent">No ticket is ready to start. One is ready once you mark it Ready and what it waits on is done.</p>
  <p class="pad-l"><a class="btn ghost sm" href="/chart">Open the Chart</a></p>
</section>`;
  }
  const home = v.fleet.home;
  const chosen = choicesOf(v);
  const harnesses = l.harnesses.map((h) => h.harness);
  const forH = (h: string) => html`<span class="for-h" data-h="${h}">${h}</span>`;
  const forT = (t: string) => html`<span class="for-t" data-t="${t}">${t}</span>`;
  // Nothing it could start: Start is disabled, saying why, and W27's line and the command, which would name a refused choice, aren't drawn.
  const cant = chosen.harness === null ? "No harness can start now: each says why in its list." : chosen.machine === null ? "No machine can take a start now: each says why in its list." : null;
  const go = !v.frame.canChange
    ? html`<a class="btn ghost" href="/pair">Pair this device</a>`
    : cant
      ? html`<button type="submit" class="btn" disabled>${moveName("agent.start")}</button>`
      : html`<button type="submit" class="btn">${moveName("agent.start")}</button>`;
  const says = cant ? html`<p class="dest">${cant}</p>` : html`<p class="dest">${harnesses.map(forH)} on ${home} · ${l.trust === "auto" ? "runs without asking" : "asks before it acts"}</p>`;
  return html`<section class="launch" id="launch" data-region="fleet.launch" aria-labelledby="h-launch">
  ${head}
  <form method="post" action="${LAUNCH_PATH}" class="launch-form">
    <div class="field"><label for="l-ticket">Ticket · next in line first</label><select id="l-ticket" name="ticket" required>${l.tickets.map(
      (t) => html`<option value="${t.slug}"${t.slug === chosen.ticket ? raw(" selected") : ""}>${t.slug} · ${t.title} · ${t.project}</option>`,
    )}</select></div>
    <div class="field"><label for="l-harness">Harness</label><select id="l-harness" name="harness" required>${chosen.harness === null && noneCan}${l.harnesses.map((h) => harnessOption(h, h.harness === chosen.harness))}</select></div>
    <div class="field"><label for="l-on">Machine</label><select id="l-on" name="on" required>${chosen.machine === null && noneCan}${l.machines.map((m) => machineOption(m, m.machine.name === chosen.machine))}</select></div>
    <div class="go">${go}${says}</div>
    ${failed}
    ${!cant && html`<p class="dest">The same, at a desk:</p>
    <code class="cmd">devhq start ${l.tickets.map((t) => forT(t.slug))} --harness ${harnesses.map(forH)}</code>`}
  </form>
  ${choiceStyle(l.tickets.map((t) => t.slug))}
</section>`;
}

// ── The page ────────────────────────────────────────────────────────────────

export const FLEET_RENDER: Record<FleetRegion, (v: FleetView) => Html> = {
  "fleet.banners": (v) => bannersRegion(v.frame, "fleet.banners", v.now),
  "fleet.fuel": fuelRegion,
  "fleet.room": roomRegion,
  "fleet.piers": piersRegion,
  "fleet.launch": launchRegion,
};

function toast(v: FleetView): Html | null {
  const f = v.flash;
  return f?.kind === "started" ? html`<span>Started ${f.harness} on ${f.ticket}.</span>` : null;
}

export function fleetPage(v: FleetView): string {
  const r = FLEET_RENDER;
  return page({
    heading: "Fleet",
    current: "fleet",
    waiting: v.frame.waiting,
    titleName: "Fleet",
    banners: r["fleet.banners"](v),
    main: html`<div class="harbour">${FLEET_REGIONS.filter((n) => n !== "fleet.banners").map((n) => r[n](v))}</div>`,
    toast: toast(v),
    gen: v.gen,
  });
}
