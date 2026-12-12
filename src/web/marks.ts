/**
 * The marks drawn on the sea (ui-spec 4.2, 4.3) and the map key that names
 * them. One function draws each mark, and the key draws its pictures with
 * the same functions, so a mark in the key is exactly the mark on the chart
 * (MK3). Every drawn mark carries `data-marks`, the ids of what it shows; a
 * test renders a sea and the key and checks each id on the sea has a row.
 */
import type { Reach } from "../core/facts";
import type { StateWord } from "../core/state-words";
import { cls, html, type Html } from "./html";

export type MarkId =
  | "boat-sailing"
  | "boat-anchored"
  | "boat-blocked"
  | "boat-finished"
  | "boat-quiet"
  | "boat-died"
  | "boat-no-report"
  | "letter"
  | "far"
  | "dot"
  | "orch"
  | "route"
  | "buoy"
  | "threads";

/** The hull, filled; a boat out of reach sets --hull, --edge and --dash to draw it in outline (4.2). */
const HULL = html`<path d="M4 30h32l-5 10H9z" style="fill:var(--hull,currentColor);stroke:var(--edge,none);stroke-dasharray:var(--dash,none)" stroke-width="1.6" stroke-linejoin="round"/>`;

/** The three drawings every boat and buoy is made of, defined once per page and used by reference. */
export const SYMBOLS = html`<svg class="defs" width="0" height="0" aria-hidden="true" focusable="false"><defs>
  <symbol id="b-sail" viewBox="0 0 40 44">
    <path d="M2 41q3-3 6 0t6 0" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" opacity=".55"/>
    <path d="M20 4v26" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>
    <path d="M22 6l13 21H22z" style="fill:var(--sail)" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/>
    <path d="M18 10L7 27h11z" style="fill:var(--jib)" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/>
    ${HULL}
  </symbol>
  <symbol id="b-moor" viewBox="0 0 40 44">
    <path d="M20 4v26" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>
    <path d="M9 27h22" style="stroke:var(--jib)" stroke-width="5" stroke-linecap="round"/>
    ${HULL}
  </symbol>
  <symbol id="b-buoy" viewBox="0 0 40 44">
    <path d="M20 8v22" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>
    <path d="M20 8h12l-3 4 3 4H20z" style="fill:var(--jib)" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"/>
    <path d="M11 40a9 9 0 0 1 18 0z" fill="currentColor"/>
    <path d="M6 40h28" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>
  </symbol>
</defs></svg>`;

// ── Boats ───────────────────────────────────────────────────────────────────

type Badge = { text: string; tone: "attn" | "ink" };

export interface Look {
  rig: "sail" | "moor";
  badge: Badge | null;
  /** Ink; the fog colour when quiet; outline when its machine is out of reach. */
  tone: "ink" | "fog" | "far";
  mark: MarkId;
}

/**
 * How a session is drawn (ui-spec 4.2): by its state word, unless its
 * machine is out of reach, which draws the whole boat in outline with no
 * badge, whatever hc last said. No two rows share a picture: "no report"
 * carries a "?" so a session hc says nothing about never looks anchored.
 */
export function lookOf(word: StateWord, reach: Reach = "reachable"): Look {
  if (reach === "out-of-reach") return { rig: "moor", badge: null, tone: "far", mark: "far" };
  switch (word) {
    case "sailing":
      return { rig: "sail", badge: null, tone: "ink", mark: "boat-sailing" };
    case "quiet":
      return { rig: "moor", badge: null, tone: "fog", mark: "boat-quiet" };
    case "blocked":
      return { rig: "moor", badge: { text: "!", tone: "attn" }, tone: "ink", mark: "boat-blocked" };
    case "finished":
      return { rig: "moor", badge: { text: "✓", tone: "ink" }, tone: "ink", mark: "boat-finished" };
    case "error":
    case "lost":
      return { rig: "moor", badge: { text: "×", tone: "attn" }, tone: "ink", mark: "boat-died" };
    case "anchored":
      return { rig: "moor", badge: null, tone: "ink", mark: "boat-anchored" };
    case "no-report":
      return { rig: "moor", badge: { text: "?", tone: "ink" }, tone: "ink", mark: "boat-no-report" };
  }
}

const badge = (b: Badge | null): Html | null => b && html`<span class="${cls("bdg", b.tone)}" aria-hidden="true">${b.text}</span>`;

export interface VesselParts {
  look: Look;
  letter: string | null;
}

/** What a vessel shows, as mark ids. */
export const marksOf = (v: VesselParts): MarkId[] => [v.look.mark, ...(v.letter ? (["letter"] as const) : [])];

/** The classes a vessel's box takes: its rig's motion, its fog, its outline. */
export const vesselClass = (v: VesselParts): string => cls(v.look.rig === "sail" && "sail", v.look.tone !== "ink" && v.look.tone);

/**
 * A boat's drawing, inside whatever box holds it: hull, rig, letter and
 * badge in one wrapper, the only thing that rocks (M2), so the button and
 * its caption stay still under a finger.
 */
export function vesselInner(v: VesselParts): Html {
  return html`<span class="art"><svg aria-hidden="true"><use href="#b-${v.look.rig}"/></svg>${v.letter && html`<span class="h" aria-hidden="true">${v.letter}</span>`}${badge(v.look.badge)}</span>`;
}

/** A buoy: a ticket with no agent and something waiting, with the count (ui-spec 4.2). */
export const buoyInner = (count: number): Html =>
  html`<span class="art"><svg aria-hidden="true"><use href="#b-buoy"/></svg><span class="bdg ink" aria-hidden="true">${count}</span></span>`;

// ── The map key (ui-spec 4.3) ───────────────────────────────────────────────

interface KeyRow {
  mark: MarkId;
  picture: Html;
  /** The bold word, then the rest: one line of at most eight words (MK2). */
  word: string;
  line: Html | string;
}

const boatPic = (word: StateWord, reach: Reach = "reachable"): Html => {
  const v: VesselParts = { look: lookOf(word, reach), letter: null };
  return html`<span class="${cls("pic", "vessel", vesselClass(v))}">${vesselInner(v)}</span>`;
};

const KEY_BOATS: readonly KeyRow[] = [
  { mark: "boat-sailing", picture: boatPic("sailing"), word: "Sailing.", line: "Working." },
  { mark: "boat-anchored", picture: boatPic("anchored"), word: "Anchored.", line: "Stopped. Needs nothing." },
  { mark: "boat-blocked", picture: boatPic("blocked"), word: "Blocked.", line: "Waiting on you." },
  { mark: "boat-finished", picture: boatPic("finished"), word: "Finished.", line: "Ready to look at." },
  { mark: "boat-quiet", picture: boatPic("quiet"), word: "Quiet.", line: "Silent for ten minutes." },
  { mark: "boat-died", picture: boatPic("error"), word: "Died.", line: "Hit an error, or lost." },
  { mark: "boat-no-report", picture: boatPic("no-report"), word: "No report.", line: "Herdr says nothing about it." },
  {
    mark: "letter",
    picture: html`<span class="pic"><span class="hull" aria-hidden="true">C</span></span>`,
    word: "C",
    line: html`claude · <b>X</b> codex · <b>P</b> pi · <b>A</b> agy`,
  },
  { mark: "far", picture: boatPic("no-report", "out-of-reach"), word: "Outlined.", line: "Its machine is out of reach." },
];

/** What a project card and the Harbor draw besides boats, each picture made of the classes the card itself uses. */
const KEY_CHART: readonly KeyRow[] = [
  {
    mark: "dot",
    picture: html`<span class="pic dots"><span class="sdot sailing static"></span><span class="sdot attn"></span><span class="sdot anchored"></span></span>`,
    word: "Dots.",
    line: "Sailing, needs you, anchored.",
  },
  { mark: "orch", picture: html`<span class="pic"><span class="pill-orch">ORCH</span></span>`, word: "ORCH.", line: "A project's own orchestrator agent." },
  {
    mark: "route",
    picture: html`<span class="pic kroute"><i class="on"></i><i class="on"></i><i class="on"></i><i></i><i></i></span>`,
    word: "A route.",
    line: "To do, ready, doing, review, done.",
  },
  { mark: "buoy", picture: html`<span class="pic vessel">${buoyInner(3)}</span>`, word: "A buoy.", line: "No agent, something waiting." },
  { mark: "threads", picture: html`<span class="pic"><span class="badge-threads has-ready">2</span></span>`, word: "Threads.", line: "Chrome notes on its tickets." },
];

export const KEY_ROWS: readonly KeyRow[] = [...KEY_BOATS, ...KEY_CHART];

const rows = (list: readonly KeyRow[]) =>
  list.map((r) => html`<li data-key-mark="${r.mark}">${r.picture}<span><b>${r.word}</b> ${r.line}</span></li>`);

export const MAP_KEY_ID = "mapkey";

/** The key as a dialog the "Map key" control opens without a script (MK1, MK2). */
export function mapKey(): Html {
  return html`<div popover id="${MAP_KEY_ID}" role="dialog" aria-labelledby="mapkey-t" class="sheet-dialog mapkey">
  <div class="hd"><b id="mapkey-t">Map key</b><button type="button" class="btn ghost flat" popovertarget="${MAP_KEY_ID}" popovertargetaction="hide" autofocus>Close</button></div>
  <h3 class="label">Boats</h3>
  <ul>${rows(KEY_BOATS)}</ul>
  <h3 class="label">Projects</h3>
  <ul>${rows(KEY_CHART)}</ul>
</div>`;
}
