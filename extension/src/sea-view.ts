/**
 * The Side Panel's Sea tab: the Deck's "At sea" in a narrow
 * column, from the one ChromeSeaSnapshot the hub builds for both
 * (core/sea-snapshot.ts), so the two never disagree about a session. It
 * draws with the Deck's own pieces: the boats from web/marks.ts, the machine
 * icons from core/machine-icon.ts, the state words from core/state-words.ts,
 * all escaped through web/html.ts.
 *
 * Markup is built as escaped strings (pure, testable without a DOM); the
 * mount wires one set of delegated listeners and swaps the markup only when
 * it changes.
 */
import type { ChromeSeaProject, ChromeSeaSession, ChromeSeaSnapshot, ChromeSeaTicket, ChromeTab } from "../../src/core/chrome-protocol";
import { MACHINE_ICON_PATHS, type MachineIconKind } from "../../src/core/machine-icon";
import { WORDS } from "../../src/core/state-words";
import { cls, html, type Html } from "../../src/web/html";
import { lookOf, SYMBOLS, vesselClass, vesselInner } from "../../src/web/marks";
import { groupableTabCount, projectCardTabs, tabPillLabel, type OpenTabIndex } from "./tab-focus";

/** What the panel knows that the snapshot doesn't. */
export interface SeaViewContext {
  connected: boolean;
  /** The session attached to the active tab, outlined and marked Attached. */
  attachedKey: string | null;
  /** Session keys the panel can attach a terminal to. */
  attachable: ReadonlySet<string>;
  /** Terminals whose project change is on its way to the hub. */
  mapping: ReadonlySet<string>;
  harborOpen: boolean;
  /** The open Chrome tabs each chat and project has (tab-focus.ts). */
  openTabs: OpenTabIndex;
}

const MAX_TICKETS = 3;

const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? "" : "s"}`;
const capital = (s: string): string => s.charAt(0).toUpperCase() + s.slice(1);

// ── The tab's badge ─────────────────────────────────────────────────────────

/** The SEA tab's count and tone: sessions sailing now, magenta while something waits on him. */
export function seaTabBadge(sea: ChromeSeaSnapshot | null): { count: number; tone: "sailing" | "attn" | null; title: string } {
  if (!sea) return { count: 0, tone: null, title: "The sea: what every agent is doing" };
  const { waiting, sailing, anchored, shippedToday } = sea.summary;
  const title = `${waiting} waiting · ${sailing} sailing · ${anchored} anchored${shippedToday > 0 ? ` · +${shippedToday} shipped today` : ""}`;
  return { count: sailing, tone: waiting > 0 ? "attn" : sailing > 0 ? "sailing" : null, title };
}

// ── The route bar ───────────────────────────────────────────────────────────

export type SeaStage = "todo" | "ready" | "blocked" | "in_progress" | "in_review" | "done";

export interface SeaStop {
  stage: SeaStage;
  label: string;
  count: number;
  /** The ticket status the Chart filters this stop by. */
  status: string;
}

/** A project's stops left to right, as the Deck draws them: Blocked only while something is marked blocked. */
export function seaRouteStops(c: ChromeSeaProject["counts"]): SeaStop[] {
  return [
    { stage: "todo", label: "To do", count: c.todo, status: "inbox" },
    { stage: "ready", label: "Ready", count: c.ready, status: "refined" },
    ...(c.blocked > 0 ? [{ stage: "blocked" as const, label: "Blocked", count: c.blocked, status: "blocked" }] : []),
    { stage: "in_progress", label: "In progress", count: c.inProgress, status: "in_progress" },
    { stage: "in_review", label: "In review", count: c.inReview, status: "in_review" },
    { stage: "done", label: "Done today", count: c.doneToday, status: "done" },
  ];
}

const chartLink = (p: ChromeSeaProject, status: string): string => `${p.chartHref}&status=${status}`;

function stopBoats(p: ChromeSeaProject, stage: SeaStage): Html | null {
  const here = p.activeBoats.filter((b) => b.stage === stage);
  if (here.length === 0) return null;
  const sailing = here.some((b) => b.status === "sailing");
  const attn = here.some((b) => b.status === "blocked" || b.status === "error" || b.status === "lost");
  const tip = here.map((b) => `${b.name} · ${WORDS[b.status].text}`).join("\n");
  return html`<span class="${cls("rboat", sailing && "sail", attn && "attn")}" title="${tip}"><svg aria-hidden="true" focusable="false"><use href="#b-sail"/></svg>${here.length > 1 && html`<b class="rboat-n tnum">${here.length}</b>`}</span>`;
}

function routeBar(p: ChromeSeaProject): Html {
  const stops = seaRouteStops(p.counts);
  const reached = stops.reduce((last, s, idx) => (s.count > 0 ? idx : last), -1);
  return html`<nav class="route-bar" aria-label="${p.name} stages"><ol class="route-line" style="--stops:${stops.length}">${stops.map(
    (s, idx) =>
      html`<li class="${cls("rstop", `st-${s.stage}`, s.count === 0 && "is-zero", idx <= reached && "is-passed")}">${stopBoats(p, s.stage)}<button type="button" class="rnode" data-sv-hub="${chartLink(p, s.status)}" title="${s.label}: ${plural(s.count, "ticket")}"><span class="rmark" aria-hidden="true"></span><span class="rlab"><span class="rl">${s.label}</span><b class="rn tnum">${s.count}</b></span></button></li>`,
  )}</ol></nav>`;
}

// ── Pieces shared by the rows ───────────────────────────────────────────────

const TICKET_WORD: Readonly<Record<string, string>> = { blocked: "Blocked", in_progress: "In progress", in_review: "In review" };

function ticketRow(t: ChromeSeaTicket): Html {
  const word = TICKET_WORD[t.status] ?? t.status;
  return html`<li class="ptix" data-status="${t.status}"><span class="${cls("tdot", `st-${t.status}`)}" aria-hidden="true"></span><button type="button" class="ptix-link" data-sv-ticket="${t.slug}" title="${t.slug} · ${word} · ${t.title}"><span class="sr">${word}: </span><span class="ptix-title">${t.title}</span></button>${
    t.waiting > 0 && html`<span class="ptix-buoy" title="${plural(t.waiting, "thing")} waiting, no agent on it">${t.waiting} waiting</span>`
  }</li>`;
}

/** The boat itself, as the Deck draws it: under sail while it works (bobbing unless motion is reduced), anchored otherwise. */
function vessel(s: ChromeSeaSession, size: "live" | "harbor"): Html {
  const v = { look: lookOf(s.status, s.outOfReach ? "out-of-reach" : "reachable"), letter: s.letter };
  return html`<span class="${cls("sea-boat", `is-${size}`, vesselClass(v))}" aria-hidden="true">${vesselInner(v)}</span>`;
}

/** A machine as its 16px line icon, its full name in the hover tooltip and as its accessible name. */
export function machineIconHtml(kind: MachineIconKind, title: string, machine: string, focusable = true): Html {
  return html`<span class="${cls("mico", `mico-${kind}`, kind === "home" && "is-home")}" role="img" aria-label="${title}" data-tip="${title}" data-machine="${machine}"${focusable ? html` tabindex="0"` : null}><svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" focusable="false"><path d="${MACHINE_ICON_PATHS[kind]}"/></svg></span>`;
}

/** The one-change project picker on a chat that can be mapped; a quiet chip otherwise. */
function projectPicker(s: ChromeSeaSession, sea: ChromeSeaSnapshot, ctx: SeaViewContext): Html | null {
  if (!s.canMapProject || !ctx.connected || sea.availableProjects.length === 0) {
    return s.project && s.project !== s.name ? html`<span class="pchip">${s.project}</span>` : null;
  }
  const current = s.project;
  const options = current !== null && !sea.availableProjects.includes(current) ? [current, ...sea.availableProjects] : sea.availableProjects;
  const busy = ctx.mapping.has(s.target);
  return html`<span class="${cls("pmap", current === null && "is-none", busy && "busy")}"><select class="pmap-sel" data-sv-map="${s.target}" aria-label="Project for ${s.name}" title="${current === null ? "Map this chat to a project" : `Mapped to ${current}: change it`}"${busy ? html` disabled` : null}><option value=""${current === null ? html` selected` : null}>No project</option>${options.map(
    (p) => html`<option value="${p}"${p === current ? html` selected` : null}>${p}</option>`,
  )}</select></span>`;
}

function attachControl(s: ChromeSeaSession, ctx: SeaViewContext): Html {
  if (s.key === ctx.attachedKey) return html`<span class="sv-attached" title="Attached to this tab's Terminal">Attached</span>`;
  const can = ctx.attachable.has(s.key);
  return html`<button type="button" class="sv-attach" data-sv-attach="${s.key}"${can ? null : html` disabled`} title="${can ? "Attach this chat to this tab and open its Terminal" : "No live terminal to attach"}">Attach</button>`;
}

/** A pill that brings a chat's or project's open tab forward; several tabs take turns on repeated clicks. */
function tabPill(tabs: readonly ChromeTab[], whose: string): Html | null {
  if (tabs.length === 0) return null;
  const list = tabs.map((t) => `${t.title || t.url} — ${t.url}`).join("\n");
  const tip = `${tabs.length === 1 ? `Go to ${whose}'s tab` : `Go to ${whose}'s tabs, one per click`}\n${list}`;
  return html`<button type="button" class="sv-tabpill" data-sv-tabs="${tabs.map((t) => t.tabId).join(",")}" title="${tip}" aria-label="${tabs.length === 1 ? `Go to ${whose}'s open tab` : `Go to ${whose}'s ${tabs.length} open tabs`}"><span aria-hidden="true">↗</span> ${tabPillLabel(tabs)}</button>`;
}

function stateTail(s: ChromeSeaSession): string {
  if (s.outOfReach) return "out of reach";
  const bits = [s.turns !== null ? `turn ${s.turns}` : null, s.ageLabel].filter(Boolean);
  return bits.join(" · ");
}

// ── The tiers ───────────────────────────────────────────────────────────────

function summaryStrip(sea: ChromeSeaSnapshot): Html {
  const { waiting, sailing, anchored, shippedToday } = sea.summary;
  const cell = (key: string, label: string, n: string, dot: string, tip = label) =>
    html`<div class="${cls("sv-stat", `is-${key}`)}" title="${tip}"><span class="${cls("sdot", dot, "static")}" aria-hidden="true"></span><span class="sv-stat-l">${label}</span><b class="sv-stat-n tnum">${n}</b></div>`;
  return html`<div class="sv-summary" role="group" aria-label="Sea summary">${cell("waiting", "Waiting", String(waiting), waiting > 0 ? "attn" : "none")}${cell("sailing", "Sailing", String(sailing), "sailing")}${cell(
    "anchored",
    "Anchored",
    String(anchored),
    "anchored",
  )}${cell("shipped", "Shipped", `+${shippedToday}`, "done", "Shipped today")}</div>`;
}

function liveContext(s: ChromeSeaSession): Html {
  if (s.ticketSlug) {
    return html`<button type="button" class="ctx-ticket typed" data-sv-ticket="${s.ticketSlug}" title="${s.ticketTitle ?? s.ticketSlug}">${s.ticketSlug}</button>${
      s.message && html` · <span class="ctx-msg">${s.message}</span>`
    }`;
  }
  if (s.message) return html`<span class="ctx-msg">${s.message}</span>`;
  return html`<span class="ctx-folder">${s.harness}${s.project ? ` · ${s.project}` : ""}</span>`;
}

function liveRow(s: ChromeSeaSession, sea: ChromeSeaSnapshot, ctx: SeaViewContext): Html {
  const attached = s.key === ctx.attachedKey;
  const tail = stateTail(s);
  return html`<article class="${cls("sv-live", attached && "is-attached")}" data-state="${s.status}" data-sv-key="${s.key}">
  ${vessel(s, "live")}
  <div class="sv-live-body">
    <div class="sv-live-top">${s.role === "orchestrator" && html`<span class="pill-orch">ORCH</span>`}<button type="button" class="sv-live-title" data-sv-attach="${s.key}" title="${s.name}${ctx.attachable.has(s.key) ? " · attach and open its Terminal" : ""}"${ctx.attachable.has(s.key) ? null : html` disabled`}>${s.name}</button>${tabPill(ctx.openTabs.bySession.get(s.key) ?? [], s.name)}${attachControl(s, ctx)}</div>
    <div class="sv-live-ctx"><p class="sv-live-ctx-main">${liveContext(s)}</p></div>
    <div class="sv-live-foot"><span class="${cls("live-state", s.attention && "attn")}"><b>${capital(WORDS[s.status].text)}</b>${tail && html` · <span class="tnum">${tail}</span>`}</span><span class="sv-chips">${projectPicker(s, sea, ctx)}${machineIconHtml(s.machineIconKind, s.machineTitle, s.machine)}</span></div>
  </div>
</article>`;
}

function liveTier(sea: ChromeSeaSnapshot, ctx: SeaViewContext): Html | null {
  if (sea.liveNow.length === 0) return null;
  const attn = sea.liveNow.filter((s) => s.attention).length;
  const sailing = sea.liveNow.filter((s) => s.status === "sailing" || s.status === "quiet").length;
  const finished = sea.liveNow.filter((s) => s.status === "finished").length;
  const meta = [attn > 0 && `${attn} attention`, finished > 0 && `${finished} finished`, sailing > 0 && `${sailing} sailing`].filter(Boolean).join(" · ");
  const beacon = sea.liveNow.some((s) => s.status === "sailing") ? "is-sailing" : "is-attn";
  return html`<section class="sv-tier sv-tier-live" aria-label="Live now">
  <div class="sv-tier-h"><span class="${cls("sea-beacon", beacon)}" aria-hidden="true"></span><h3>Live now</h3><span class="sv-tier-meta">${meta}</span></div>
  <div class="sv-live-list">${sea.liveNow.map((s) => liveRow(s, sea, ctx))}</div>
</section>`;
}

/** A card's way to its app: its open tabs when it has some, else its page on the Deck. */
function projectTabControl(p: ChromeSeaProject, ctx: SeaViewContext): Html | null {
  const tabs = projectCardTabs(ctx.openTabs, p);
  if (tabs.length > 0) return tabPill(tabs, p.name);
  if (!ctx.connected) return null;
  return html`<button type="button" class="sv-tabpill is-deck" data-sv-deck="${p.chartHref}" title="No ${p.name} tab is open: show ${p.name} on the Deck"><span aria-hidden="true">↗</span> Deck</button>`;
}

function projectCard(p: ChromeSeaProject, ctx: SeaViewContext): Html {
  const hasAttn = p.counts.blocked > 0 || p.activeBoats.some((b) => b.status === "blocked" || b.status === "error" || b.status === "lost");
  const hasLive = p.activeBoats.some((b) => b.status === "sailing");
  const shown = p.activeTickets.slice(0, MAX_TICKETS);
  const extra = p.activeTickets.length - shown.length;
  const queued = p.counts.todo + p.counts.ready;
  const tickets =
    shown.length > 0
      ? html`<ul class="ptix-list">${shown.map(ticketRow)}</ul>${extra > 0 && html`<button type="button" class="ptix-more" data-sv-hub="${chartLink(p, "blocked,in_progress,in_review")}">+${extra} more</button>`}`
      : html`<p class="ptix-empty">No active tickets${queued > 0 && html` · <button type="button" class="ptix-more" data-sv-hub="${p.chartHref}">${plural(queued, "queued ticket")}</button>`}</p>`;
  return html`<article class="${cls("proj-card", hasAttn ? "has-attn" : hasLive && "has-live")}" data-route-key="${p.key}">
  <header class="proj-h">
    <button type="button" class="proj-name" data-sv-hub="${p.chartHref}" title="Open ${p.name} on the Chart">${p.name}</button>
    <span class="proj-badges">${projectTabControl(p, ctx)}${p.counts.doneToday > 0 && html`<button type="button" class="badge-shipped" data-sv-hub="${chartLink(p, "done")}">+${p.counts.doneToday} shipped today</button>`}${
      p.threadCount > 0 &&
      html`<span class="${cls("badge-threads", p.readyThreadCount > 0 && "has-ready")}" title="Annotation threads on this project">${plural(p.threadCount, "thread")}${p.readyThreadCount > 0 ? ` · ${p.readyThreadCount} ready` : ""}</span>`
    }</span>
  </header>
  ${routeBar(p)}
  <div class="proj-tickets">${tickets}</div>
</article>`;
}

function projectsTier(sea: ChromeSeaSnapshot, ctx: SeaViewContext): Html | null {
  if (sea.projects.length === 0) return null;
  const groupable = groupableTabCount(ctx.openTabs) >= 2;
  return html`<section class="sv-tier sv-tier-projects" aria-label="Projects">
  <div class="sv-tier-h"><h3>Projects</h3><span class="sv-tier-meta">${plural(sea.projects.length, "project")}</span>${
    groupable && html`<button type="button" class="sv-group" data-sv-group title="Group open Chrome tabs by devhq project">Group tabs</button>`
  }</div>
  <div class="proj-grid">${sea.projects.map((p) => projectCard(p, ctx))}</div>
</section>`;
}

const ANCHOR_ICON = html`<svg class="harbor-ico" viewBox="0 0 16 16" width="13" height="13" aria-hidden="true"><circle cx="8" cy="3.2" r="1.7" fill="none" stroke="currentColor" stroke-width="1.4"/><path d="M8 5v8.5M5 7h6M3.2 10.2a4.8 4.8 0 0 0 9.6 0" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>`;

function harborRow(s: ChromeSeaSession, sea: ChromeSeaSnapshot, ctx: SeaViewContext): Html {
  const attached = s.key === ctx.attachedKey;
  return html`<div class="${cls("sv-harbor-row", attached && "is-attached", s.outOfReach && "is-far")}" data-sv-key="${s.key}">${vessel(s, "harbor")}${
    s.role === "orchestrator" && html`<span class="pill-orch">ORCH</span>`
  }<button type="button" class="sv-hb-title" data-sv-attach="${s.key}" title="${s.name} · ${WORDS[s.status].text}${s.ageLabel ? ` · ${s.ageLabel}` : ""}"${ctx.attachable.has(s.key) ? null : html` disabled`}>${s.name}</button>${
    s.ageLabel && html`<span class="sv-hb-age tnum">${s.ageLabel}</span>`
  }<span class="sv-chips">${projectPicker(s, sea, ctx)}${machineIconHtml(s.machineIconKind, s.machineTitle, s.machine)}</span>${tabPill(ctx.openTabs.bySession.get(s.key) ?? [], s.name)}${attachControl(s, ctx)}</div>`;
}

function harborTier(sea: ChromeSeaSnapshot, ctx: SeaViewContext): Html | null {
  if (sea.harbor.length === 0) return null;
  return html`<details class="sv-tier sv-tier-harbor" data-sv-harbor${ctx.harborOpen ? html` open` : null}>
  <summary class="sv-tier-h">${ANCHOR_ICON}<h3>Harbor</h3><span class="sv-tier-meta">${plural(sea.harbor.length, "anchored chat")}</span><span class="sv-caret" aria-hidden="true">▾</span></summary>
  <div class="sv-harbor-list">${sea.harbor.map((s) => harborRow(s, sea, ctx))}</div>
</details>`;
}

/** The whole tab's markup for a snapshot (or its empty states). */
export function seaViewHtml(sea: ChromeSeaSnapshot | null, ctx: SeaViewContext): string {
  if (!sea) {
    return html`<p class="sv-empty">${ctx.connected ? "Waiting for the hub's sea…" : "Connect to devhq serve in Settings (⚙) to see the sea."}</p>`.text;
  }
  const empty = sea.liveNow.length === 0 && sea.projects.length === 0 && sea.harbor.length === 0;
  return html`${SYMBOLS}${summaryStrip(sea)}${!ctx.connected && html`<p class="sv-stale">Offline: showing the sea as it was last seen.</p>`}${
    empty
      ? html`<p class="sv-empty">Nothing at sea. A project appears once it has an open ticket or a live agent.</p>`
      : html`${liveTier(sea, ctx)}${projectsTier(sea, ctx)}${harborTier(sea, ctx)}`
  }`.text;
}

// ── Mounting ────────────────────────────────────────────────────────────────

export interface SeaViewActions {
  /** Bind the chat to this tab and switch to its Terminal. */
  attach(sessionKey: string): void;
  mapProject(target: string, project: string | null): void;
  /** Open a hub path ("/chart?…") in a browser tab. */
  openHub(path: string): void;
  openTicket(slug: string): void;
  harborToggled(open: boolean): void;
  /** Bring one of these open tabs forward (the next one, when he is already on one). */
  focusTabs(tabIds: number[]): void;
  /** Show a hub path on the Deck, in a Deck tab already open when there is one. */
  openDeck(path: string): void;
  groupTabs(): void;
}

export interface SeaView {
  render(sea: ChromeSeaSnapshot | null, ctx: SeaViewContext): void;
}

export function mountSeaView(root: HTMLElement, actions: SeaViewActions): SeaView {
  let shown = "";
  let deferred: string | null = null;

  const swap = (markup: string) => {
    shown = markup;
    deferred = null;
    root.innerHTML = markup;
  };

  root.addEventListener("click", (e) => {
    const el = e.target instanceof Element ? e.target.closest<HTMLElement>("[data-sv-attach],[data-sv-hub],[data-sv-ticket],[data-sv-tabs],[data-sv-deck],[data-sv-group]") : null;
    if (!el || !root.contains(el) || (el as HTMLButtonElement).disabled) return;
    if (el.dataset.svAttach) actions.attach(el.dataset.svAttach);
    else if (el.dataset.svTicket) actions.openTicket(el.dataset.svTicket);
    else if (el.dataset.svHub) actions.openHub(el.dataset.svHub);
    else if (el.dataset.svTabs) actions.focusTabs(el.dataset.svTabs.split(",").map(Number));
    else if (el.dataset.svDeck) actions.openDeck(el.dataset.svDeck);
    else if (el.hasAttribute("data-sv-group")) actions.groupTabs();
  });
  root.addEventListener("change", (e) => {
    const sel = e.target instanceof HTMLSelectElement ? e.target : null;
    if (!sel?.dataset.svMap) return;
    actions.mapProject(sel.dataset.svMap, sel.value || null);
  });
  root.addEventListener(
    "toggle",
    (e) => {
      const d = e.target instanceof HTMLDetailsElement ? e.target : null;
      if (d?.hasAttribute("data-sv-harbor")) actions.harborToggled(d.open);
    },
    true,
  );
  // A pushed snapshot never closes a project picker he has open: it lands when he leaves it.
  root.addEventListener("focusout", () => {
    queueMicrotask(() => {
      if (deferred !== null && !(document.activeElement instanceof HTMLSelectElement && root.contains(document.activeElement))) swap(deferred);
    });
  });

  return {
    render(sea, ctx) {
      const markup = seaViewHtml(sea, ctx);
      if (markup === shown) return;
      const focused = document.activeElement;
      if (focused instanceof HTMLSelectElement && root.contains(focused)) {
        deferred = markup;
        return;
      }
      swap(markup);
    },
  };
}
