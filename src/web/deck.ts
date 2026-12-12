/**
 * The Deck at / (ui-spec 2.1): the status rail, the waiting list and the
 * sea on one canvas, and the logbook, in phone order, which is document
 * order (R9). Each region is a
 * pure function of a DeckView and is what GET /region/<name> returns, so
 * a live update fetches exactly what the page first drew.
 */
import { LOG_RANGES, type Part } from "../core/logbook";
import { projectRouteKey } from "../core/needs";
import { projectChartHref } from "../core/sea-snapshot";
import { html, raw, type Html } from "./html";
import { MAP_KEY_ID, mapKey } from "./marks";
import { moveName } from "./moves";
import { gauge, logPart, when } from "./parts";
import { seaRegion } from "./sea";
import { bannersRegion, page } from "./shell";
import { frameOf, type DeckView } from "./view";
import { mergedKey, waitingRegion } from "./waiting";

// ── The rail (Glance) ───────────────────────────────────────────────────────

/**
 * One status line under the top bar: each count only while it is above
 * zero (what waits on him, to its cards; what sails; what shipped today, to
 * the Chart), "Quiet sea" when all three are, so the line is never blank.
 * Then fuel for each harness whose usage store has a fresh reading (2.1,
 * F9; fuel.ts glanceGauges): one figure each, the tighter of its two
 * windows (M2); an unknown one is Fleet's to show, not the rail's. Then
 * the map key, which names every mark the sea draws.
 */
const KEY_ICON = raw(
  '<svg class="rail-key-ico" viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="5.2" cy="8" r="2.9"/><path d="M8.1 8h6.4M12.2 8v2.4M14.4 8v1.7"/></svg>',
);

export function glanceRegion(v: DeckView): Html {
  const { waiting, sailing } = v.data.counts;
  const shipped = v.data.shippedToday;
  const fuel = v.data.fuel;
  return html`<div class="rail" id="glance" data-region="deck.glance">
  <p class="rail-now">${waiting > 0 && html`<a class="rail-pill attn" href="#waiting"><b class="tnum">${waiting}</b> waiting</a>`}${
    sailing > 0 && html`<span class="rail-pill sailing"><span class="sdot sailing" aria-hidden="true"></span><b class="tnum">${sailing}</b> sailing</span>`
  }${shipped > 0 && html`<a class="rail-pill shipped" href="/chart?status=done">+${shipped} shipped today</a>`}${
    waiting === 0 && sailing === 0 && shipped === 0 && html`<span class="rail-quiet">Quiet sea</span>`
  }</p>
  <div class="rail-end">${fuel.length > 0 && html`<div class="rail-fuel"><span class="label">Fuel</span>${fuel.map((g) => gauge(g, v.data.at, { glance: true }))}</div>`}<button type="button" class="btn ghost flat rail-key" popovertarget="${MAP_KEY_ID}" aria-label="Map key" title="What each mark on the sea means">${KEY_ICON}</button></div>
</div>`;
}

// ── Logbook ─────────────────────────────────────────────────────────────────

const entries = (list: readonly { at: number; event: number; parts: Part[] }[], now: number) =>
  list.map((e) => html`<li class="ev" data-key="ev-${e.event}">${when(e.at, now)}<p>${e.parts.map(logPart)}</p></li>`);

export function logbookRegion(v: DeckView): Html {
  const book = v.data.logbook;
  const range = LOG_RANGES.find((r) => r.range === book.range)!;
  const words = range.label.toLowerCase();
  const now = v.data.at;
  return html`<section class="logbook" id="logbook" data-region="deck.logbook" aria-labelledby="h-log">
  <div class="sec-h"><h2 id="h-log">Logbook</h2><p>What happened to your tickets.</p></div>
  <nav class="ranges" aria-label="Logbook range"><span class="label" aria-hidden="true">Showing</span>${LOG_RANGES.map(
    // To the logbook itself, so a change of range keeps him where he was reading.
    (r) => html`<a href="/?range=${r.range}#logbook"${r.range === book.range ? raw(' aria-current="true"') : ""}>${r.label}</a>`,
  )}</nav>
  ${book.groups.map((g) => {
    const key = projectRouteKey(g.project);
    const id = `lg-${key.replace(/[^A-Za-z0-9_-]/g, "-")}`;
    return html`<section class="vg" aria-labelledby="${id}">
    <header><h3 id="${id}"><a href="${projectChartHref(g.project)}">${g.project}</a></h3></header>
    <ol class="evs">${entries(g.shown, now)}</ol>
    ${g.folded.length > 0 && html`<details class="fold" data-key="fold-${key}"><summary>${g.folded.length} more</summary><ol class="evs">${entries(g.folded, now)}</ol></details>`}
  </section>`;
  })}
  ${book.groups.length === 0 && html`<p class="silent">Nothing logged ${words}.</p>`}
</section>`;
}

// ── The toast after a redirect ──────────────────────────────────────────────

function toast(v: DeckView): Html | null {
  const f = v.flash;
  if (!f) return null;
  switch (f.kind) {
    case "seen":
      return html`<span>Marked seen.</span><form method="post" action="/seen/${f.event}/undo${v.query}" data-undo><button type="submit">${moveName("seen.undo")}</button></form>`;
    case "unseen":
      return html`<span>Undone. It is waiting again.</span>`;
    case "started":
      return html`<span>${f.resumed ? "Resumed" : "Started"} ${f.harness} on ${f.ticket}.</span>`;
    case "removed":
      return html`<span>${f.missing ? `Marked ${f.branch} removed. Its folder was already gone.` : `Workspace ${f.branch} removed. Its commits are all on a remote.`}</span>`;
    case "failed": {
      // A card's failure sits under the card, a merged line's under the line; one with neither here is said in the toast.
      const beneath = [...v.data.shown, ...v.data.more].some((c) => c.key === f.card) || v.data.tidy.some((t) => t.kind === "merged" && mergedKey(t) === f.card);
      return f.card !== null && beneath ? null : html`<span>${f.why}</span>`;
    }
  }
}

// ── The page ────────────────────────────────────────────────────────────────

export const DECK_REGIONS = {
  "deck.glance": glanceRegion,
  "deck.waiting": waitingRegion,
  "deck.sea": (v: DeckView) =>
    seaRegion({
      sea: v.data.sea,
      cards: [...v.data.shown, ...v.data.more],
      machines: v.data.machines,
      now: v.data.at,
      routeThreads: v.routeThreads,
      projects: v.projects,
      canChange: v.canChange,
      query: v.query,
    }),
  "deck.logbook": logbookRegion,
  "shell.banners": (v: DeckView) => bannersRegion(frameOf(v), "shell.banners", v.data.at),
} as const satisfies Record<string, (v: DeckView) => Html>;

export type RegionName = keyof typeof DECK_REGIONS;

export const isRegion = (name: string): name is RegionName => Object.hasOwn(DECK_REGIONS, name);

export function deckPage(v: DeckView): string {
  const r = DECK_REGIONS;
  return page({
    heading: "Deck",
    current: "deck",
    waiting: v.data.counts.waiting,
    banners: r["shell.banners"](v),
    // The waiting cards and the sea are one stretch of water: two regions, so each still swaps on its own.
    main: html`${r["deck.glance"](v)}<div class="deck-sea-shell">${r["deck.waiting"](v)}${r["deck.sea"](v)}</div>${r["deck.logbook"](v)}`,
    toast: toast(v),
    gen: v.gen,
    dialogs: mapKey(),
  });
}
